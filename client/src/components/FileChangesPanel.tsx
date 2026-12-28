/**
 * 文件变更聚合面板 —— 对齐 EchoAgent `echo-chat-ui/file-changes-panel`。
 *
 * 从会话消息的 tool_call diff 聚合出「每个文件的净变更」,展示文件类型图标、
 * 路径、增删行(+绿/-红)、编辑次数。
 */
import { InlineButton } from "@/components/Button";
import { useMemo, useState } from "react";
import { aggregateFileChanges, fileIcon, changeStatus } from "@/lib/file-changes";
import { duplicateFileNames } from "@/lib/file-utils";
import type { ChatMessage } from "@/stores/session-store";

interface FileChangesPanelProps {
  messages: ChatMessage[];
  onUseContext?: (text: string) => void;
  onOpenFile?: (path: string) => void;
}

export function FileChangesPanel({ messages, onUseContext, onOpenFile }: FileChangesPanelProps) {
  const summary = useMemo(() => aggregateFileChanges(messages), [messages]);
  const duplicates = useMemo(() => duplicateFileNames(summary.files.map(file => file.name)), [summary]);
  const [selectedPath, setSelectedPath] = useState<string>();
  const latest = useMemo(() => {
    if (!selectedPath) return undefined;
    for (let index = messages.length - 1; index >= 0; index--) {
      for (const part of [...messages[index].parts].reverse()) {
        if (part.kind !== "tool_call") continue;
        for (const item of [...(part.toolCall.content ?? [])].reverse()) {
          if (item.type === "diff" && item.diff.path === selectedPath) return { diff: item.diff, title: part.toolCall.title };
        }
      }
    }
  }, [messages, selectedPath]);
  const rendered = latest ? (latest.diff.hunks?.length ? latest.diff.hunks.map(hunk =>
    `@@ -${hunk.old.start} +${hunk.new.start} @@\n${hunk.old.lines.map(line => `- ${line}`).join("\n")}\n${hunk.new.lines.map(line => `+ ${line}`).join("\n")}`
  ).join("\n") : `修改前\n${latest.diff.old}\n\n修改后\n${latest.diff.new}`).slice(0, 24000) : "";

  return (
    <div className="file-changes" role="region" aria-label="文件变更">
      <div className="file-changes__head">
        <span className="file-changes__title">文件变更</span>
        {summary.totalFiles > 0 && (
          <span className="file-changes__summary">
            {summary.totalFiles} 个文件 ·{" "}
            {summary.files.some(file => file.approximate) && "约 "}
            <span className="file-changes__added">+{summary.totalAdded}</span>{" "}
            <span className="file-changes__removed">-{summary.totalRemoved}</span>
          </span>
        )}
      </div>
      {summary.totalFiles === 0 ? (
        <div className="runtime-panel-empty">还没有文件变更——需要动手时，结果会列在这里。</div>
      ) : (
        <ul className="file-changes__list">
          {summary.files.map((f) => (
            <li
              key={f.path}
              className={"file-changes__row file-changes__row--" + changeStatus(f)}
            >
              <span className="file-changes__icon">{fileIcon(f.ext)}</span>
              <InlineButton className="file-changes__name file-changes__select" type="button" aria-expanded={selectedPath === f.path}
                data-tip={duplicates.has(f.name) ? f.path : undefined} data-tip-overflow={f.name}
                onClick={() => setSelectedPath(selectedPath === f.path ? undefined : f.path)}>{f.name}</InlineButton>
              {f.edits > 1 && (
                <span className="file-changes__edits" title={`${f.edits} 次编辑`}>
                  ×{f.edits}
                </span>
              )}
              <span className="file-changes__stats">
                {f.approximate && "约 "}
                <span className="file-changes__added">+{f.added}</span>
                <span className="file-changes__removed">-{f.removed}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {latest && selectedPath && <div className="workspace-git__diff">
        <div className="workspace-surface__bar"><strong title={selectedPath}>{latest.title}</strong>
          {onOpenFile && <InlineButton type="button" className="task-details__back-list" onClick={() => onOpenFile(selectedPath)}>打开文件</InlineButton>}
          {onUseContext && <InlineButton type="button" className="task-details__back-list" onClick={() => onUseContext(`请参考本任务对 ${JSON.stringify(selectedPath)} 的变更。\n\n${rendered.slice(0, 3500)}`)}>引用到会话</InlineButton>}
        </div>
        <pre tabIndex={0}>{rendered}</pre>
      </div>}
    </div>
  );
}
