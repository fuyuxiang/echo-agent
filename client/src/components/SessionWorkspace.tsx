import { FolderOpen } from "lucide-react";
import { displayPath } from "@/lib/display-path";
import type { useSessionWorkspace } from "@/lib/use-session-workspace";

type Workspace = ReturnType<typeof useSessionWorkspace>;

export function SessionWorkspaceDirectory({ workspace, managedTaskWorkspace = false, onOpen, showActions = false, onContinueInWorkspace }: {
  workspace: Workspace;
  managedTaskWorkspace?: boolean;
  onOpen: () => void;
  /** Only when the directory panel covers the chat, where the composer notice is hidden. */
  showActions?: boolean;
  onContinueInWorkspace?: () => void;
}) {
  const status = workspace.value?.status;
  const canContinue = status === "missing" && workspace.value?.continuable === true && Boolean(onContinueInWorkspace);
  return <section className="session-workspace-directory" aria-label="本任务工作目录">
    <div className="session-workspace-directory__heading">
      <span className="session-workspace-directory__path" title={workspace.cwd}>
        {managedTaskWorkspace ? "任务文件夹" : displayPath(workspace.cwd ?? "工作目录")}
      </span>
      <button type="button" aria-label="打开文件夹" title="打开文件夹" disabled={!workspace.cwd || !workspace.available || workspace.busy} onClick={onOpen}>
        <FolderOpen size={15} aria-hidden="true" />
      </button>
    </div>
    {showActions && !workspace.checking && !workspace.available && !workspace.needsModelSetup && !workspace.value?.recoverable && <div className="session-workspace-directory__actions">
      <button type="button" aria-disabled={workspace.busy || undefined} onClick={() => { if (!workspace.busy) void workspace.retry(); }}>{workspace.busy ? "正在检查…" : "恢复连接"}</button>
      {status === "unavailable" && (
        <button type="button" aria-disabled={workspace.busy || undefined} onClick={() => { if (!workspace.busy) void workspace.authorize(); }}>重新授权</button>
      )}
      {canContinue && (
        <button type="button" aria-disabled={workspace.busy || undefined} onClick={() => { if (!workspace.busy) onContinueInWorkspace?.(); }}>在新目录继续</button>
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
export function SessionWorkspaceNotice({ workspace, managedTaskWorkspace = false, onContinueInWorkspace }: {
  workspace: Workspace;
  managedTaskWorkspace?: boolean;
  onContinueInWorkspace?: () => void;
}) {
  const notice = workspace.notice;
  const status = workspace.value?.status;
  const canContinue = status === "missing" && workspace.value?.continuable === true && Boolean(onContinueInWorkspace);
  const canAuthorize = status === "unavailable";
  const continueBlocked = status === "missing" && workspace.value?.continuable === false;
  // Emphasize the action that can resolve the current state; rechecking stays secondary when another path exists.
  const restorePrimary = !canContinue && !canAuthorize;
  return <>
    {/* Persistent live region: an inserted role=status is not announced reliably. */}
    <div className="sr-only" aria-live="polite" aria-atomic="true">{notice ? `工作目录状态：${notice}` : ""}</div>
    {notice && <section className="chatview__workspace-notice" aria-label="工作目录状态">
      <div className="chatview__workspace-notice__text">
        <span>{notice}</span>
        {workspace.cwd && <small className="chatview__workspace-notice__path" title={workspace.cwd}>{managedTaskWorkspace ? "任务文件夹" : displayPath(workspace.cwd)}</small>}
        {canContinue && <small>在新目录继续会创建新的接续对话，只保留对话记录，不会迁移原目录中的文件或成果。</small>}
        {continueBlocked && <small>此对话只能在原工作目录继续，无法切换到新目录。原目录恢复后再点「恢复连接」。</small>}
      </div>
      <div className="chatview__workspace-notice__actions">
        <button type="button" className={`btn ${restorePrimary ? "btn--primary" : "btn--ghost"}`} aria-disabled={workspace.busy || undefined} onClick={() => { if (!workspace.busy) void workspace.retry(); }}>{workspace.busy ? "正在检查…" : "恢复连接"}</button>
        {canAuthorize && (
          <button type="button" className="btn btn--primary" aria-disabled={workspace.busy || undefined} onClick={() => { if (!workspace.busy) void workspace.authorize(); }}>重新授权</button>
        )}
        {canContinue && <button type="button" className="btn btn--primary" aria-disabled={workspace.busy || undefined} onClick={() => { if (!workspace.busy) onContinueInWorkspace?.(); }}>在新目录继续</button>}
      </div>
    </section>}
  </>;
}
