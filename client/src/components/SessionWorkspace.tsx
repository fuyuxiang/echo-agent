import { FolderOpen } from "lucide-react";
import { displayPath } from "@/lib/display-path";
import type { useSessionWorkspace } from "@/lib/use-session-workspace";

type Workspace = ReturnType<typeof useSessionWorkspace>;

export function SessionWorkspaceDirectory({ workspace, managedTaskWorkspace = false, onOpen, onContinueInWorkspace }: {
  workspace: Workspace;
  managedTaskWorkspace?: boolean;
  onOpen: () => void;
  onContinueInWorkspace?: () => void;
}) {
  return <section className="session-workspace-directory" aria-label="本任务工作目录">
    <div className="session-workspace-directory__heading">
      <span className="session-workspace-directory__path" title={workspace.cwd}>
        {managedTaskWorkspace ? "任务文件夹" : displayPath(workspace.cwd ?? "工作目录")}
      </span>
      <button type="button" aria-label="打开文件夹" title="打开文件夹" disabled={!workspace.cwd || !workspace.available || workspace.busy} onClick={onOpen}>
        <FolderOpen size={15} aria-hidden="true" />
      </button>
    </div>
    {!workspace.checking && !workspace.available && !workspace.needsModelSetup && !workspace.value?.recoverable && <div className="session-workspace-directory__actions">
      <button type="button" disabled={workspace.busy} onClick={() => void workspace.retry()}>{workspace.busy ? "正在检查…" : "恢复连接"}</button>
      <button type="button" disabled={workspace.busy} onClick={() => void workspace.authorize()}>重新授权</button>
      {workspace.value?.status === "missing" && onContinueInWorkspace && (
        <button type="button" disabled={workspace.busy} onClick={onContinueInWorkspace}>在新目录继续</button>
      )}
    </div>}
  </section>;
}

/**
 * Persistent workspace state next to the composer: sending is blocked here, so
 * the reason and its recovery actions must stay visible instead of timing out
 * as a toast. An existing task's folder is immutable; the only way to move on
 * is creating a continuation session in another folder, which carries the
 * conversation, not the old folder's files.
 */
export function SessionWorkspaceNotice({ workspace, onContinueInWorkspace }: {
  workspace: Workspace;
  onContinueInWorkspace?: () => void;
}) {
  if (!workspace.notice) return null;
  const canContinue = workspace.value?.status === "missing" && Boolean(onContinueInWorkspace);
  return <section className="chatview__workspace-notice" aria-label="工作目录状态">
    <div className="chatview__workspace-notice__text">
      <span role="status">{workspace.notice}</span>
      {workspace.cwd && <small className="chatview__workspace-notice__path" title={workspace.cwd}>{displayPath(workspace.cwd)}</small>}
      {canContinue && <small>在新目录继续会创建新的接续对话，只保留对话记录，不会迁移原目录中的文件或成果。</small>}
    </div>
    <div className="chatview__workspace-notice__actions">
      <button type="button" className="btn btn--ghost" disabled={workspace.busy} onClick={() => void workspace.retry()}>{workspace.busy ? "正在检查…" : "恢复连接"}</button>
      <button type="button" className="btn btn--ghost" disabled={workspace.busy} onClick={() => void workspace.authorize()}>重新授权</button>
      {canContinue && <button type="button" className="btn btn--ghost" disabled={workspace.busy} onClick={onContinueInWorkspace}>在新目录继续</button>}
    </div>
  </section>;
}
