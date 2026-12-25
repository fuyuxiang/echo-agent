import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Copy, MessageSquarePlus, PanelRight } from "lucide-react";
import { copyShareText } from "@/lib/share";
import { Button } from "./Button";

const answerSelector = ".msg--assistant .msg__body > .markdown-body[data-md-theme='loose']";

function answerPart(node: Node) {
  return (node instanceof Element ? node : node.parentElement)?.closest(answerSelector);
}

function readAnswerSelection(viewport: HTMLElement) {
  const selection = viewport.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;

  const range = selection.getRangeAt(0);
  const start = answerPart(range.startContainer);
  const end = answerPart(range.endContainer);
  // A reply can contain multiple Markdown parts. Their common parent bounds the selection.
  const reply = start?.parentElement;
  if (!reply || end?.parentElement !== reply || !viewport.contains(reply)) return null;
  const text = selection.toString();
  return text.trim() ? { reply, text, range: range.cloneRange() } : null;
}

type AnswerSelection = NonNullable<ReturnType<typeof readAnswerSelection>>;

function sameSelection(current: AnswerSelection | null, next: AnswerSelection) {
  return current?.reply === next.reply && current.text === next.text
    && current.range.compareBoundaryPoints(Range.START_TO_START, next.range) === 0
    && current.range.compareBoundaryPoints(Range.END_TO_END, next.range) === 0;
}

