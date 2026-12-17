import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Folder, Globe2, Hand, Monitor, ShieldAlert, ShieldCheck, Terminal, TriangleAlert } from "lucide-react";
import { CheckIcon, ChevronDownIcon } from "@/foundation/components/Icon/icons";
import { desktopPermissionModeSet, type PermissionMode } from "@/lib/agent-client";
import { useAnchoredFloating } from "@/lib/use-anchored-floating";
import { useModalFocus } from "@/lib/use-modal-focus";
import { projectPermissionUnavailableReason, usePermissionModeStore } from "@/stores/permission-mode-store";

const MODES = [
  { id: "ask", label: "请求批准", desc: "编辑外部文件和使用互联网时始终询问", icon: Hand },
  { id: "auto", label: "帮我批准", desc: "仅对检测到的风险操作请求批准", icon: ShieldCheck },
  { id: "always-approve", label: "完全访问权限", desc: "可不受限制地访问互联网和你电脑上的任何文件", icon: ShieldAlert },
] as const;

const FULL_ACCESS_DETAILS = [
  { icon: Folder, title: "文件和文件夹", text: "读取和修改当前系统账户有权访问的文件，包括工作区外的文件。" },
  { icon: Terminal, title: "终端命令", text: "在工作区外运行命令，仍须遵守系统和组织策略。" },
  { icon: Globe2, title: "互联网和浏览器", text: "使用工具访问互联网。控制浏览器需要有效连接和当前任务授权，上传和提交按操作确认。" },
  { icon: Monitor, title: "桌面和已连接的应用", text: "控制桌面需要系统授权及当前任务的应用范围。发送数据等高影响操作按操作确认。" },
];

export function PermissionPicker({
  onToast, triggerLabel, compact = false, groupId, disabled = false, inheritTaskDefault = false,
}: {
  onToast?: (msg: string) => void;
  triggerLabel?: string;
  sessionId?: string;
  compact?: boolean;
  groupId?: string;
  groupPermissionMode?: PermissionMode;
  disabled?: boolean;
  inheritTaskDefault?: boolean;
  showLockedAsText?: boolean;
}) {
  const status = usePermissionModeStore(state => state.capabilityStatus);
  const readState = usePermissionModeStore(state => state.projectPermissionRead);
  const refresh = usePermissionModeStore(state => state.refreshProjectPermission);
  const setStatus = usePermissionModeStore(state => state.setStatus);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const writing = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const current = MODES.find(mode => mode.id === status?.permissionMode) ?? MODES[0];
  const unavailable = status && projectPermissionUnavailableReason(status);
  const { style } = useAnchoredFloating(trigger, menu, open, {
    preferredPlacement: "top", align: "start", width: "content", maxWidth: 280, estimatedHeight: 232, maxHeight: 280,
  });
  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus();
  }, []);

  useEffect(() => {
    const { projectPermissionRead } = usePermissionModeStore.getState();
    if (!projectPermissionRead || projectPermissionRead.phase === "failed") void refresh();
  }, [refresh]);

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
    if (writing.current) return;
    if (mode === status?.configuredPermissionMode) { close(); return; }
    writing.current = true;
    setBusy(true);
    setError(undefined);
    try {
      setStatus(await desktopPermissionModeSet(mode, confirmed));
      setConfirm(false);
      close();
    } catch (cause) {
      const message = `权限模式切换失败：${String(cause).replace(/^Error:\s*/, "")}`;
      setError(message);
      onToast?.(message);
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };

  const dismissConfirmation = useCallback(() => {
    if (writing.current) return;
    setError(undefined);
    setConfirm(false);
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
        title={status?.lockedReason ?? current.desc} aria-haspopup="menu" aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => { setError(undefined); setOpen(!open); }}
        onKeyDown={event => {
          if (["ArrowUp", "ArrowDown"].includes(event.key)) { event.preventDefault(); setOpen(true); }
        }}>
        {currentIcon}
        {!compact && <span className="permission-picker__label">{triggerLabel ?? current.label}</span>}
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
          {error && <div className="permission-picker__status" role="alert">{error}</div>}
          {status?.lockedReason && <div className="permission-picker__status" role="status">{status.lockedReason}</div>}
          {readState?.phase === "failed" && <button type="button" onClick={() => void refresh()}>重试读取权限</button>}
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
                  if (item.id === "always-approve" && current.id !== item.id) {
                    setOpen(false);
                    setConfirm(true);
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
          <p id={`${id}-scope`}>此设置会在本机全局生效，重启后继续使用，直到你切换权限模式。</p>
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
