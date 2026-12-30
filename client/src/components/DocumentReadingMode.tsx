import { useId } from "react";
import type { DocumentMode } from "@/lib/project-conversation";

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
