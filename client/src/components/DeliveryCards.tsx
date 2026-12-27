import { invoke } from "@tauri-apps/api/core";
import { Copy, FolderOpen, MessagesSquare, PanelRightOpen, Save } from "lucide-react";
import { FileOpenMenu } from "./FileOpenMenu";
import { FilePreviewMenu } from "./FilePreviewMenu";
import { FileTypeIcon } from "@/lib/file-type-icon";
import { formatFileSize } from "@/lib/file-utils";
import { openLocalPath } from "@/lib/markdown-host";
import { artifactFileKey, artifactFilePath } from "@/lib/artifact-file-key";
import { extOf } from "@/lib/drop-utils";
import { copyShareText } from "@/lib/share";
import type { ChatMessage } from "@/stores/session-store";
import type { SessionArtifact } from "@/lib/session-artifacts";

export function groupDeliveries(files: readonly SessionArtifact[], messages: readonly ChatMessage[], cwd?: string) {
  const replies = new Map<string, ChatMessage>();
  for (const message of messages) {
    if (message.role === "assistant" && message.promptId && message.complete) replies.set(message.promptId, message);
  }
  const groups = new Map<string, SessionArtifact[]>();
  for (const file of files) {
    if (!file.promptId || (!file.pendingVerification && (!file.verifiedOutput || file.removed))) continue;
    const reply = replies.get(file.promptId);
    if (!reply) continue;
    const linked = reply.parts.some(part => part.kind === "text" &&
      Array.from(part.text.matchAll(/\]\(<?([^)>\n]+)>?\)/g)).some(match => {
        try {
          const target = decodeURIComponent(match[1].replace(/^file:\/\//, ""));
          return artifactFileKey(target, cwd) === artifactFileKey(file.path, cwd);
        } catch { return false; }
      }));
    if (!linked || file.pendingVerification) {
      const group = groups.get(reply.id) ?? [];
      group.push(file);
      groups.set(reply.id, group);
    }
  }
  return groups;
}

export type SaveProjectArtifact = (file: SessionArtifact, shareInGroup?: boolean) => void;

export function DeliveryCards({ files, cwd, sessionId, onOpen, onToast, onSaveProject, shareInProjectGroup }: {
  files: SessionArtifact[]; cwd?: string; sessionId?: string; onOpen: (file: SessionArtifact) => void; onToast?: (message: string) => void;
  onSaveProject?: SaveProjectArtifact; shareInProjectGroup?: boolean;
}) {
  const hasProblems = files.some(f => f.pendingVerification);
  return <div className="delivery-files" role="group" aria-label={hasProblems ? "本轮文件和异常项" : "本次交付的文件"}>
    {files.map(file => {
      const path = file.path;
      const name = path.split(/[\\/]/).pop() || path;
      if (file.pendingVerification) {
        return <div className="delivery-file delivery-file--review" key={"review:" + file.id}>
          <FileTypeIcon name={name} kind="file" size={21} />
          <div className="delivery-file__review-text">
            <strong title={path}>{name}</strong>
            <span>{file.removed ? (file.size ? "文件生成后被修改，请重新打开确认" : "文件已被删除") : "文件当前不可用"}</span>
          </div>
          {file.size ? <button type="button" aria-label={"查看 " + name + " 所在位置"} title={path}
            onClick={() => void openLocalPath(path, { cwd, onToast, revealOnly: true })}>
            <FolderOpen size={15} aria-hidden="true" />查看位置
          </button> : null}
        </div>;
      }
      const openPreview = () => onOpen(file);
      return <div className="delivery-file" key={file.id}>
        <button type="button" className="delivery-file__identity" title={path} aria-label={"预览 " + name} onClick={openPreview}>
          <span className="delivery-file__icon" data-extension={extOf(name).toLowerCase()}>
            <FileTypeIcon name={name} kind="file" size={20} />
          </span>
          <span className="delivery-file__details">
            <span className="delivery-file__name">{name}</span>
            {file.size != null && <small>{formatFileSize(file.size)}</small>}
          </span>
        </button>
        <div className="delivery-file__actions">
          <div className="delivery-file__open-control">
            <button type="button" className="delivery-file__open" aria-label={"打开 " + name} onClick={openPreview}>
              <PanelRightOpen size={16} aria-hidden="true" /><span>打开</span>
            </button>
            <FileOpenMenu file={file} name={name} cwd={cwd} sessionId={sessionId} onPreview={openPreview} onToast={onToast} />
          </div>
          <FilePreviewMenu fileKey={file.id} variant="delivery" actions={[
            { label: "打开文件夹", icon: FolderOpen, onSelect: () => void openLocalPath(path, { cwd, onToast, revealOnly: true }) },
            { label: "另存为", icon: Save, onSelect: () => void invoke<string | null>("save_artifact_copy", { path, cwd: cwd ?? null })
              .then(saved => { if (saved) onToast?.("已另存为 " + saved); })
              .catch(error => onToast?.("另存失败：" + String(error))) },
            { label: "复制路径", icon: Copy, onSelect: () => void copyShareText(artifactFilePath(path, cwd))
              .then(ok => onToast?.(ok ? "已复制文件路径" : "复制失败，请检查剪贴板权限")) },
            ...(onSaveProject ? [{ label: "保存到项目", icon: Save, onSelect: () => onSaveProject(file) }] : []),
            ...(onSaveProject && shareInProjectGroup ? [{ label: "分享到项目群", icon: MessagesSquare, onSelect: () => onSaveProject(file, true) }] : []),
          ]} />
        </div>
      </div>;
    })}
  </div>;
}
