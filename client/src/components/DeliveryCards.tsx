import { invoke } from "@tauri-apps/api/core";
import { ExternalLink, FolderOpen, Save } from "lucide-react";
import { FilePreviewMenu } from "./FilePreviewMenu";
import { FileTypeIcon } from "@/lib/file-type-icon";
import { formatFileSize } from "@/lib/file-utils";
import { openLocalPath } from "@/lib/markdown-host";
import { artifactFileKey } from "@/lib/artifact-file-key";
import type { ChatMessage } from "@/stores/session-store";
import type { SessionArtifact } from "@/lib/session-artifacts";

export function groupDeliveries(files: readonly SessionArtifact[], messages: readonly ChatMessage[], cwd?: string) {
  const replies = new Map<string, ChatMessage>();
  for (const message of messages) {
    if (message.role === "assistant" && message.promptId && message.complete) replies.set(message.promptId, message);
  }
  const groups = new Map<string, SessionArtifact[]>();
  for (const file of files) {
    if (!file.promptId || !file.verifiedOutput || file.removed) continue;
    const reply = replies.get(file.promptId);
    if (!reply) continue;
    const linked = reply.parts.some(part => part.kind === "text" &&
      Array.from(part.text.matchAll(/\]\(<?([^)>\n]+)>?\)/g)).some(match => {
        try {
          const target = decodeURIComponent(match[1].replace(/^file:\/\//, ""));
          return artifactFileKey(target, cwd) === artifactFileKey(file.path, cwd);
        } catch { return false; }
      }));
    if (!linked) {
      const group = groups.get(reply.id) ?? [];
      group.push(file);
      groups.set(reply.id, group);
    }
  }
  return groups;
}

export function DeliveryCards({ files, cwd, onOpen, onToast }: {
  files: SessionArtifact[]; cwd?: string; onOpen: (file: SessionArtifact) => void; onToast?: (message: string) => void;
}) {
  return <div className="delivery-files" role="group" aria-label="本次交付的文件">
    {files.map(file => {
      const path = file.path;
      const name = path.split(/[\\/]/).pop() || path;
      return <div className="delivery-file" key={file.id}>
        <button type="button" className="delivery-file__open" title={path} aria-label={"预览 " + name} onClick={() => onOpen(file)}>
          <FileTypeIcon name={name} kind="file" size={21} />
          <span>{name}</span>
          {file.size != null && <small>{formatFileSize(file.size)}</small>}
        </button>
        <FilePreviewMenu fileKey={file.id} actions={[
          { label: "用系统应用打开", icon: ExternalLink, onSelect: () => void openLocalPath(path, { cwd, onToast, revealFile: false }) },
          { label: "另存为", icon: Save, onSelect: () => void invoke<string | null>("save_artifact_copy", { path, cwd: cwd ?? null })
            .then(saved => { if (saved) onToast?.("已另存为 " + saved); })
            .catch(error => onToast?.("另存失败：" + String(error))) },
          { label: "显示所在位置", icon: FolderOpen, onSelect: () => void openLocalPath(path, { cwd, onToast, revealOnly: true }) },
        ]} />
      </div>;
    })}
  </div>;
}
