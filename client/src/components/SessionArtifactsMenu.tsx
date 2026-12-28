import { InlineButton } from "@/components/Button";
import { ArrowLeft, Check, ChevronRight, Circle, CircleDot, FileSpreadsheet, FolderOpen, ListChecks, Presentation, X } from "lucide-react";
import type { ReactNode } from "react";
import type { SessionArtifact } from "@/lib/session-artifacts";
import type { PlanEntry } from "@/lib/types";
import { FileTypeIcon } from "@/lib/file-type-icon";
import { duplicateFileNames, inferFileTypeFromExt } from "@/lib/file-utils";
import { SessionProgressMenu } from "./ActionMenu";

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
  sessionId, deliverables, allArtifacts, onOpenArtifact, onOpenWorkspaceDirectory, onOpenTaskProgress, taskProgressHint,
  planEntries = [], planText, portalContainer, progress,
}: {
  sessionId: string;
  deliverables: readonly SessionArtifact[];
  allArtifacts: readonly SessionArtifact[];
  onOpenArtifact?: (artifact: SessionArtifact) => void;
  onOpenWorkspaceDirectory?: () => void;
  onOpenTaskProgress?: () => void;
  taskProgressHint?: string;
  planEntries?: readonly PlanEntry[];
  planText?: string;
  portalContainer?: HTMLElement | null;
  progress?: { open: boolean; onDismiss: () => void; tabs: ReactNode; body: ReactNode };
}) {
  const deliverableIds = new Set(deliverables.map(artifact => artifact.id));
  const workFiles = allArtifacts.filter(artifact => artifact.status === "completed" && !artifact.pendingVerification
    && !artifact.removed && !deliverableIds.has(artifact.id));
  const hasFiles = Boolean(onOpenArtifact && (deliverables.length || workFiles.length));
  const empty = !hasFiles && !onOpenTaskProgress;
  const planPreview = planText?.trim();
  const duplicates = duplicateFileNames([...deliverables, ...workFiles].map(artifact => fileParts(artifact).name));

  return <SessionProgressMenu label="成果与进度" menuLabel="成果与进度" resetKey={sessionId} portalContainer={portalContainer}
    contentKey={empty ? "empty" : "overview"}
    triggerClassName="main-topbar__btn session-header__artifact-toggle" menuClassName="topbar-actions__menu session-artifacts-menu"
    dialog={progress && {
      open: progress.open,
      label: "成果与进度",
      className: "session-artifacts-menu--progress",
      onDismiss: progress.onDismiss,
      render: ({ back, close }) => <section id="session-task-progress" className="session-task-progress"
        aria-label="任务进度" hidden={!progress.open}>
        <div className="session-task-progress__header">
          <InlineButton type="button" className="main-topbar__btn" aria-label="返回成果与进度" onClick={back}>
            <ArrowLeft size={16} aria-hidden="true" />
          </InlineButton>
          <strong>任务进度</strong>
          <InlineButton type="button" className="main-topbar__btn" aria-label="收起任务进度" onClick={() => close(true)}>
            <X size={16} aria-hidden="true" />
          </InlineButton>
        </div>
        {progress.tabs}
        {progress.body}
      </section>,
    }}
    trigger={<ListChecks size={18} aria-hidden="true" />}>
    {({ close }) => <>
      <div className="session-artifacts-menu__header">
        <strong>成果与进度</strong>
        {onOpenWorkspaceDirectory && <InlineButton type="button" role="menuitem" className="topbar-actions__item session-artifacts-menu__directory"
          onClick={() => { close(true); onOpenWorkspaceDirectory(); }}>
          打开工作目录 <FolderOpen size={15} aria-hidden="true" />
        </InlineButton>}
      </div>
      {empty && <div role="menuitem" aria-disabled="true" tabIndex={-1} className="session-artifacts-menu__empty">
        暂无成果和任务进度
      </div>}
      {onOpenTaskProgress && <div className="session-artifacts-menu__progress">
        {(planEntries.length > 0 || planPreview) && <div className="session-artifacts-menu__heading">计划</div>}
        {planEntries.length > 0 ? (
          <ol role="list" aria-label="计划步骤" className="session-artifacts-menu__plan">
            {planEntries.map((entry, index) => {
              const { label, Icon } = planStatus[entry.status];
              return <li key={index} data-status={entry.status}>
                <Icon size={14} aria-hidden="true" />
                <span><span className="sr-only">{label}：</span>{entry.content}</span>
              </li>;
            })}
          </ol>
        ) : planPreview && <p className="session-artifacts-menu__plan-text">{planPreview}</p>}
        <InlineButton type="button" role="menuitem" className="topbar-actions__item session-artifacts-menu__progress-entry"
          aria-label="任务进度" aria-description={taskProgressHint} aria-controls="session-task-progress"
          onClick={onOpenTaskProgress}>
          <ListChecks size={17} aria-hidden="true" />
          <span>任务进度</span>
          {taskProgressHint && <span className="session-artifacts-menu__progress-hint" aria-hidden="true">{taskProgressHint}</span>}
          <ChevronRight size={14} aria-hidden="true" />
        </InlineButton>
      </div>}
      {hasFiles && onOpenArtifact && <div className="session-artifacts-menu__files">
        {([{ label: "最终成果", files: deliverables }, { label: "工作文件", files: workFiles }]).map(({ label, files }) =>
          files.length > 0 && <div key={label} role="group" aria-label={label} className="session-artifacts-menu__group">
            <div className="session-artifacts-menu__heading" aria-hidden="true">{label}</div>
            {files.map(artifact => {
              const { name, folder } = fileParts(artifact);
              const duplicate = duplicates.has(name);
              const type = inferFileTypeFromExt(name);
              const issue = artifact.previewIssue === "unauthorized" ? "需授权" : artifact.previewIssue === "unknown" ? "待检查" : undefined;
              return <InlineButton type="button" key={artifact.id} role="menuitem" className="topbar-actions__item session-artifacts-menu__file"
                data-tip={duplicate ? artifact.path : undefined} aria-label={duplicate ? artifact.path : undefined} aria-description={issue}
                onClick={() => { close(true); onOpenArtifact(artifact); }}>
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
    </>}
  </SessionProgressMenu>;
}
