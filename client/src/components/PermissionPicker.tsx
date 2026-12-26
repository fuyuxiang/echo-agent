import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Folder, Globe2, Hand, Monitor, ShieldAlert, ShieldCheck, Terminal, TriangleAlert } from "lucide-react";
import { CheckIcon, ChevronDownIcon } from "@/foundation/components/Icon/icons";
import { desktopPermissionModeSet, permissionModeGet, permissionModeSet, type PermissionMode, type PermissionModeStatus } from "@/lib/agent-client";
import { groupPermissionModeGet, groupPermissionModeSet } from "@/features/groups/group-client";
import { useAnchoredFloating } from "@/lib/use-anchored-floating";
import { useModalFocus } from "@/lib/use-modal-focus";
import { applyTaskPermissionResult, permissionModeStatusFromEvent, projectPermissionUnavailableReason, syncPendingTaskPermission, usePermissionModeStore } from "@/stores/permission-mode-store";

const MODES = [
  { id: "ask", label: "请求批准", desc: "编辑外部文件和使用互联网时始终询问", icon: Hand },
  { id: "auto", label: "帮我批准", desc: "仅对检测到的风险操作请求批准", icon: ShieldCheck },
  { id: "always-approve", label: "完全访问权限", desc: "可不受限制地访问互联网和你电脑上的任何文件", icon: ShieldAlert },
] as const;

const FULL_ACCESS_DETAILS = [
  { icon: Folder, title: "文件和文件夹", text: "可读写当前账户有权访问的文件，包括工作区外的文件。" },
  { icon: Terminal, title: "终端命令", text: "可在工作区外运行命令，仍受系统和组织策略限制。" },
  { icon: Globe2, title: "互联网和浏览器", text: "可联网。控制浏览器需有效连接和当前任务授权，上传和提交需逐次确认。" },
  { icon: Monitor, title: "桌面和已连接的应用", text: "需系统授权，且仅限本任务允许的应用。发送数据等高影响操作需逐次确认。" },
];

