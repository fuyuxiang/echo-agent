import { InlineButton } from "@/components/Button";
import { Textarea } from "@/components/ui/textarea";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, Pencil, Sparkles, X } from "lucide-react";
import type { FilePreviewEdit, FilePreviewSelection } from "@/lib/file-preview-edit";
import { friendlyError } from "@/lib/error-format";

export function FileEditAction({ edit, selection, onDraftChange, onManualEdit }: {
  edit: FilePreviewEdit;
  selection: FilePreviewSelection;
  onDraftChange?: (open: boolean) => void;
  onManualEdit?: () => void;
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
    {instruction === null ? <div className="file-selection-action__choices">
      <InlineButton type="button" disabled={edit.disabled} onMouseDown={event => event.preventDefault()}
        onClick={() => { setInstruction(""); onDraftChange?.(true); }}><Sparkles size={15} aria-hidden />帮我修改</InlineButton>
      {onManualEdit && <InlineButton type="button" onMouseDown={event => event.preventDefault()}
        onClick={onManualEdit}><Pencil size={15} aria-hidden />手动改字</InlineButton>}
    </div>
      : <div className="file-selection-action__editor">
        {error && <p className="document-feedback__failure" role="alert">{error}</p>}
        <form onSubmit={submit}>
          <Textarea embedded ref={input} aria-label="修改意见" placeholder="描述你想怎么改" rows={2}
            value={instruction} maxLength={2000} disabled={saving} onChange={event => setInstruction(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit(event);
              }
            }} />
          <InlineButton type="submit" className="document-feedback__confirm" aria-label="应用选区修改"
            disabled={edit.disabled || saving || !instruction.trim()}><Check size={16} aria-hidden /></InlineButton>
          <InlineButton type="button" aria-label="取消修改意见" disabled={saving} onClick={close}><X size={15} aria-hidden /></InlineButton>
        </form>
        {saving && <span role="status">正在修改并保存…</span>}
      </div>}
  </div>;
}

export function FileSelectionFeedback({ surface, edit, resolveSelection, frame, onManualEdit, selectedRange, onClearSelection }: {
  surface: RefObject<HTMLElement>;
  edit: FilePreviewEdit | undefined;
  resolveSelection: (range: Range) => FilePreviewSelection | null;
  frame?: HTMLIFrameElement;
  onManualEdit?: (selection: FilePreviewSelection) => void;
  selectedRange?: Range;
  onClearSelection?: () => void;
}) {
  const [nativeTarget, setTarget] = useState<{ selection: FilePreviewSelection; range: Range } | null>(null);
  const target = useMemo(() => {
    if (!selectedRange) return nativeTarget;
    const selection = resolveSelection(selectedRange);
    return selection && selection.text.trim() && selection.text.length <= 8000 ? { selection, range: selectedRange } : null;
  }, [nativeTarget, resolveSelection, selectedRange]);
  const draft = useRef(false);
  const overlay = useRef<HTMLDivElement>(null);
  const enabled = Boolean(edit?.active);
  useEffect(() => {
    const root = surface.current;
    if (!root || !enabled) { draft.current = false; setTarget(null); return; }
    const doc = root.ownerDocument;
    const win = doc.defaultView;
    if (!win) return;
    let frameRequest = 0;
    let pointer: number | null = null;
    const read = () => {
      if (pointer !== null || draft.current || overlay.current?.contains(overlay.current.ownerDocument.activeElement)) return;
      win.cancelAnimationFrame(frameRequest);
      frameRequest = win.requestAnimationFrame(() => {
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
      onClearSelection?.();
      if (event.button === 0 && event.isPrimary && root.contains(event.target as Node)) pointer = event.pointerId;
    };
    const up = (event: PointerEvent) => {
      if (pointer !== event.pointerId) return;
      pointer = null;
      read();
    };
    const cancel = () => {
      pointer = null;
      if (draft.current) return;
      setTarget(null);
      onClearSelection?.();
    };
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
    frame?.ownerDocument.addEventListener("pointerdown", down, true);
    root.addEventListener("keydown", focusAction);
    read();
    return () => {
      win.cancelAnimationFrame(frameRequest);
      doc.removeEventListener("selectionchange", read);
      doc.removeEventListener("pointerdown", down, true);
      doc.removeEventListener("pointerup", up, true);
      doc.removeEventListener("pointercancel", cancel, true);
      frame?.ownerDocument.removeEventListener("pointerdown", down, true);
      root.removeEventListener("keydown", focusAction);
    };
  }, [enabled, resolveSelection, surface, frame, onClearSelection]);

  useLayoutEffect(() => {
    const root = surface.current;
    const popup = overlay.current;
    const doc = root?.ownerDocument;
    const win = (frame?.ownerDocument ?? doc)?.defaultView;
    if (!target || !root || !popup || !win) return;
    const position = () => {
      const anchor = frame ?? root;
      const clipped = anchor.closest(".office-workbench__viewport,.artifact-file-preview");
      const area = clipped?.getBoundingClientRect() ?? anchor.getBoundingClientRect();
      const offset = frame?.getBoundingClientRect();
      const scaleX = offset && frame?.clientWidth ? offset.width / frame.clientWidth : 1;
      const scaleY = offset && frame?.clientHeight ? offset.height / frame.clientHeight : 1;
      const fragments = Array.from(target.range.getClientRects(), rect => offset
        ? new DOMRect(rect.x * scaleX + offset.x, rect.y * scaleY + offset.y, rect.width * scaleX, rect.height * scaleY) : rect);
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
    if (frame) observer?.observe(frame);
    if (frame?.parentElement) observer?.observe(frame.parentElement);
    win.addEventListener("scroll", position, true);
    win.addEventListener("resize", position);
    return () => {
      observer?.disconnect();
      win.removeEventListener("scroll", position, true);
      win.removeEventListener("resize", position);
    };
  }, [surface, target, frame]);

  const root = surface.current;
  if (!target || !root || !edit?.active) return null;
  const anchor = frame ?? root;
  return createPortal(<div className="document-feedback file-selection-feedback" ref={overlay}>
    <FileEditAction edit={edit} selection={target.selection} onManualEdit={onManualEdit ? () => {
      onManualEdit(target.selection);
      root.ownerDocument.getSelection()?.removeAllRanges();
      setTarget(null);
      onClearSelection?.();
    } : undefined} onDraftChange={open => {
      draft.current = open;
      if (!open) {
        setTarget(null);
        onClearSelection?.();
        root.ownerDocument.getSelection()?.removeAllRanges();
        root.focus({ preventScroll: true });
      }
    }} />
  </div>, anchor.closest(".office-workbench--expanded") ?? anchor.ownerDocument.body);
}
