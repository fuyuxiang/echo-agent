import { InlineButton } from "@/components/Button";
import { useEffect, useId, useRef, useState } from "react";
import { Folder, X } from "lucide-react";
import { filesystemPickDirectory } from "@/lib/agent-client";
import { displayPath } from "@/lib/display-path";
import { attachmentBasename } from "@/lib/user-message";
import { friendlyError } from "@/lib/error-format";

/** Bind a draft to a folder through the native picker. Existing sessions keep
 * their fixed directory; this control never navigates through session history. */
export function WorkspacePicker({
  cwd, onSelectWorkspace, disabled = false, automaticWorkspace = false,
  defaultWorkspaceCwd, projectDefault, onBusyChange, selectionKey, emptyLabel, actionLabel,
}: {
  cwd?: string;
  onSelectWorkspace: (cwd: string, trigger?: HTMLButtonElement | null) => void;
  disabled?: boolean;
  automaticWorkspace?: boolean;
  defaultWorkspaceCwd?: string;
  projectDefault?: { cwd?: string };
  onBusyChange?: (busy: boolean) => void;
  emptyLabel?: string;
  actionLabel?: string;
  /** Invalidate native results when navigation reuses the same control. */
  selectionKey?: string | number;
}) {
  const [pickError, setPickError] = useState<{ scope: string; message: string }>();
  const [picking, setPicking] = useState(false);
  const pickingRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const errorId = useId();
  const scope = JSON.stringify([selectionKey, cwd, automaticWorkspace, defaultWorkspaceCwd, projectDefault?.cwd]);
  const owner = useRef(scope);
  const generation = useRef(0);
  if (owner.current !== scope) { owner.current = scope; generation.current += 1; }
  const current = useRef({ scope, disabled, onSelectWorkspace });
  current.current = { scope, disabled, onSelectWorkspace };
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const directory = automaticWorkspace ? undefined : cwd || projectDefault?.cwd;
  const unselectedLabel = emptyLabel ?? (automaticWorkspace ? "自动工作区" : "工作目录");
  const selected = Boolean(directory);
  const canClear = selected && (projectDefault ? directory !== projectDefault.cwd : Boolean(defaultWorkspaceCwd));
  const error = pickError?.scope === scope ? pickError.message : undefined;
  const restoreFocus = () => {
    requestAnimationFrame(() => {
      const trigger = triggerRef.current;
      const modal = document.activeElement instanceof Element
        ? document.activeElement.closest('[aria-modal="true"]') : null;
      if (trigger && (!modal || modal.contains(trigger))) trigger.focus({ preventScroll: true });
    });
  };
  const pickFolder = async () => {
    if (pickingRef.current || disabled) return;
    pickingRef.current = true;
    setPicking(true);
    setPickError(undefined);
    onBusyChange?.(true);
    const request = generation.current;
    try {
      const result = await filesystemPickDirectory(directory || defaultWorkspaceCwd);
      if (!mounted.current || request !== generation.current || current.current.disabled || !result) return;
      current.current.onSelectWorkspace(result, triggerRef.current);
    } catch (cause) {
      if (mounted.current && request === generation.current) {
        setPickError({ scope, message: `无法选择文件夹：${friendlyError(cause)}` });
      }
    } finally {
      pickingRef.current = false;
      onBusyChange?.(false);
      if (mounted.current) {
        setPicking(false);
        if (request === generation.current) restoreFocus();
      }
    }
  };
  return <div className={`workspace-picker${selected ? " workspace-picker--selected" : ""}`}>
    <InlineButton type="button" ref={triggerRef} className="workspace-picker__trigger"
      disabled={disabled || picking} aria-busy={picking} data-modal-initial-focus={actionLabel ? "" : undefined}
      aria-label={actionLabel ?? (directory
        ? `工作目录：${displayPath(directory)}。点击更换`
        : emptyLabel ?? (automaticWorkspace ? "自动工作区：点击为本次任务选择固定目录" : "工作目录"))}
      aria-describedby={error ? errorId : undefined}
      aria-invalid={Boolean(error) || undefined}
      data-tip={directory
        ? `${displayPath(directory)}（点击更换）`
        : automaticWorkspace ? "每个任务自动分配独立文件夹；点击为本次任务选择固定目录" : "选择用于此任务的文件夹"}
      data-global-tooltip-skip-focus={picking ? "" : undefined}
      onClick={event => { event.stopPropagation(); void pickFolder(); }}>
      <Folder size={14} strokeWidth={1.75} aria-hidden="true" />
      <span className="workspace-picker__label">{picking
        ? "正在选择…"
        : actionLabel ?? (directory ? attachmentBasename(displayPath(directory)) : unselectedLabel)}</span>
    </InlineButton>
    {canClear && <InlineButton type="button" className="workspace-picker__clear" disabled={disabled || picking}
      aria-label={projectDefault ? "使用项目工作目录" : "取消选择工作目录"}
      data-tip={projectDefault ? "使用项目工作目录" : "取消选择"}
      onClick={event => {
        event.stopPropagation();
        setPickError(undefined);
        onSelectWorkspace("", triggerRef.current);
        restoreFocus();
      }}>{actionLabel && projectDefault ? "使用项目工作目录" : <X size={12} strokeWidth={1.75} aria-hidden="true" />}</InlineButton>}
    {error && <span className="workspace-picker__error" role="alert" id={errorId}>{error}</span>}
  </div>;
}
