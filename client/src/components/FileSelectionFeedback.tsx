import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, Sparkles, X } from "lucide-react";
import type { FilePreviewEdit, FilePreviewSelection } from "@/lib/file-preview-edit";
import { friendlyError } from "@/lib/error-format";

export function FileEditAction({ edit, selection, onDraftChange }: {
  edit: FilePreviewEdit;
  selection: FilePreviewSelection;
  onDraftChange?: (open: boolean) => void;
}) {
  const [instruction, setInstruction] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const drafting = instruction !== null;
  useLayoutEffect(() => {
    if (drafting) input.current?.focus({ preventScroll: true });
  }, [drafting]);

  const close = () => {
    setInstruction(null);
    setError("");
    onDraftChange?.(false);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!instruction?.trim() || edit.disabled || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      await edit.submit(selection, instruction.trim());
      close();
    } catch (failure) {
      setError(friendlyError(failure));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };
  return <div className="file-selection-action" onKeyDown={event => {
    if (event.key !== "Escape" || saving || instruction === null) return;
    event.stopPropagation();
    close();
  }}>
    {instruction === null ? <button type="button" disabled={edit.disabled} onMouseDown={event => event.preventDefault()}
      onClick={() => { setInstruction(""); onDraftChange?.(true); }}><Sparkles size={15} aria-hidden />帮我修改</button>
      : <div className="file-selection-action__editor">
        {error && <p className="document-feedback__failure" role="alert">{error}</p>}
        <form onSubmit={submit}>
          <textarea ref={input} aria-label="修改意见" placeholder="描述你想怎么改" rows={2}
            value={instruction} maxLength={2000} disabled={saving} onChange={event => setInstruction(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit(event);
              }
            }} />
          <button type="submit" className="document-feedback__confirm" aria-label="应用选区修改"
            disabled={edit.disabled || saving || !instruction.trim()}><Check size={16} aria-hidden /></button>
          <button type="button" aria-label="取消修改意见" disabled={saving} onClick={close}><X size={15} aria-hidden /></button>
        </form>
        {saving && <span role="status">正在修改并保存…</span>}
      </div>}
  </div>;
}

export function FileSelectionFeedback({ surface, edit, resolveSelection }: {
  surface: RefObject<HTMLElement>;
  edit: FilePreviewEdit | undefined;
  resolveSelection: (range: Range) => FilePreviewSelection | null;
}) {
  const [target, setTarget] = useState<{ selection: FilePreviewSelection; range: Range } | null>(null);
  const draft = useRef(false);
  const overlay = useRef<HTMLDivElement>(null);
  const enabled = Boolean(edit?.active);
  useEffect(() => {
    const root = surface.current;
    if (!root || !enabled) { draft.current = false; setTarget(null); return; }
    const doc = root.ownerDocument;
    const win = doc.defaultView;
    if (!win) return;
    let frame = 0;
    let pointer: number | null = null;
    const read = () => {
      if (pointer !== null || draft.current || overlay.current?.contains(doc.activeElement)) return;
      win.cancelAnimationFrame(frame);
      frame = win.requestAnimationFrame(() => {
        if (pointer !== null || draft.current) return;
        const selection = doc.getSelection();
        const range = selection?.rangeCount === 1 && !selection.isCollapsed ? selection.getRangeAt(0) : null;
        const contained = range && root.contains(range.startContainer) && root.contains(range.endContainer);
        const resolved = contained ? resolveSelection(range) : null;
        setTarget(resolved && resolved.text.trim() && resolved.text.length <= 8000 ? { selection: resolved, range: range!.cloneRange() } : null);
      });
    };
    const down = (event: PointerEvent) => {
      if (draft.current || overlay.current?.contains(event.target as Node)) return;
      setTarget(null);
      if (event.button === 0 && event.isPrimary && root.contains(event.target as Node)) pointer = event.pointerId;
    };
    const up = (event: PointerEvent) => {
      if (pointer !== event.pointerId) return;
      pointer = null;
      read();
    };
    const cancel = () => { pointer = null; if (!draft.current) setTarget(null); };
    const focusAction = (event: KeyboardEvent) => {
      const button = overlay.current?.querySelector("button:not(:disabled)");
      if (!button || event.key !== "Tab" || event.shiftKey || draft.current) return;
      event.preventDefault();
      (button as HTMLButtonElement).focus({ preventScroll: true });
    };
    doc.addEventListener("selectionchange", read);
    doc.addEventListener("pointerdown", down, true);
    doc.addEventListener("pointerup", up, true);
    doc.addEventListener("pointercancel", cancel, true);
    root.addEventListener("keydown", focusAction);
    read();
    return () => {
      win.cancelAnimationFrame(frame);
      doc.removeEventListener("selectionchange", read);
      doc.removeEventListener("pointerdown", down, true);
      doc.removeEventListener("pointerup", up, true);
      doc.removeEventListener("pointercancel", cancel, true);
      root.removeEventListener("keydown", focusAction);
    };
  }, [enabled, resolveSelection, surface]);

  useLayoutEffect(() => {
    const root = surface.current;
    const popup = overlay.current;
    const doc = root?.ownerDocument;
    const win = doc?.defaultView;
    if (!target || !root || !popup || !win) return;
    const position = () => {
      const clipped = root.closest(".office-workbench__viewport,.artifact-file-preview");
      const area = clipped?.getBoundingClientRect() ?? root.getBoundingClientRect();
      const fragments = Array.from(target.range.getClientRects());
      const rect = fragments.reverse().find(rect => rect.width > 0 && rect.height > 0 && rect.bottom > area.top && rect.top < area.bottom);
      if (!rect) { popup.style.visibility = "hidden"; return; }
      const gap = 8;
      const right = Math.min(win.innerWidth, area.right);
      const left = Math.max(gap, area.left + gap);
      const below = rect.bottom + gap;
      const bottom = Math.min(win.innerHeight, area.bottom);
      const above = rect.top - popup.offsetHeight - gap;
      popup.style.visibility = "visible";
      popup.style.left = `${Math.max(left, Math.min(rect.left, right - popup.offsetWidth - gap))}px`;
      popup.style.top = `${Math.max(gap, below + popup.offsetHeight <= bottom ? below : above)}px`;
      popup.style.maxWidth = `${Math.max(0, right - left - gap)}px`;
    };
    position();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
    observer?.observe(popup);
    win.addEventListener("scroll", position, true);
    win.addEventListener("resize", position);
    return () => {
      observer?.disconnect();
      win.removeEventListener("scroll", position, true);
      win.removeEventListener("resize", position);
    };
  }, [surface, target]);

  const root = surface.current;
  if (!target || !root || !edit?.active) return null;
  return createPortal(<div className="document-feedback file-selection-feedback" ref={overlay}>
    <FileEditAction edit={edit} selection={target.selection} onDraftChange={open => {
      draft.current = open;
      if (!open) {
        setTarget(null);
        root.ownerDocument.getSelection()?.removeAllRanges();
        root.focus({ preventScroll: true });
      }
    }} />
  </div>, root.closest(".office-workbench--expanded") ?? root.ownerDocument.body);
}
