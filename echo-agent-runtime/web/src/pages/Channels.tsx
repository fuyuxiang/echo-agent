import { useTranslation } from "react-i18next";
import { useApi } from "../hooks/use-api";
import { useWsSubscribe } from "../hooks/use-ws";
import { apiFetch } from "../lib/api";
import { runMutation } from "../stores/toast";
import { useIsAdmin } from "../stores/capabilities";
import { Loadable } from "../components/Loadable";
import { RefreshCw, Power, RotateCw } from "lucide-react";
import { useEffect, useState } from "react";
import { DeliveryRecovery } from "../components/DeliveryRecovery";
import { dateTime } from "../lib/datetime";
import { Link } from "react-router";

interface Channel {
  name: string;
  enabled: boolean;
  running: boolean;
  runtime_enabled?: boolean;
  restart_required?: boolean;
  enabled_managed?: boolean;
  allow_from_count?: number;
  group_policy?: string;
  delivery_health?: string;
  delivery_recovery?: { pending_conversations: number; retry_at_ms: number; retry_attempts: number };
  receive_health?: { status: "normal" | "recovering" | "connecting" | "blocked"; pending_room_count?: number; error_code?: string };
  startup_error?: { code: string; message: string };
}

export function Channels() {
  const { t } = useTranslation(["channels", "common"]);
  const { data, loading, error, refetch } = useApi<{ channels: Channel[] }>("/channels");
  const isAdmin = useIsAdmin();
  const canWrite = isAdmin !== false;
  const [inflight, setInflight] = useState<string | null>(null);
  useEffect(() => {
    if (!data?.channels.some(channel => channel.enabled || channel.running)) return;
    const timer = window.setInterval(() => { void refetch(); }, 15000);
    return () => window.clearInterval(timer);
  }, [data, refetch]);

  useWsSubscribe(["channels"], () => refetch(), ["channel_updated"]);

  const lifecycle = async (channel: Channel, action: "start" | "stop" | "restart") => {
    setInflight(`${channel.name}:${action}`);
    await runMutation(
      () => apiFetch(`/channels/${channel.name}/${action}`, { method: "POST" }),
      { success: t(`actionSuccess.${action}`), error: t(`actionFailed.${action}`) },
    );
    setInflight(null);
    void refetch();
  };

  const toggleEnabled = async (channel: Channel) => {
    setInflight(`${channel.name}:toggle`);
    const ok = await runMutation(
      () => apiFetch("/config", {
        method: "PATCH",
        body: JSON.stringify({ changes: { [`channels.${channel.name}.enabled`]: !channel.enabled } }),
      }),
      { success: channel.enabled ? t("disabledSuccess") : t("enabledSuccess"), error: t("toggleFailed") },
    );
    if (ok) {
      const action = channel.enabled ? "stop" : "start";
      await runMutation(
        () => apiFetch(`/channels/${channel.name}/${action}`, { method: "POST" }),
        { error: t(`actionFailed.${action}`) },
      );
    }
    setInflight(null); refetch();
  };

  return (
    <div className="space-y-3">
      <div className="flex justify-between items-center">
        <h1 className="text-lg font-bold">{t("title")}</h1>
        <button
          onClick={() => refetch()}
          className="flex items-center gap-1 border rounded px-2 py-1 text-sm hover:bg-gray-100"
          title={t("common:refresh")}
        >
          <RefreshCw size={14} className={loading ? "animate-spin" : ""} /> {t("common:refresh")}
        </button>
      </div>

      <Loadable
        loading={loading}
        error={error}
        data={data}
        isEmpty={(d) => d.channels.length === 0}
        emptyText={t("empty")}
      >
        {(d) => (
          <div className="space-y-2">
            {d.channels.map((ch) => {
              const deliveryBlocked = ch.running && !!ch.delivery_health && ch.delivery_health !== "ready";
              const recovering = ch.running && ch.receive_health?.status === "recovering";
              const connecting = ch.running && ch.receive_health?.status === "connecting";
              const receiveBlocked = ch.receive_health?.status === "blocked";
              const startupError = ch.startup_error ?? (receiveBlocked ? {
                code: ch.receive_health?.error_code ?? "lifecycle_failed", message: t("startupError.lifecycle_failed"),
              } : null);
              const attention = deliveryBlocked || recovering || connecting || !!startupError;
              const state = deliveryBlocked ? "deliveryPending" : recovering ? "receiveRecovering" : connecting ? "connecting" : ch.running ? "running" : "stopped";
              return (
                <div key={ch.name} className="bg-white border rounded-lg p-4 flex items-center gap-4">
                  <span aria-hidden="true" className={`w-3 h-3 shrink-0 rounded-full ${attention ? "bg-yellow-400" : ch.running ? "bg-green-500" : ch.enabled ? "bg-yellow-400" : "bg-gray-300"}`} />
                  <div className="flex-1">
                    <div className="font-medium text-sm">{ch.name}</div>
                    {ch.restart_required && <div className="text-xs text-amber-700">{t("savedPending")}</div>}
                    {ch.enabled_managed && <div className="text-xs text-gray-500">{t("managedEnabled")}</div>}
                    {ch.running && ch.delivery_health && <p className={`text-xs mt-1 ${ch.delivery_health === "ready" ? "text-gray-500" : "text-amber-700"}`}>
                      {t(`deliveryHealth.${ch.delivery_health}`, { defaultValue: t("deliveryPending") })}
                      {ch.delivery_health === "cooling_down" && ch.delivery_recovery?.retry_at_ms ? ` · ${t("delivery.retryAt", { time: dateTime(ch.delivery_recovery.retry_at_ms) })}` : ""}
                    </p>}
                    {recovering && <p className="text-xs mt-1 text-amber-800">
                      {t("recoveringRooms", { count: ch.receive_health?.pending_room_count ?? 0 })}
                    </p>}
                    {connecting && <p className="text-xs mt-1 text-amber-800">{t("connectingHint")}</p>}
                    {startupError && !ch.running && <p className="text-xs mt-1 text-amber-800">
                      {t(`startupError.${startupError.code}`, { defaultValue: startupError.message })}
                      {canWrite && <> <Link className="underline" to="/config">{t("openConfig")}</Link></>}
                    </p>}
                    <div className="text-xs text-gray-500 flex gap-3">
                      <span>{ch.enabled ? t("common:enabled") : t("common:disabled")}</span>
                      {ch.group_policy && <span>{t("groupPolicy", { policy: ch.group_policy })}</span>}
                      {ch.allow_from_count != null && ch.allow_from_count > 0 && (
                        <span>{t("allowFrom", { count: ch.allow_from_count })}</span>
                      )}
                    </div>
                  </div>
                  <span role="status" className={`text-xs px-2 py-0.5 rounded ${attention || (!ch.running && ch.enabled) ? "bg-yellow-100 text-yellow-700" : ch.running ? "bg-green-100 text-green-700" : "bg-gray-100 text-gray-500"}`}>
                    {t(state)}
                  </span>
                  <div className="flex items-center gap-1">
                    {ch.running && <button onClick={() => lifecycle(ch, "stop")}
                      disabled={!canWrite || inflight !== null}
                      aria-label={t("stopAria", { name: ch.name })} title={t("stopHint")}
                      className="p-1.5 rounded text-red-600 hover:bg-red-50 disabled:opacity-40">
                      <Power size={15} />
                    </button>}
                    {ch.enabled && <button onClick={() => lifecycle(ch, ch.running ? "restart" : "start")}
                      disabled={!canWrite || inflight !== null}
                      aria-label={t(ch.running ? "restartAria" : "startAria", { name: ch.name })}
                      className="p-1.5 rounded hover:bg-gray-100 disabled:opacity-40">
                      {ch.running ? <RotateCw size={15} className={inflight === `${ch.name}:restart` ? "animate-spin" : ""} /> : <Power size={15} />}
                    </button>}
                    <button role="switch" aria-checked={ch.enabled} onClick={() => toggleEnabled(ch)}
                      disabled={!canWrite || inflight !== null || ch.enabled_managed}
                      aria-label={t(ch.enabled ? "disableAria" : "enableAria", { name: ch.name })}
                      className={`w-10 h-5 rounded-full transition-colors disabled:opacity-40 ${ch.enabled ? "bg-blue-600" : "bg-gray-300"}`}>
                      <div className={`w-4 h-4 bg-white rounded-full shadow transition-transform ${ch.enabled ? "translate-x-5" : "translate-x-0.5"}`} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Loadable>
      {isAdmin === true && <DeliveryRecovery />}
    </div>
  );
}
