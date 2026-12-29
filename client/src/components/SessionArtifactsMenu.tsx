import { InlineButton } from "@/components/Button";
import { ArrowLeft, Check, ChevronRight, Circle, CircleDot, FileSpreadsheet, FolderOpen, ListChecks, Presentation, X } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { artifactFileKey } from "@/lib/artifact-file-key";
import type { SessionArtifact } from "@/lib/session-artifacts";
import type { PlanEntry } from "@/lib/types";
import { FileTypeIcon } from "@/lib/file-type-icon";
import { duplicateFileNames, inferFileTypeFromExt } from "@/lib/file-utils";

const LABEL = "成果与进度";
const MENU_ITEM = 'button[role="menuitem"]:not(:disabled)';

function fileParts(artifact: SessionArtifact) {
  const parts = artifact.path.split(/[\\/]/);
  const name = parts.pop() || artifact.title;
  return { name, folder: parts.pop() };
}

const planStatus = {
  completed: { label: "已完成", Icon: Check },
  in_progress: { label: "进行中", Icon: CircleDot },
  pending: { label: "待开始", Icon: Circle },
};

export function SessionArtifactsMenu({
  cwd, activeFile, deliverables, allArtifacts, onOpenArtifact, onOpenWorkspaceDirectory, onOpenTaskProgress,
  taskProgressHint, planEntries = [], planText, docked, portalContainer, workspaceTrigger, progress,
}: {
  cwd?: string;
  activeFile?: string;
  deliverables: readonly SessionArtifact[];
  allArtifacts: readonly SessionArtifact[];
  onOpenArtifact: (artifact: SessionArtifact) => void;
  onOpenWorkspaceDirectory?: () => void;
  onOpenTaskProgress?: () => void;
  taskProgressHint?: string;
  planEntries?: readonly PlanEntry[];
  planText?: string;
  docked: boolean;
  portalContainer: HTMLElement;
  workspaceTrigger: HTMLElement | null;
  progress: { open: boolean; onDismiss: () => void; tabs: ReactNode; body: ReactNode };
}) {
  const [dockedOpen, setDockedOpen] = useState(false);
  const [floatingOpen, setFloatingOpen] = useState(false);
  const open = (docked ? dockedOpen : floatingOpen) || progress.open;
  const showOverview = open && !progress.open;
  const surfaceId = useId();
  const progressId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const progressBackRef = useRef<HTMLButtonElement>(null);
  const progressEntryRef = useRef<HTMLButtonElement>(null);
  const scrollTop = useRef(0);
  const pendingFocus = useRef<"first" | "last" | "progress" | null>(null);
  const wasDocked = useRef(docked);
  const dismissProgress = progress.onDismiss;

  const dismiss = useCallback((restoreFocus = false) => {
    setFloatingOpen(false);
    dismissProgress();
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }, [dismissProgress]);
  const close = () => {
    setDockedOpen(false);
    dismiss(true);
  };
  const openOverview = (edge: "first" | "last" | "progress" = "first") => {
    if (!docked || edge === "progress") pendingFocus.current = edge;
    if (docked) setDockedOpen(true);
    else setFloatingOpen(true);
  };

  useLayoutEffect(() => {
    if (wasDocked.current === docked) return;
    wasDocked.current = docked;
    if (docked && floatingOpen) setDockedOpen(true);
    setFloatingOpen(false);
    if (!docked && progress.open) dismissProgress();
  }, [docked, floatingOpen, progress.open, dismissProgress]);

  useLayoutEffect(() => {
    if (progress.open) {
      progressBackRef.current?.focus({ preventScroll: true });
      return;
    }
    if (!showOverview) return;
    if (scrollRef.current) scrollRef.current.scrollTop = scrollTop.current;
    const edge = pendingFocus.current;
    pendingFocus.current = null;
    if (edge === "progress") {
      progressEntryRef.current?.focus({ preventScroll: true });
    } else if (edge) {
      const items = surfaceRef.current?.querySelectorAll<HTMLButtonElement>(MENU_ITEM);
      const empty = surfaceRef.current?.querySelector<HTMLElement>('[role="menuitem"][aria-disabled="true"]');
      const directory = surfaceRef.current?.querySelector<HTMLElement>(".session-artifacts-menu__directory");
      const target = edge === "last" ? items?.[items.length - 1] : directory ?? empty ?? items?.[0];
      target?.focus({ preventScroll: edge === "first" });
    }
  }, [portalContainer, progress.open, showOverview]);

  useEffect(() => {
    if (!open || docked) return;
    const outside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && (event.type !== "focusin" || target !== document.body)
        && !triggerRef.current?.contains(target) && !surfaceRef.current?.contains(target)) dismiss();
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      dismiss(true);
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open, docked, dismiss]);

  const onSurfaceKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (docked || event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
      return;
    }
    if (progress.open || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Tab") {
      dismiss(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(MENU_ITEM));
    if (items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Home") items[0].focus();
    else if (event.key === "End") items[items.length - 1].focus();
    else if (event.key === "ArrowDown") items[(current + 1) % items.length].focus();
    else items[current <= 0 ? items.length - 1 : current - 1].focus();
  };

  const deliverableIds = new Set(deliverables.map(artifact => artifact.id));
  const workFiles = allArtifacts.filter(artifact => artifact.status === "completed" && !artifact.pendingVerification
    && !artifact.removed && !deliverableIds.has(artifact.id));
  const hasFiles = deliverables.length > 0 || workFiles.length > 0;
  const empty = !hasFiles && !onOpenTaskProgress;
  const planPreview = !hasFiles && planText?.trim();
  const currentStep = !hasFiles && (planEntries.find(entry => entry.status === "in_progress")
    ?? planEntries.find(entry => entry.status === "pending") ?? planEntries[planEntries.length - 1]);
  const currentStatus = currentStep ? planStatus[currentStep.status] : undefined;
  const duplicates = duplicateFileNames([...deliverables, ...workFiles].map(artifact => fileParts(artifact).name));
  const activeKey = activeFile && artifactFileKey(activeFile, cwd);
  const itemRole = docked ? undefined : "menuitem";

  const toggle = <InlineButton type="button" ref={triggerRef}
    className={`${workspaceTrigger ? "tool-side-panel__icon-btn" : "main-topbar__btn"} session-header__artifact-toggle`}
    aria-label={LABEL} data-tip={LABEL} aria-controls={surfaceId} aria-expanded={open}
    aria-haspopup={docked ? undefined : progress.open ? "dialog" : "menu"}
    onClick={() => open ? close() : openOverview()}
    onKeyDown={event => {
      if (docked) return;
      if (event.key === "Escape" && open) {
        event.preventDefault();
        event.stopPropagation();
        dismiss(true);
      } else if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        openOverview(event.key === "ArrowUp" ? "last" : "first");
      }
    }}>
    <ListChecks size={18} aria-hidden="true" />
  </InlineButton>;

  return <>
    {workspaceTrigger ? createPortal(toggle, workspaceTrigger) : toggle}
    {createPortal(<div ref={surfaceRef} id={surfaceId} aria-label={LABEL} data-docked={docked || undefined}
      className={`session-artifacts-menu${progress.open ? " session-artifacts-menu--progress" : ""}`}
      role={docked ? "region" : progress.open ? "dialog" : "menu"}
      data-hide-browser-preview={open && workspaceTrigger ? "" : undefined}
      hidden={!open} onKeyDown={onSurfaceKeyDown} onClick={event => event.stopPropagation()}>
      {showOverview && <div className="session-artifacts-menu__overview">
        <div className="session-artifacts-menu__header">
          <strong>{LABEL}</strong>
          {onOpenWorkspaceDirectory && <InlineButton type="button" role={itemRole} className="topbar-actions__item session-artifacts-menu__directory"
            onClick={() => { if (!docked) dismiss(true); onOpenWorkspaceDirectory(); }}>
            打开工作目录 <FolderOpen size={15} aria-hidden="true" />
          </InlineButton>}
          <InlineButton type="button" role={itemRole} className="main-topbar__btn session-artifacts-menu__close"
            aria-label="收起成果与进度" onClick={close}><X size={16} aria-hidden="true" /></InlineButton>
        </div>
        {onOpenTaskProgress && <InlineButton type="button" role={itemRole} ref={progressEntryRef}
          className="topbar-actions__item session-artifacts-menu__progress-entry"
          aria-label="任务进度" aria-description={taskProgressHint} aria-controls={progressId}
          onClick={onOpenTaskProgress}>
          <ListChecks size={17} aria-hidden="true" />
          <span>任务进度</span>
          {taskProgressHint && <span className="session-artifacts-menu__progress-hint" aria-hidden="true">{taskProgressHint}</span>}
          <ChevronRight size={14} aria-hidden="true" />
        </InlineButton>}
        <div className="session-artifacts-menu__body" ref={scrollRef}
          onScroll={event => { if (showOverview) scrollTop.current = event.currentTarget.scrollTop; }}>
          {empty && <div role={itemRole} aria-disabled={docked ? undefined : true} tabIndex={docked ? undefined : -1}
            className="session-artifacts-menu__empty">暂无成果和任务进度</div>}
          {onOpenTaskProgress && (currentStep && currentStatus ? <ol role="list" aria-label="当前计划步骤" className="session-artifacts-menu__plan">
            <li data-status={currentStep.status}>
              <currentStatus.Icon size={14} aria-hidden="true" />
              <span><span className="sr-only">{currentStatus.label}：</span>{currentStep.content}</span>
            </li>
          </ol> : planPreview && <p className="session-artifacts-menu__plan-text">{planPreview}</p>)}
          {hasFiles && <div className="session-artifacts-menu__files">
            {([{ label: "最终成果", files: deliverables }, { label: "工作文件", files: workFiles }]).map(({ label, files }) =>
              files.length > 0 && <div key={label} role="group" aria-label={label} className="session-artifacts-menu__group">
                <div className="session-artifacts-menu__heading" aria-hidden="true">{label}</div>
                {files.map(artifact => {
                  const { name, folder } = fileParts(artifact);
                  const duplicate = duplicates.has(name);
                  const type = inferFileTypeFromExt(name);
                  const issue = artifact.previewIssue === "unauthorized" ? "需授权" : artifact.previewIssue === "unknown" ? "待检查" : undefined;
                  return <InlineButton type="button" key={artifact.id} role={itemRole} className="topbar-actions__item session-artifacts-menu__file"
                    aria-current={activeKey === artifactFileKey(artifact.path, cwd) ? true : undefined}
                    data-tip={duplicate ? artifact.path : undefined} aria-label={duplicate ? artifact.path : undefined} aria-description={issue}
                    onClick={() => { if (!docked) dismiss(true); onOpenArtifact(artifact); }}>
                    <span className="session-artifacts-menu__icon" data-type={type} aria-hidden="true">
                      {type === "presentation" ? <Presentation size={16} /> : type === "spreadsheet" ? <FileSpreadsheet size={16} />
                        : <FileTypeIcon name={name} kind="file" size={16} />}
                    </span>
                    <span className="session-artifacts-menu__name" data-tip-overflow={duplicate ? undefined : name}>
                      {name}{duplicate && folder && <small> · {folder}</small>}
                    </span>
                    {issue && <small aria-hidden="true">{issue}</small>}
                  </InlineButton>;
                })}
              </div>)}
          </div>}
        </div>
      </div>}
      <section id={progressId} className="session-task-progress" aria-label="任务进度" hidden={!progress.open}>
        <div className="session-task-progress__header">
          <InlineButton type="button" ref={progressBackRef} className="main-topbar__btn" aria-label="返回成果与进度"
            onClick={() => {
              openOverview("progress");
              dismissProgress();
            }}>
            <ArrowLeft size={16} aria-hidden="true" />
          </InlineButton>
          <strong>任务进度</strong>
          <InlineButton type="button" className="main-topbar__btn" aria-label="收起任务进度" onClick={close}>
            <X size={16} aria-hidden="true" />
          </InlineButton>
        </div>
        {progress.tabs}
        {progress.body}
      </section>
    </div>, portalContainer)}
  </>;
}
