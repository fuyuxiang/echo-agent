import { InlineButton } from "@/components/Button";
import { Textarea } from "@/components/ui/textarea";
import { useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { Check, Sparkles, X } from "lucide-react";
import type { Editor } from "@tiptap/react";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { editorSelectionText } from "@/lib/document-editor-schema";
import { PendingDocumentFeedback, type DocumentComment, type DocumentEditContext } from "@/lib/document-workspace";

export type DocumentSelection = Omit<DocumentComment, "instruction"> & { selectedText: string };
export type DocumentFeedbackFailure = { message: string; syncAfterRevision?: number };
type Highlight = { from: number; to: number };
type SelectedPassage = { anchor: DocumentSelection; range: Range };

const feedbackKey = new PluginKey<DecorationSet>("document-selection-feedback");

function readSelectedPassage(editor: Editor): SelectedPassage | null {
  const { view, state } = editor;
  const root = view.dom;
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;

  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;

  // WebKit can report the native range before ProseMirror updates its selection.
  const start = view.posAtDOM(range.startContainer, range.startOffset, 1);
  const from = Math.max(1, start);
  const to = view.posAtDOM(range.endContainer, range.endOffset, -1);
  if (start < 0 || to <= from || to > state.doc.content.size) return null;

  const selectedText = editorSelectionText(state.doc, from, to);
  if (!selectedText.trim() || selectedText.length > 8000) return null;
  return { anchor: { from, to, selectedText, block: state.doc.resolve(from).index(0) + 1 }, range: range.cloneRange() };
}

function selectionRectScale(canvas: HTMLElement | null) {
  // Some WebKit versions report CSS-zoomed canvas and text ranges in unzoomed units.
  if (!canvas || Math.abs(canvas.getBoundingClientRect().width - canvas.offsetWidth) > 1) return 1;
  return Number(getComputedStyle(canvas).zoom) || 1;
}

export function DocumentSelectionFeedback({ editor, documentId, revision, active, canComment, highlight, submittingDirectly, request, onSubmit }: {
  editor: Editor;
  documentId: string;
  revision: number;
  active: boolean;
  canComment: boolean;
  highlight: Highlight | null;
  submittingDirectly?: boolean;
  request?: DocumentEditContext | null;
  onSubmit: (selection: DocumentSelection, instruction: string, syncAfterRevision?: number) => Promise<DocumentFeedbackFailure | undefined>;
}) {
  const pending = useContext(PendingDocumentFeedback);
  const [selection, setSelection] = useState<SelectedPassage | null>(null);
  const [instruction, setInstruction] = useState<string | null>(null);
  const [failure, setFailure] = useState<DocumentFeedbackFailure>();
  const overlay = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const writing = useRef(false);
  const submitting = useRef(false);
  const [saving, setSaving] = useState(false);

  useLayoutEffect(() => {
    if (active) return;
    writing.current = false;
    setSelection(null);
    setInstruction(null);
    setFailure(undefined);
  }, [active]);

  useLayoutEffect(() => {
    editor.registerPlugin(new Plugin<DecorationSet>({
      key: feedbackKey,
      state: {
        init: () => DecorationSet.empty,
        apply: (transaction, previous) => {
          const decorations = transaction.getMeta(feedbackKey) as Decoration[] | undefined;
          return decorations ? DecorationSet.create(transaction.doc, decorations)
            : transaction.docChanged ? DecorationSet.empty : previous;
        },
      },
      props: { decorations: state => feedbackKey.getState(state) },
    }));
    return () => { if (!editor.isDestroyed) editor.unregisterPlugin(feedbackKey); };
  }, [editor]);

  const drafting = instruction !== null;
  const draftAnchor = drafting ? selection?.anchor : undefined;
  const retrySync = failure?.syncAfterRevision !== undefined;
  useLayoutEffect(() => {
    const { doc } = editor.state;
    const decorations: Decoration[] = [];
    const draft = active && draftAnchor ? { ...draftAnchor, instruction: "正在写修改意见" } : null;
    const queued = pending?.comment && pending.path === documentId && pending.revision === revision
      ? { ...pending.comment, selectedText: pending.selectedText } : null;
    const processing = request?.comment ? { ...request.comment, selectedText: request.selectedText }
      : submittingDirectly && saving && !retrySync ? draft : null;
    const anchor = processing ?? draft ?? queued;
    if (anchor && anchor.from >= 1 && anchor.to <= doc.content.size &&
        editorSelectionText(doc, anchor.from, anchor.to) === anchor.selectedText) {
      decorations.push(Decoration.inline(anchor.from, anchor.to, { class: processing
        ? "document-feedback__marked document-feedback__processing" : "document-feedback__marked" }));
      if (!submittingDirectly || anchor === queued) decorations.push(Decoration.widget(anchor.to, () => {
        const marker = editor.view.dom.ownerDocument.createElement("span");
        marker.className = "document-feedback__marker";
        marker.title = anchor.instruction;
        marker.setAttribute("aria-label", "第 1 条修改意见");
        const badge = marker.ownerDocument.createElement("span");
        badge.textContent = "1";
        marker.append(badge);
        return marker;
      }, { key: `document-comment-${anchor.instruction}`, side: 1 }));
    }
    if (highlight && highlight.from < highlight.to && highlight.to <= doc.content.size) {
      decorations.push(Decoration.inline(highlight.from, highlight.to, { class: "document-feedback__updated" }));
    }
    if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(feedbackKey, decorations));
  }, [editor, active, documentId, revision, pending, highlight, draftAnchor, request, submittingDirectly, saving, retrySync]);

  useEffect(() => {
    if (!active || !canComment) {
      if (!writing.current && !submitting.current) setSelection(null);
      return;
    }
    const root = editor.view.dom;
    const doc = root.ownerDocument;
    const win = doc.defaultView;
    if (!win) return;
    let frame = 0;
    let pointerId: number | null = null;
    const read = () => {
      if (pointerId !== null || writing.current || overlay.current?.contains(doc.activeElement)) return;
      win.cancelAnimationFrame(frame);
      frame = win.requestAnimationFrame(() => {
        if (pointerId !== null || writing.current || editor.isDestroyed || overlay.current?.contains(doc.activeElement)) return;
        setSelection(root.contains(doc.activeElement) ? readSelectedPassage(editor) : null);
      });
    };
    const down = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || overlay.current?.contains(event.target) || writing.current) return;
      win.cancelAnimationFrame(frame);
      setSelection(null);
      if (event.isPrimary && event.button === 0 && root.contains(event.target)) pointerId = event.pointerId;
    };
    const up = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      pointerId = null;
      read();
    };
    const cancel = () => {
      pointerId = null;
      win.cancelAnimationFrame(frame);
      if (!writing.current) setSelection(null);
    };
    const blur = ({ event }: { event: FocusEvent }) => {
      if (!(event.relatedTarget instanceof Node && overlay.current?.contains(event.relatedTarget))) cancel();
    };
    const focusActions = (event: KeyboardEvent) => {
      const button = overlay.current?.querySelector("button");
      if (event.key !== "Tab" || event.shiftKey || writing.current || !button) return;
      event.preventDefault();
      event.stopPropagation();
      button.focus({ preventScroll: true });
    };
    doc.addEventListener("selectionchange", read);
    doc.addEventListener("pointerdown", down, true);
    doc.addEventListener("pointerup", up, true);
    doc.addEventListener("pointercancel", cancel, true);
    win.addEventListener("blur", cancel);
    root.addEventListener("keydown", focusActions, true);
    editor.on("selectionUpdate", read).on("blur", blur);
    read();
    return () => {
      win.cancelAnimationFrame(frame);
      doc.removeEventListener("selectionchange", read);
      doc.removeEventListener("pointerdown", down, true);
      doc.removeEventListener("pointerup", up, true);
      doc.removeEventListener("pointercancel", cancel, true);
      win.removeEventListener("blur", cancel);
      root.removeEventListener("keydown", focusActions, true);
      editor.off("selectionUpdate", read).off("blur", blur);
    };
  }, [editor, active, canComment]);

  const host = selection && editor.view.dom.closest<HTMLElement>(".office-workbench__body");
  const visible = Boolean(active && host && selection && !request && !(saving && submittingDirectly) && (canComment || drafting));
  useLayoutEffect(() => {
    const popup = overlay.current;
    if (!visible || !selection || !popup || !host) return;
    const root = editor.view.dom;
    const canvas = root.closest<HTMLElement>(".document-workbench__canvas");
    const viewport = root.closest(".office-workbench__viewport");
    const position = () => {
      const { from } = selection.anchor;
      const to = Math.min(selection.anchor.to, editor.state.doc.content.size);
      if (editor.isDestroyed || to <= from) {
        popup.style.visibility = "hidden";
        return;
      }
      const area = host.getBoundingClientRect();
      const scrollport = viewport?.getBoundingClientRect() ?? area;
      let range = selection.range;
      if (drafting) {
        // The highlight decoration can split DOM text nodes after the field opens.
        const start = editor.view.domAtPos(from, 1);
        const end = editor.view.domAtPos(to, -1);
        range = host.ownerDocument.createRange();
        range.setStart(start.node, start.offset);
        range.setEnd(end.node, end.offset);
      }
      const scale = selectionRectScale(canvas);
      const fragments = Array.from(range.getClientRects(), rect => scale === 1 ? rect :
        new DOMRect(rect.x * scale, rect.y * scale, rect.width * scale, rect.height * scale)).filter(rect => rect.width > 0 && rect.height > 0 &&
        rect.top < scrollport.bottom && rect.bottom > scrollport.top && rect.left < scrollport.right && rect.right > scrollport.left);
      if (!fragments.length) {
        popup.style.visibility = "hidden";
        return;
      }
      const gap = 8;
      const first = fragments[0];
      const last = fragments[fragments.length - 1];
      const below = last.bottom + gap;
      const above = first.top - popup.offsetHeight - gap;
      const placeBelow = below + popup.offsetHeight <= scrollport.bottom - gap || above < scrollport.top + gap;
      const left = placeBelow ? last.left : first.left;
      popup.style.visibility = "visible";
      popup.style.left = `${Math.max(scrollport.left + gap, Math.min(left, scrollport.right - popup.offsetWidth - gap)) - area.left}px`;
      popup.style.top = `${Math.max(scrollport.top + gap, Math.min(placeBelow ? below : above, scrollport.bottom - popup.offsetHeight - gap)) - area.top}px`;
    };
    position();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
    observer?.observe(host);
    observer?.observe(popup);
    host.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    return () => {
      observer?.disconnect();
      host.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
    };
  }, [editor, host, visible, selection, drafting]);
  useLayoutEffect(() => {
    if (writing.current) (input.current ?? overlay.current?.querySelector<HTMLButtonElement>("button[type=submit]"))?.focus({ preventScroll: true });
  }, [visible, drafting]);

  const close = (focus = false) => {
    writing.current = false;
    setInstruction(null);
    setSelection(null);
    setFailure(undefined);
    if (focus && !editor.isDestroyed) editor.commands.focus(Math.min(selection?.anchor.to ?? 1, editor.state.doc.content.size), { scrollIntoView: false });
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const value = instruction?.trim();
    if (!canComment || !selection || !value || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    try {
      const result = await onSubmit(selection.anchor, value, failure?.syncAfterRevision);
      if (result) setFailure(result);
      else close();
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  if (!visible || !host || !selection) return null;
  return createPortal(<div className="document-feedback" ref={overlay}
    onKeyDown={event => {
      if (event.key !== "Escape" || saving) return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }}>
    {instruction === null ? <InlineButton type="button" onMouseDown={event => event.preventDefault()}
      onClick={() => { writing.current = true; setInstruction(""); }}>
      <Sparkles size={15} aria-hidden />帮我修改
    </InlineButton> : <>
      {failure && <p className="document-feedback__failure" role="alert">{failure.message}</p>}
      <form onSubmit={submit}>
        {!retrySync && <Textarea embedded ref={input} aria-label="修改意见" placeholder="描述你想怎么改" rows={2}
          value={instruction} maxLength={2000} disabled={saving} onChange={event => setInstruction(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit(event);
            }
          }} />}
        <InlineButton type="submit" className={failure ? undefined : "document-feedback__confirm"}
          aria-label={failure ? undefined : submittingDirectly ? "应用选区修改" : "添加修改意见"}
          disabled={!canComment || saving || !instruction.trim()}>
          {failure ? (retrySync ? "重试同步" : "重试") : <Check size={17} aria-hidden />}
        </InlineButton>
        <InlineButton type="button" aria-label="取消修改意见" disabled={saving} onClick={() => close(true)}><X size={15} aria-hidden /></InlineButton>
      </form>
    </>}
  </div>, host);
}
