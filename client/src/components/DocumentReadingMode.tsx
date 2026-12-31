import { useId, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import type { DocumentMode } from "@/lib/project-conversation";
import { InlineButton } from "./Button";

export function AttachmentAnalysis({ count, summary, children }: {
  count: number; summary: string; children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return <div className="attachment-analysis">
    <InlineButton type="button" className="attachment-analysis__toggle" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>
      <span>附件分析{count ? " · " + count + " 项" : ""}</span>
      <span>{summary}</span><ChevronDown size={14} aria-hidden="true" />
    </InlineButton>
    {expanded && <div className="project-chat-echo">{children}</div>}
  </div>;
}

export function DocumentReadingMode({ mode, disabled, onChange }: {
  mode: DocumentMode; disabled: boolean; onChange: (mode: DocumentMode) => void;
}) {
  const name = useId();
  return <div role="radiogroup" aria-label="阅读方式" className="project-document-mode">
    {([["auto","自动"], ["text","仅文字"], ["layout","核对版式"]] as const).map(([value,label]) =>
      <label key={value}><input type="radio" name={name} checked={mode === value} disabled={disabled}
        onChange={() => onChange(value)} />{label}</label>)}
  </div>;
}