export function PermissionPicker({
  onToast, triggerLabel, compact = false, sessionId, groupId, groupPermissionMode, groupPermissionRevision, disabled = false, deferred = false, inheritTaskDefault = false,
}: {
  onToast?: (msg: string) => void;
  triggerLabel?: string;
  sessionId?: string;
  compact?: boolean;
  groupId?: string;
  groupPermissionMode?: PermissionMode;
  groupPermissionRevision?: number;
  disabled?: boolean;
  deferred?: boolean;
  inheritTaskDefault?: boolean;
  showLockedAsText?: boolean;
}) {
  const saved = usePermissionModeStore(state => sessionId ? state.statuses[sessionId] : state.capabilityStatus);
  const pending = usePermissionModeStore(state => sessionId && !groupId ? state.pending[sessionId] : undefined);
  const [groupStatus, setGroupStatus] = useState<PermissionModeStatus>();
  const status = groupId ? groupStatus : saved;
  // Native policy broadcasts use the default envelope. Only policy changes
  // should refresh other pickers, never the user's choice in a different task.
  const lockedMode = usePermissionModeStore(({ capabilityStatus: policy }) =>
    policy?.locked ? policy.configuredPermissionMode : undefined);
  const autoAvailable = usePermissionModeStore(state => state.capabilityStatus?.autoModeAvailable ?? true);
  const fullAvailable = usePermissionModeStore(state => state.capabilityStatus?.alwaysApproveAvailable ?? true);
  const readState = usePermissionModeStore(state => state.projectPermissionRead);
  const refreshDefault = usePermissionModeStore(state => state.refreshProjectPermission);
  const setStatus = usePermissionModeStore(state => state.setStatus);
  const [retry, setRetry] = useState(0);
  const [readFailed, setReadFailed] = useState(false);
  const refresh = () => sessionId || groupId ? setRetry(n => n + 1) : void refreshDefault();
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<PermissionModeStatus>();
  const confirm = !!confirmation;
  const [saving, setSaving] = useState(false);
  const busy = saving || pending?.syncing === true;
  const [error, setError] = useState<string>();
  const menuError = error ?? (status?.runtimeSyncState === "failed" ? status.runtimeSyncError : undefined);
  const writing = useRef<symbol | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const current = MODES.find(mode => mode.id === (pending?.mode ?? status?.permissionMode)) ?? MODES[0];
  const unavailable = status && projectPermissionUnavailableReason(status);
  const { style } = useAnchoredFloating(trigger, menu, open, {
    preferredPlacement: "top", align: "start", width: "content", maxWidth: 280, estimatedHeight: 232, maxHeight: 280,
  });
  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus();
  }, []);

  useLayoutEffect(() => {
    setGroupStatus(undefined);
    setReadFailed(false);
    setSaving(false);
    setOpen(false);
    setConfirmation(undefined);
    setError(undefined);
    return () => { writing.current = null; };
  }, [sessionId, groupId]);

  useEffect(() => {
    const { projectPermissionRead, statuses } = usePermissionModeStore.getState();
    if (!sessionId && !groupId) {
      if (!projectPermissionRead || projectPermissionRead.phase === "failed") void refreshDefault();
      return;
    }
    let stale = false;
    const read = async () => {
      const payload = groupId ? await groupPermissionModeGet(groupId) : await permissionModeGet(sessionId);
      if (stale) return;
      const result = permissionModeStatusFromEvent(payload);
      if (!result || result.sessionId !== sessionId) throw new Error("任务权限状态无效");
      if (groupId) setGroupStatus(previous =>
        (result.modeRevision ?? -1) < (previous?.modeRevision ?? -1) ? previous : result);
      else if (sessionId) {
        const latest = usePermissionModeStore.getState().statuses[sessionId];
        // A policy event during IPC wins ties, even if the saved choice didn't change.
        if (statuses[sessionId] === latest || (result.modeRevision ?? -1) > (latest?.modeRevision ?? -1)) setStatus(result);
      }
      setReadFailed(false);
    };
    void read().catch(() => { if (!stale) setReadFailed(true); });
    return () => { stale = true; };
  }, [sessionId, groupId, groupPermissionMode, groupPermissionRevision, refreshDefault, retry, setStatus, lockedMode, autoAvailable, fullAvailable]);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      (menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)') ??
        menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)'))?.focus();
    });
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!root.current?.contains(target) && !menu.current?.contains(target)) setOpen(false);
    };
    document.addEventListener("mousedown", outside);
    return () => { cancelAnimationFrame(frame); document.removeEventListener("mousedown", outside); };
  }, [open]);

  const save = async (mode: PermissionMode, confirmed = false) => {
    if (writing.current || !status || disabled || busy) return;
    // An explicit re-selection in a historical task also remembers its mode.
    const operation = Symbol();
    writing.current = operation;
    const expectedRevision = (confirmation ?? status).modeRevision;
    setSaving(true);
    setError(undefined);
    try {
      if (groupId) {
        const result = await groupPermissionModeSet(groupId, mode, confirmed, expectedRevision);
        if (writing.current === operation) setGroupStatus(previous =>
          previous === status || (result.modeRevision ?? -1) > (previous?.modeRevision ?? -1) ? result : previous);
      } else if (sessionId && deferred) {
        const store = usePermissionModeStore.getState();
        if (store.pending[sessionId]?.syncing) return;
        store.setPending(sessionId, { mode, confirmed, expectedRevision });
      } else if (sessionId && pending) {
        // Another action may have restored the workspace before the next send.
        await syncPendingTaskPermission(sessionId, { mode, confirmed, expectedRevision });
      } else if (sessionId) {
        const result = await permissionModeSet(sessionId, mode, confirmed, expectedRevision);
        applyTaskPermissionResult(sessionId, result);
      } else {
        setStatus(await desktopPermissionModeSet(mode, confirmed, expectedRevision));
      }
      if (writing.current !== operation) return;
      setConfirmation(undefined);
      close();
    } catch (cause) {
      if (writing.current !== operation) return;
      const message = `权限模式切换失败：${String(cause).replace(/^Error:\s*/, "")}`;
      setError(message);
      onToast?.(message);
      refresh();
    } finally {
      if (writing.current === operation) {
        writing.current = null;
        setSaving(false);
      }
    }
  };

  const dismissConfirmation = useCallback(() => {
    if (writing.current) return;
    setError(undefined);
    setConfirmation(undefined);
    requestAnimationFrame(() => trigger.current?.focus());
  }, []);
  const dialog = useModalFocus<HTMLDivElement>(confirm, dismissConfirmation, null, () => trigger.current);

  const currentIcon = <current.icon className="permission-picker__trigger-icon" size={14} aria-hidden="true" />;
  if (inheritTaskDefault) {
    return (
      <div className="permission-picker__preview" role="group" aria-label="任务默认权限">
        {readState?.phase === "failed" || unavailable ? <>
          <span role="status">{unavailable || (readState?.phase === "failed" && readState.message)}</span>
          <button type="button" onClick={() => void refresh()}>重试读取权限</button>
        </> : <span className="permission-picker__value" role="status">
          {currentIcon}{status ? current.label : "正在读取任务默认权限…"}
        </span>}
      </div>
    );
  }

  return (
    <div className={`permission-picker${compact ? " permission-picker--compact" : ""}`} ref={root}>
      <button ref={trigger} type="button" disabled={disabled}
        className="echo-composer-meta__btn permission-picker__trigger" data-mode-id={current.id}
        aria-label={triggerLabel ?? (groupId ? `专家团权限：${current.label}` : current.label)}
        title={status?.lockedReason ?? (pending ? "下次发送时同步权限" : current.desc)} aria-haspopup="menu" aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => { setError(undefined); setOpen(!open); }}
        onKeyDown={event => {
          if (["ArrowUp", "ArrowDown"].includes(event.key)) { event.preventDefault(); setOpen(true); }
        }}>
        {currentIcon}
        {!compact && <span className="permission-picker__label">{triggerLabel ?? current.label}{pending && "（待生效）"}</span>}
        {!compact && <ChevronDownIcon size="sm" />}
      </button>
      {open && createPortal(
        <div ref={menu} id={id} style={style} role="menu" aria-label="权限模式" aria-busy={busy}
          className="permission-picker__popover permission-picker__popover--modes"
          onKeyDown={event => {
            if (event.key === "Escape") { event.stopPropagation(); close(); return; }
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]:not(:disabled)'));
            if (!options.length) return;
            const index = options.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1
              : (index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
            options[next]?.focus();
          }}>
          {menuError && <div className="permission-picker__status" role="alert">{menuError}</div>}
          {status?.lockedReason && <div className="permission-picker__status" role="status">{status.lockedReason}</div>}
          {pending && sessionId && <div className="permission-picker__status">
            下次发送时同步此权限，并更新新任务默认权限。
            <button type="button" className="permission-picker__retry" disabled={busy}
              onClick={() => usePermissionModeStore.getState().setPending(sessionId)}>取消待生效设置</button>
          </div>}
          {(sessionId || groupId ? readFailed : readState?.phase === "failed") && <button type="button" onClick={refresh}>重试读取权限</button>}
          <div className="permission-picker__modes">
            {MODES.map(item => {
              const reason = item.id === "auto" && status?.autoModeAvailable === false
                ? status.autoModeUnavailableReason ?? "帮我批准当前不可用"
                : item.id === "always-approve" && status?.alwaysApproveAvailable === false
                  ? status.alwaysApproveUnavailableReason ?? "完全访问当前不可用" : undefined;
              return <button key={item.id} type="button" data-mode-id={item.id} role="menuitemradio"
                className={`permission-picker__mode${current.id === item.id ? " permission-picker__mode--active" : ""}`}
                aria-checked={current.id === item.id} disabled={!status || busy || status.locked || Boolean(reason)}
                onClick={() => {
                  if (item.id === "always-approve") {
                    setOpen(false);
                    setConfirmation(status ?? undefined);
                  } else void save(item.id);
                }}>
                <item.icon className="permission-picker__mode-icon" size={19} aria-hidden="true" />
                <span className="permission-picker__mode-copy">
                  <span className="permission-picker__mode-label">{item.label}</span>
                  <span className="permission-picker__mode-desc">{reason ?? item.desc}</span>
                </span>
                {current.id === item.id && <CheckIcon size="sm" className="permission-picker__mode-check" />}
              </button>;
            })}
          </div>
        </div>, document.body)}
      {confirm && createPortal(
        <div className="permission-full-access-overlay">
        <div ref={dialog} role="alertdialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-scope`}
          className="permission-full-access">
          <h2 id={`${id}-title`}><TriangleAlert size={21} aria-hidden="true" />开启完全访问权限？</h2>
          <ul>{FULL_ACCESS_DETAILS.map(({ icon: Icon, title, text }) =>
            <li key={title}><Icon size={19} aria-hidden="true" /><div><strong>{title}</strong><p>{text}</p></div></li>,
          )}</ul>
          <p id={`${id}-scope`}>{sessionId && !groupId && deferred && "下次发送时生效。"}{groupId ? "对本专家团的协调员与全部成员生效。" : sessionId
            ? "本任务待审批的操作经复核后，符合条件的将自动执行。新任务默认完全访问，其他已有任务不受影响。"
            : "新任务默认完全访问，重启后仍生效。已有任务不受影响。"}</p>
          {error && <p role="alert">{error}</p>}
          <div className="permission-picker__confirm-actions">
            <button type="button" className="btn btn--ghost" disabled={busy} onClick={dismissConfirmation}>取消</button>
            <button type="button" className="btn btn--danger" disabled={busy} onClick={() => void save("always-approve", true)}>开启完全访问</button>
          </div>
        </div>
        </div>, document.body)}
    </div>
  );
}
