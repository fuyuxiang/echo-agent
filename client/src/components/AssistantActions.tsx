import { listen } from "@tauri-apps/api/event";
import {
  ArrowRight, ChevronDown, ChevronRight, CircleAlert, CircleCheck, MessageCircle,
  Pencil, QrCode, RefreshCw, Settings, Unlink, X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { assistantHandoffs, resolveAssistantHandoff, resolveAssistantProduct, type AssistantHandoff, type AssistantPreferences } from "@/lib/assistant-client";
import { weixinDisconnect, weixinStatus, type WeixinStatus } from "@/lib/weixin-client";
import type { Navigation } from "@/lib/assistant-products";
import { ActionMenu, ActionMenuItem } from "./ActionMenu";
import { useAppDialog } from "./AppDialog";
import { AssistantPreferencesDialog } from "./AssistantPreferencesDialog";
import { AssistantWelcome, AssistantWeixinDialog, type AssistantWeixinMode } from "./AssistantWelcome";
import { Button, IconButton, InlineButton } from "./Button";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "./ui/dialog";

function HandoffDialog({ request, resolve }: {
  request: AssistantHandoff;
  resolve: (selection: number[] | boolean) => Promise<void>;
}) {
  const [selection, setSelection] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const submit = (indices: number[] | boolean) => {
    if (busy) return;
    setBusy(true);
    void resolve(indices).finally(() => setBusy(false));
  };
  if (request.product) return <Dialog open onOpenChange={open => { if (!open) submit(false); }}>
    <DialogContent showCloseButton={false} className="max-h-[85vh] overflow-auto">
      <DialogTitle>{request.title}</DialogTitle>
      <p className="whitespace-pre-wrap break-words">{request.detail}</p>
      <DialogFooter>
        <Button disabled={busy} onClick={() => submit(false)}>取消操作</Button>
        <Button variant="primary" loading={busy} onClick={() => submit(true)}>确认操作</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
  return <Dialog open onOpenChange={open => { if (!open) submit([]); }}>
    <DialogContent showCloseButton={false} className="max-h-[85vh] overflow-auto">
      <DialogTitle>{request.title} · 选择交办附件</DialogTitle>
      <p className="whitespace-pre-wrap break-words">{request.detail}</p>
      <fieldset className="grid gap-2" disabled={busy}>
        <legend className="mb-2">仅将勾选的附件副本交给本人任务，不向团队发布。</legend>
        {request.files.map((name, index) => <label key={index} className="flex items-center gap-2 break-all">
          <input type="checkbox" checked={selection.includes(index + 1)}
            onChange={event => setSelection(event.target.checked
              ? [...selection, index + 1] : selection.filter(value => value !== index + 1))} />
          {index + 1}. {name}
        </label>)}
      </fieldset>
      <DialogFooter>
        <Button disabled={busy} onClick={() => submit([])}>取消交办</Button>
        <Button variant="primary" loading={busy} disabled={!selection.length} onClick={() => submit(selection)}>确认交办</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

const labels = {
  checking: "正在检查微信",
  unknown: "微信状态未知",
  unbound: "绑定微信",
  connecting: "微信连接中",
  online: "微信已连接",
  offline: "微信重连中",
  expired: "微信会话失效",
  pending: "微信待激活",
};
type Phase = keyof typeof labels;
type Mode = AssistantWeixinMode | "edit";
type Notice = "expired" | "unbound";

function connectionPhase(status: WeixinStatus | null | undefined): Phase {
  if (status === undefined) return "checking";
  if (!status) return "unknown";
  if (!status.connected) return status.bindingPresent ? "expired" : "unbound";
  if (status.sessionExpired) return "expired";
  if (status.connecting) return status.contextReady === false ? "pending" : "connecting";
  if (!status.online) return "offline";
  return status.contextReady === false ? "pending" : "online";
}

function WeixinAction({ phase, session, open, refresh, disconnect, dismiss }: {
  phase: Phase;
  session: string;
  open: (mode: Mode) => void;
  refresh: () => void;
  disconnect: () => void;
  dismiss: () => void;
}) {
  const label = labels[phase];
  const dot = <i className={`assistant-weixin-dot assistant-weixin-dot--${phase}`} />;
  if (phase === "checking" || phase === "unknown" || phase === "unbound") {
    const Icon = phase === "unbound" ? MessageCircle : RefreshCw;
    return <InlineButton className="assistant-shortcut assistant-shortcut--bind" disabled={phase === "checking"}
      title={phase === "unknown" ? "重试获取微信状态" : undefined}
      onClick={phase === "unbound" ? () => open("bind") : refresh}>
      <Icon size={16} aria-hidden="true" />{label}
    </InlineButton>;
  }
  const expired = phase === "expired";
  const [heading, detail] = {
    expired: ["微信会话已失效", "暂时无法收发微信消息。若已在手机解绑，可清除本机绑定。"],
    offline: ["正在重新连接", "暂时无法连接微信，Echo 会自动重试。"],
    connecting: ["正在连接微信", "正在确认连接状态，请稍候。"],
    pending: ["微信已绑定", "在微信给 ClawBot 发一条消息，即可激活。"],
    online: [label, `当前会话为 ${session}，正在接收微信消息。`],
  }[phase];
  return <ActionMenu label={label} menuLabel="微信管理" resetKey={phase}
    triggerClassName="assistant-shortcut" menuClassName="assistant-weixin-menu"
    trigger={<>{dot}{label}<ChevronDown size={14} aria-hidden="true" /></>}
    onOpenChange={visible => { if (visible) { dismiss(); refresh(); } }}>
    {({ close }) => <>
      <div className="assistant-weixin-menu__status">
        <strong>{dot}{heading}</strong>
        <p>{detail}</p>
      </div>
      {phase === "pending" && <ActionMenuItem onClick={() => { close(true); open("activation"); }}>
        <MessageCircle size={16} />查看激活步骤
      </ActionMenuItem>}
      {phase === "online" && <ActionMenuItem onClick={() => { close(true); open("permissions"); }}>
        <Settings size={16} />微信设置<ChevronRight size={15} />
      </ActionMenuItem>}
      <ActionMenuItem onClick={() => { close(true); open("rebind"); }}>
        <QrCode size={16} />重新绑定微信
      </ActionMenuItem>
      <ActionMenuItem className="assistant-weixin-menu__danger" onClick={() => { close(true); disconnect(); }}>
        <Unlink size={16} />{expired ? "清除本机绑定" : "解除绑定"}
      </ActionMenuItem>
    </>}
  </ActionMenu>;
}

function WeixinNotice({ notice, open, dismiss }: {
  notice: Notice;
  open: (mode: Mode) => void;
  dismiss: () => void;
}) {
  const expired = notice === "expired";
  const Icon = expired ? CircleAlert : CircleCheck;
  return <div role="status" className={`assistant-weixin-notice assistant-weixin-notice--${notice}`}>
    <Icon size={19} />
    <div>
      <strong>{expired ? "微信会话已失效" : "微信绑定已解除"}</strong>
      <p>{expired ? "暂时无法收发微信消息。桌面对话不受影响。" : "桌面对话已保留。如需继续接收消息，请重新绑定微信。"}</p>
      <InlineButton onClick={() => open(expired ? "rebind" : "bind")}>
        {expired ? "重新绑定微信" : "绑定微信"}<ArrowRight size={14} />
      </InlineButton>
    </div>
    <IconButton label="关闭微信提醒" onClick={dismiss}><X size={16} /></IconButton>
  </div>;
}

export function useAssistantActions(scope: string | null, name: string,
  onSaved: (preferences: AssistantPreferences) => void, showToast: (text: string) => void, navigation?: Navigation) {
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation && { ...navigation, connect: scope ? () => command("bind") : undefined };
  useEffect(() => {
    const listener = listen<string>("assistant://product", ({ payload }) => {
      void import("@/lib/assistant-products").then(({ processTicket }) => processTicket(payload, navigationRef.current))
        .catch(() => showToast("无法返回助理操作结果，请核对目标状态。"));
    }).catch(() => undefined);
    return () => { void listener.then(stop => stop?.()); };
  }, [showToast]);
  const [status, setStatus] = useState<WeixinStatus | null>();
  const [mode, setMode] = useState<Mode>();
  const [notice, setNotice] = useState<Notice>();
  const previous = useRef<Phase>();
  const revision = useRef(0);
  const { requestConfirmation, dialog } = useAppDialog(scope);
  const [handoffNotice, setHandoffNotice] = useState<{ session: string }>();
  const [pending, setPending] = useState<{ session: string; request: AssistantHandoff }>();
  const handoff = pending?.session === scope ? pending.request : undefined;
  useEffect(() => {
    let active = true;
    const listener = listen<string>("assistant://handoff", ({ payload }) => {
      if (active) setHandoffNotice({ session: payload });
    }).catch(() => undefined);
    return () => {
      active = false;
      void listener.then(stop => stop?.());
    };
  }, []);
  useEffect(() => {
    if (!scope || handoffNotice?.session !== scope) return;
    let active = true;
    void assistantHandoffs(scope).then(([request]) => {
      if (active && request) setPending({ session: scope, request });
    }).catch(error => { if (active) showToast(String(error)); });
    return () => {
      active = false;
      setPending(undefined);
    };
  }, [handoffNotice, scope, showToast]);
  const phase = connectionPhase(status);
  const dismiss = () => setNotice(undefined);
  const open = (next: Mode) => { dismiss(); setMode(next); };
  const close = () => setMode(undefined);

  // A slow status read must not overwrite a newer notification or reopen a dialog after navigation.
  const refresh = useCallback(async () => {
    const request = ++revision.current;
    const next = await weixinStatus().catch(() => null);
    if (request !== revision.current) return;
    setStatus(next);
    const current = connectionPhase(next);
    if (current === "unknown") setNotice(undefined);
    else if (current !== previous.current) {
      if (current === "expired") setNotice("expired");
      else if (current === "unbound" && previous.current) setNotice("unbound");
      else setNotice(undefined);
      previous.current = current;
    }
    setMode(active => {
      if (active === "activation" && current !== "pending") return undefined;
      if (active === "permissions" && (current === "unbound" || current === "expired")) return undefined;
      return active;
    });
    return current;
  }, []);

  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let active = true;
    const update = async () => {
      if (!active) return;
      if (scope) return void refresh();
      // Outside Echo, react only to desktop events. No polling or automatic navigation.
      const request = ++revision.current;
      const current = connectionPhase(await weixinStatus().catch(() => null));
      if (!active || request !== revision.current || current === "unknown") return;
      if (current === "expired" && previous.current !== current) {
        showToast("微信会话已失效，请在个人助手右上角重新绑定微信。");
      }
      previous.current = current;
    };
    const subscriptions = ["weixin://status-changed", "assistant://binding-changed"].map(event =>
      listen(event, update).catch(() => undefined));
    return () => {
      active = false;
      subscriptions.forEach(subscription => void subscription.then(stop => stop?.()));
    };
  }, [scope, refresh, showToast]);

  useEffect(() => {
    if (!scope) return;
    const update = () => { void refresh(); };
    update();
    window.addEventListener("focus", update);
    const timer = window.setInterval(() => { if (!document.hidden) update(); }, 30_000);
    return () => {
      revision.current++;
      window.clearInterval(timer);
      window.removeEventListener("focus", update);
      setStatus(undefined);
      setMode(undefined);
      setNotice(undefined);
    };
  }, [scope, refresh]);

  useEffect(() => {
    if (notice !== "unbound") return;
    const timer = window.setTimeout(() => setNotice(undefined), 7000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const disconnect = (current: Phase) => {
    dismiss();
    const expired = current === "expired";
    requestConfirmation({
      title: expired ? "清除本机微信绑定？" : "解除微信绑定？",
      description: "这台电脑将停止收发微信消息，并清除本机绑定凭据。桌面对话会保留，之后可以重新扫码绑定。",
      confirmLabel: expired ? "清除绑定" : "解除绑定",
      danger: true,
      action: async () => {
        try {
          await weixinDisconnect();
        } finally {
          await refresh();
        }
      },
    });
  };

  const command = async (action: "bind" | "rebind" | "disconnect" | "status") => {
    if (!scope) return;
    if (action === "rebind") return open("rebind");
    const current = await refresh();
    if (!current) return;
    if (current === "unknown") return showToast("微信状态读取失败，请重试");
    if (action === "disconnect") return current === "unbound" ? showToast("微信尚未连接") : disconnect(current);
    if (current === "unbound") return open("bind");
    if (current === "pending") return open("activation");
    if (current === "expired" && action === "bind") return open("rebind");
    showToast(labels[current]);
  };

  return {
    command,
    modalOpen: !!scope && !!(mode || dialog || handoff),
    header: scope && <>
      <WeixinAction phase={phase} session={status?.activeSessionTitle || (status?.activeSession ? "当前任务" : name)}
        open={open} disconnect={() => disconnect(phase)} refresh={refresh} dismiss={dismiss} />
      <InlineButton aria-label="编辑助手" data-tip="编辑助手" className="assistant-shortcut assistant-shortcut--edit" onClick={() => open("edit")}>
        <Pencil size={16} aria-hidden="true" /><span>编辑</span>
      </InlineButton>
    </>,
    introduction: <AssistantWelcome name={name}
      status={scope && phase !== "unbound" ? labels[phase] : undefined}
      onConnect={scope && phase === "unbound" ? () => open("bind") : undefined} />,
    dialogs: scope && <>
      {mode === "edit" ? <AssistantPreferencesDialog onClose={close} onSaved={saved => { onSaved(saved); close(); }} />
        : mode && <AssistantWeixinDialog key={mode} mode={mode} onClose={close}
            onConnected={() => { setMode("activation"); void refresh(); }} />}
      {dialog}
      {handoff && !mode && !dialog && <HandoffDialog key={handoff.id} request={handoff} resolve={async selection => {
        try {
          showToast(typeof selection === "boolean"
            ? await resolveAssistantProduct(scope, handoff.id, selection)
            : await resolveAssistantHandoff(scope, handoff.id, selection));
        } catch (error) {
          showToast(String(error));
        } finally {
          setPending(current => current?.request.id === handoff.id ? undefined : current);
          setHandoffNotice(current => current === handoffNotice ? undefined : current);
        }
      }} />}
      {notice && !mode && !dialog && !handoff && <WeixinNotice notice={notice} open={open} dismiss={dismiss} />}
    </>,
  };
}
