import { useRef, useState } from "react";
import { FolderSearch } from "lucide-react";
import { filesystemPickDirectory } from "@/lib/agent-client";
import { displayPath } from "@/lib/display-path";
import { linkWorkFolder } from "@/lib/work-backup";
import type { ProjectMeta } from "@/stores/projects-store";
import { useAppDialog } from "./AppDialog";
import { Button } from "./Button";
import "@/styles/work-folders.css";

type FolderProject = Pick<ProjectMeta, "id" | "name">;

export function WorkFolderAction({ project, onLinked }: {
  project: FolderProject;
  onLinked?: (folder: string) => void;
}) {
  const { requestConfirmation, dialog } = useAppDialog(project.id);
  const trigger = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false);
  const [message, setMessage] = useState("");

  async function pick() {
    if (picking) return;
    setPicking(true);
    setMessage("");
    try {
      const folder = await filesystemPickDirectory();
      if (!folder || !trigger.current) return;
      requestConfirmation({
        title: "关联工作文件夹",
        returnFocus: trigger.current,
        description: <>
          <p>「{project.name}」的新任务将使用这台电脑上的文件夹。</p>
          <div className="work-folder-path" dir="auto">{displayPath(folder)}</div>
          <p>已有任务仍使用各自的工作目录，不会移动或覆盖文件。</p>
        </>,
        confirmLabel: "使用此文件夹",
        action: async () => {
          await linkWorkFolder(project.id, folder);
          onLinked?.(folder);
        },
      });
    } catch (error) {
      setMessage(String(error).replace(/^Error:\s*/, "") || "无法选择文件夹，请重试。");
    } finally {
      setPicking(false);
    }
  }

  return <>
    <Button ref={trigger} size="compact" loading={picking} aria-haspopup="dialog"
      aria-label={onLinked ? `为「${project.name}」关联文件夹` : undefined}
      onClick={() => void pick()}>关联文件夹</Button>
    {message && <div className="work-folder-error" role="alert">{message}</div>}
    {dialog}
  </>;
}

export function WorkFolderNotice({ project }: { project: FolderProject }) {
  return <div className="work-folder-notice">
    <FolderSearch size={17} aria-hidden="true" />
    <span role="status">历史对话已恢复。可为项目的新任务关联本机文件夹。</span>
    <WorkFolderAction key={project.id} project={project} />
  </div>;
}
