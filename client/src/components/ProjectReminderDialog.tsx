import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { captureTeamProjectOperation } from "@/lib/team-project-client";
import { useProjectReminderPreferences } from "@/lib/project-reminders";
import { loadDesktopNotifyStatus, type DesktopNotifyStatus } from "@/lib/notify-channels";
import { useModalFocus } from "@/lib/use-modal-focus";
import { AssistantWeixinDialog } from "./AssistantWelcome";

type WeixinPreference = { connected: boolean; contextReady: boolean; enabled: boolean; requiresRebind?: boolean };

async function weixinPreference(projectId: string, enabled?: boolean) {
  const identity = captureTeamProjectOperation();
  const result = await invoke<WeixinPreference>("weixin_project_reminder_settings", {
    projectId, expectedGeneration: identity.expectedGeneration, ...(enabled !== undefined && { enabled }),
  });
  identity.assertCurrent();
  if (!result || typeof result.enabled !== "boolean") throw new Error("微信提醒状态暂不可用。");
  return result;
}

export function ProjectReminderDialog({ account, projectId, name, onClose }: {
  account: string; projectId: string; name: string; onClose: () => void;
}) {
  const [preferences, save] = useProjectReminderPreferences(account, projectId);
  const [desktop, setDesktop] = useState<DesktopNotifyStatus>();
  const [wechat, setWechat] = useState<WeixinPreference>();
  const [pairing, setPairing] = useState(false);
  const [busy, setBusy] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const close = () => { if (!pairing) onClose(); };
  const ref = useModalFocus<HTMLDivElement>(!pairing, close);
  const current = useRef({ preferences, save });
  current.current = { preferences, save };
  useEffect(() => {
    if (pairing) return;
    let active = true;
    setError("");
    setBusy(true);
    void Promise.allSettled([loadDesktopNotifyStatus(), weixinPreference(projectId)]).then(([device, channel]) => {
      if (!active) return;
      const status = channel.status === "fulfilled" ? channel.value : undefined;
      setDesktop(device.status === "fulfilled" ? device.value : undefined);
      setWechat(status);
      if (status && !status.enabled && current.current.preferences.wechat && !current.current.save({ wechat: false })) {
        setError("本机偏好保存失败，请重试。");
      }
      setBusy(false);
    });
    return () => { active = false; };
  }, [projectId, account, pairing, refresh]);

  const setWeixin = async (enabled: boolean) => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const status = await weixinPreference(projectId, enabled);
      setWechat(status);
      if (!save({ wechat: status.enabled })) {
        if (status.enabled) setWechat(await weixinPreference(projectId, false));
        throw new Error("未能保存到本机，请重试。");
      }
    } catch (e) { setError(String(e).replace(/^Error:\s*/, "")); }
    finally { setBusy(false); }
  };
  const ready = !!wechat?.connected && wechat.contextReady;
  const wechatOn = !!wechat?.enabled && preferences.wechat;
  const retry = !busy && (!desktop?.enabled || !ready || !!error);
  if (pairing) return createPortal(<AssistantWeixinDialog mode="bind" onClose={() => setPairing(false)}
    onConnected={() => setPairing(false)} />, document.body);

  return createPortal(<div className="modal-overlay" onClick={close}>
    <div ref={ref} tabIndex={-1} className="create-colleague-dialog project-reminder-dialog" role="dialog" aria-modal="true"
      aria-label="我的提醒" onClick={e => e.stopPropagation()}>
      <div className="create-colleague-header"><h3>我的提醒</h3>
        <button type="button" className="create-colleague-close" aria-label="关闭我的提醒" onClick={close}><X size={18} /></button>
      </div>
      <div className="create-colleague-body">
        <p className="project-workspace-hint">仅提醒我在「{name}」中的新分派、临期任务和待验收事项。</p>
        <div className="project-settings-choice">
          <span>桌面提醒<small>{desktop?.enabled ? "使用这台设备的系统通知" : desktop?.source === "policy" ? "组织策略已关闭桌面通知"
            : desktop ? "请先在应用设置中开启桌面通知" : busy ? "正在读取通知设置…" : "桌面通知状态不可用"}</small></span>
          <label className="sk-toggle">
            <input type="checkbox" role="switch" aria-label="桌面提醒" checked={preferences.desktop}
              disabled={busy || (!desktop?.enabled && !preferences.desktop)} onChange={e => {
                setError(save({ desktop: e.target.checked }) ? "" : "未能保存到本机，请重试。");
              }} />
            <span className="sk-toggle-track"><span className="sk-toggle-thumb" /></span>
          </label>
        </div>
        <div className="project-settings-choice">
          <span>微信提醒<small>{!wechat ? busy ? "正在读取微信连接…" : "微信状态不可用"
            : wechat.requiresRebind ? "当前微信已关联其他账号，请在 Echo 助理中重新绑定本人的微信。"
              : !wechat.connected ? "请先绑定 Echo 助理微信" : !ready ? "请在微信给 Echo 发一条消息，再刷新状态。"
              : "仅提示待办类型。更换微信后需要重新开启。"}</small></span>
          {wechat && !wechat.connected && !wechat.requiresRebind && <button type="button" className="pd-btn pd-btn--small" disabled={busy}
            onClick={() => setPairing(true)}>绑定微信</button>}
          <label className="sk-toggle">
            <input type="checkbox" role="switch" aria-label="微信提醒" checked={wechatOn} disabled={busy || (!ready && !wechatOn)}
              onChange={e => void setWeixin(e.target.checked)} />
            <span className="sk-toggle-track"><span className="sk-toggle-thumb" /></span>
          </label>
        </div>
        <p className="project-workspace-hint">设置仅在此设备生效，需保持 Echo 运行并联网。</p>
        {error && <p role="alert" className="project-inline-error">{error}</p>}
        {retry && <button type="button" className="pd-btn pd-btn--small" onClick={() => setRefresh(n => n + 1)}>刷新状态</button>}
      </div>
    </div>
  </div>, document.body);
}
