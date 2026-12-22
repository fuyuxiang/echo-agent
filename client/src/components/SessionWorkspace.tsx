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
      <button type="button" aria-label="打开文件夹" title="打开文件夹"
        disabled={!workspace.cwd || (!workspace.available && !workspace.notifyMissing) || workspace.busy}
        onClick={workspace.notifyMissing ?? onOpen}>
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
