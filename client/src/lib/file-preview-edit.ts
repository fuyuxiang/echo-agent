import { invoke } from "@tauri-apps/api/core";
import type { DocumentExportReceipt } from "./document-export";

type SourceRange = { from: number; to: number; text: string };
export type FilePreviewSelection =
  | ({ kind: "markdown" | "text" | "code" } & SourceRange)
  | { kind: "sheet"; sheet: string; address: string; text: string }
  | ({ kind: "slide"; part: string; paragraph: number } & SourceRange);

export interface FilePreviewEdit {
  active: boolean;
  disabled: boolean;
  submit: (selection: FilePreviewSelection, instruction: string) => Promise<void>;
}

export async function rewritePreviewFile(sessionId: string, path: string, content: string, selection: FilePreviewSelection, instruction: string, modelId?: string) {
  const bytes = selection.kind === "sheet" || selection.kind === "slide"
    ? Uint8Array.from(atob(content.slice(content.indexOf(",") + 1)), char => char.charCodeAt(0))
    : new TextEncoder().encode(content);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const expectedSha256 = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  return invoke<{ export: DocumentExportReceipt | null }>("file_preview_rewrite", {
    sessionId, path, expectedSha256, selection, instruction, modelId: modelId ?? null,
  });
}

export function textRange(root: HTMLElement, range: Range): SourceRange {
  const prefix = root.ownerDocument.createRange();
  prefix.selectNodeContents(root);
  prefix.setEnd(range.startContainer, range.startOffset);
  const from = prefix.toString().length;
  const text = range.toString();
  return { from, to: from + text.length, text };
}

export function markdownSourceRange(range: Range, source: string): SourceRange | null {
  const point = (node: Node, offset: number) => {
    const span = node.parentElement?.closest<HTMLElement>("[data-markdown-source]");
    if (!span || node.nodeType !== Node.TEXT_NODE || span.firstChild !== node || span.childNodes.length !== 1) return null;
    const start = Number(span.dataset.markdownSource);
    const text = node.textContent ?? "";
    return source.slice(start, start + text.length) === text ? start + offset : null;
  };
  const from = point(range.startContainer, range.startOffset);
  const to = point(range.endContainer, range.endOffset);
  return from !== null && to !== null && from < to ? { from, to, text: source.slice(from, to) } : null;
}