export function AnswerSelectionActions({ scrollRef, contentRef, onAddToChat, onAskInSideChat, onToast }: {
  scrollRef: RefObject<HTMLDivElement>;
  contentRef: RefObject<HTMLDivElement>;
  onAddToChat: (text: string) => void;
  onAskInSideChat: (text: string) => void;
  onToast?: (message: string, durationMs?: number) => void;
}) {
  const [selected, setSelected] = useState<AnswerSelection | null>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const copying = useRef(false);

  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport) return;
    const doc = viewport.ownerDocument;
    const win = doc.defaultView;
    if (!win) return;
    let frame = 0;
    let selecting = false;
    let startedInTranscript = false;

    const dismiss = () => {
      win.cancelAnimationFrame(frame);
      setSelected(null);
    };
    const refresh = () => {
      if (selecting) return;
      win.cancelAnimationFrame(frame);
      frame = win.requestAnimationFrame(() => {
        const selection = readAnswerSelection(viewport);
        // Tab can move focus to the actions in WebKit and collapse the native selection.
        if (selection) {
          setSelected(current => sameSelection(current, selection) ? current : selection);
        } else if (!actionsRef.current?.contains(doc.activeElement)) {
          setSelected(null);
        }
      });
    };
    const pointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || actionsRef.current?.contains(event.target)) return;
      dismiss();
      selecting = event.isPrimary && event.button === 0;
      startedInTranscript = selecting && viewport.contains(event.target);
    };
    const pointerUp = (event: PointerEvent) => {
      if (!selecting || !event.isPrimary || event.button !== 0) return;
      selecting = false;
      if (startedInTranscript) refresh();
    };
    const cancelSelection = () => {
      selecting = false;
      dismiss();
    };
    doc.addEventListener("selectionchange", refresh);
    doc.addEventListener("pointerdown", pointerDown, true);
    doc.addEventListener("pointerup", pointerUp, true);
    doc.addEventListener("pointercancel", cancelSelection, true);
    win.addEventListener("blur", cancelSelection);
    return () => {
      win.cancelAnimationFrame(frame);
      doc.removeEventListener("selectionchange", refresh);
      doc.removeEventListener("pointerdown", pointerDown, true);
      doc.removeEventListener("pointerup", pointerUp, true);
      doc.removeEventListener("pointercancel", cancelSelection, true);
      win.removeEventListener("blur", cancelSelection);
    };
  }, [scrollRef]);

  useLayoutEffect(() => {
    const actions = actionsRef.current;
    const viewport = scrollRef.current;
    const shell = actions?.offsetParent;
    if (!selected || !actions || !viewport || !shell) return;
    const doc = viewport.ownerDocument;

    const position = () => {
      const viewportRect = viewport.getBoundingClientRect();
      const right = viewportRect.left + viewport.clientWidth;
      const bottom = viewportRect.top + viewport.clientHeight;
      const rects = viewport.contains(selected.reply) && selected.reply.contains(selected.range.commonAncestorContainer)
        ? Array.from(selected.range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0
          && rect.bottom > viewportRect.top && rect.top < bottom && rect.right > viewportRect.left && rect.left < right)
        : [];
      const first = rects[0];
      const last = rects[rects.length - 1];
      if (!first || !last || getComputedStyle(viewport).visibility !== "visible") {
        setSelected(null);
        return;
      }

      const gap = 8;
      const origin = shell.getBoundingClientRect();
      const spaceAbove = first.top - viewportRect.top;
      const spaceBelow = bottom - last.bottom;
      const requiredSpace = actions.offsetHeight + 2 * gap;
      const placeAbove = spaceAbove >= requiredSpace || (spaceBelow < requiredSpace && spaceAbove >= spaceBelow);
      const anchor = placeAbove ? first : last;
      const top = placeAbove ? anchor.top - actions.offsetHeight - gap : anchor.bottom + gap;
      actions.style.left = `${Math.max(viewportRect.left + gap, Math.min(anchor.left, right - actions.offsetWidth - gap)) - origin.left}px`;
      actions.style.top = `${Math.max(viewportRect.top + gap, Math.min(top, bottom - actions.offsetHeight - gap)) - origin.top}px`;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const active = doc.activeElement;
      if (event.key === "Escape") {
        event.preventDefault();
        if (actions.contains(active)) selected.reply.closest<HTMLElement>("[data-msg-id]")?.focus({ preventScroll: true });
        setSelected(null);
      }
      if (event.key === "Tab" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey
        && (active === doc.body || viewport.contains(active))) {
        event.preventDefault();
        actions.querySelector("button")?.focus({ preventScroll: true });
      }
    };

    position();
    const observer = new ResizeObserver(position);
    observer.observe(viewport);
    observer.observe(actions);
    if (contentRef.current) observer.observe(contentRef.current);
    viewport.addEventListener("scroll", position, { passive: true });
    doc.addEventListener("keydown", onKeyDown);
    return () => {
      observer.disconnect();
      viewport.removeEventListener("scroll", position);
      doc.removeEventListener("keydown", onKeyDown);
    };
  }, [contentRef, scrollRef, selected]);

  if (!selected) return null;
  const apply = (action: (text: string) => void) => {
    actionsRef.current?.ownerDocument.getSelection()?.removeAllRanges();
    setSelected(null);
    action(selected.text.trim());
  };
  const copy = async () => {
    const actions = actionsRef.current;
    const viewport = scrollRef.current;
    if (!actions || !viewport || copying.current) return;
    const doc = actions.ownerDocument;
    copying.current = true;
    const success = await copyShareText(selected.text, { document: doc, fallbackContainer: actions }).catch(() => false);
    copying.current = false;
    if (!success) {
      onToast?.("复制失败，请重试");
      return;
    }

    const nativeSelection = doc.getSelection();
    const current = readAnswerSelection(viewport);
    // Clipboard writes can finish after the user selects something else.
    if (actionsRef.current === actions && (!nativeSelection || nativeSelection.isCollapsed || (current && sameSelection(selected, current)))) {
      nativeSelection?.removeAllRanges();
      if (actions.contains(doc.activeElement)) selected.reply.closest<HTMLElement>("[data-msg-id]")?.focus({ preventScroll: true });
      setSelected(value => value === selected ? null : value);
    }
    onToast?.("已复制到剪贴板", 2000);
  };

  return <div ref={actionsRef} className="answer-selection-actions" role="group" aria-label="选中文字操作"
    onMouseDown={event => event.preventDefault()}
    onBlur={event => {
      if (event.target instanceof HTMLButtonElement && !event.currentTarget.contains(event.relatedTarget)) {
        setSelected(null);
      }
    }}>
    <Button variant="ghost" size="compact" onClick={() => void copy()}>
      <Copy aria-hidden="true" />
      复制
    </Button>
    <Button variant="ghost" size="compact" onClick={() => apply(onAddToChat)}>
      <MessageSquarePlus aria-hidden="true" />
      添加到对话
    </Button>
    <Button variant="ghost" size="compact" title="在侧边聊天中提问" onClick={() => apply(onAskInSideChat)}>
      <PanelRight aria-hidden="true" />
      侧边提问
    </Button>
  </div>;
}
