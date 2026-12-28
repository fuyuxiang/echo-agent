import { InlineButton } from "@/components/Button";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { Check, X } from "lucide-react";
import { friendlyError } from "@/lib/error-format";
import type { FilePreviewEdit, SlidePreviewSelection } from "@/lib/file-preview-edit";
import type { PageVisual, SlideText } from "@/lib/office-preview";
import { documentFrame } from "@/lib/office-preview-loaders";
import { bindSlideParagraphs, slideParagraphAt, slideSelection } from "@/lib/presentation-preview-text";
import { FileSelectionFeedback } from "../FileSelectionFeedback";

const presentationFrameCss = `
  html, body { width:100%; height:100%; }
  body>svg { display:block; width:100%; height:100%; }
  [data-slide-editable] { cursor:text; user-select:text; -webkit-user-select:text; }
  [data-slide-editable]:focus-visible { outline:1px solid #4d60d9; }
  [data-slide-editable] ::selection { background:transparent; }
  [data-slide-decoration] { user-select:none; -webkit-user-select:none; }
`;

type ManualSelection = { paragraph: Element; selection: SlidePreviewSelection };
type SlideDrag = { id: number; anchor: Range; paragraph: Element; range?: Range };

function SlideTextEditor({ frame, target, save, close }: {
  frame: HTMLIFrameElement;
  target: ManualSelection;
  save: (selection: SlidePreviewSelection, replacement: string) => Promise<void>;
  close: () => void;
}) {
  const [replacement, setReplacement] = useState(target.selection.text);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const panel = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, []);

  useLayoutEffect(() => {
    const win = frame.ownerDocument.defaultView;
    const element = panel.current;
    if (!win || !element) return;
    const viewport = frame.closest(".office-workbench__viewport") ?? frame;
    const position = () => {
      const screen = viewport.getBoundingClientRect();
      const bounds = frame.getBoundingClientRect();
      const paragraph = target.paragraph.getBoundingClientRect();
      const scaleX = bounds.width / frame.clientWidth;
      const scaleY = bounds.height / frame.clientHeight;
      const left = Math.max(8, screen.left + 8);
      const right = Math.min(win.innerWidth - 8, screen.right - 8);
      const top = Math.max(8, screen.top + 8);
      const bottom = Math.min(win.innerHeight - 8, screen.bottom - 8);
      element.style.width = `${Math.max(0, Math.min(right - left, Math.max(220, paragraph.width * scaleX)))}px`;
      element.style.left = `${Math.max(left, Math.min(right - element.offsetWidth, bounds.left + paragraph.left * scaleX))}px`;
      element.style.top = `${Math.max(top, Math.min(bottom - element.offsetHeight, bounds.top + paragraph.top * scaleY))}px`;
    };
    position();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(position);
    observer?.observe(frame);
    if (frame.parentElement) observer?.observe(frame.parentElement);
    observer?.observe(element);
    win.addEventListener("scroll", position, true);
    win.addEventListener("resize", position);
    return () => {
      observer?.disconnect();
      win.removeEventListener("scroll", position, true);
      win.removeEventListener("resize", position);
    };
  }, [frame, target]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (inFlight.current || replacement === target.selection.text) return;
    inFlight.current = true;
    setError("");
    setSaving(true);
    try {
      await save(target.selection, replacement);
      close();
    } catch (failure) {
      setError(friendlyError(failure));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  return createPortal(<form className="document-feedback presentation-text-editor" ref={panel}
    aria-label="手动修改幻灯片文字" onSubmit={submit} onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        if (!inFlight.current) close();
      } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void submit(event);
      }
    }}>
    {error && <p className="document-feedback__failure" role="alert">{error}</p>}
    <textarea ref={input} aria-label="幻灯片文字" value={replacement} onChange={event => setReplacement(event.target.value)}
      rows={Math.min(6, Math.max(2, target.selection.text.split("\n").length))} maxLength={8000} disabled={saving} />
    <div className="presentation-text-editor__actions">
      <InlineButton type="button" onClick={close} disabled={saving}><X size={15} aria-hidden />取消</InlineButton>
      <InlineButton type="submit" disabled={saving || replacement === target.selection.text}>
        <Check size={15} aria-hidden />{saving ? "保存中…" : "保存文字"}
      </InlineButton>
    </div>
  </form>, frame.closest(".office-workbench--expanded") ?? frame.ownerDocument.body);
}

export default function PresentationSlidePage({ visual, width, text, edit, label, onReady, onError, onEscape }: {
  visual: PageVisual;
  width: number;
  text: SlideText[];
  edit: FilePreviewEdit;
  label: string;
  onReady: () => void;
  onError: () => void;
  onEscape?: () => void;
}) {
  const html = useMemo(() => documentFrame(visual.svg ?? "", `<style>${presentationFrameCss}</style>`), [visual.svg]);
  const surface = useRef<HTMLElement | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const paragraphs = useRef(new Map<Element, SlideText>());
  const drag = useRef<SlideDrag>();
  const [slideSize, setSlideSize] = useState<{ width: number; height: number }>();
  const [manual, setManual] = useState<ManualSelection>();
  const [highlight, setHighlight] = useState<DOMRect[]>([]);
  const [selectedRange, setSelectedRange] = useState<Range>();
  const visibleHighlight = selectedRange ? Array.from(selectedRange.getClientRects()) : highlight;
  const clearSelection = useCallback(() => {
    setSelectedRange(undefined);
    setHighlight([]);
  }, []);
  const resolve = useCallback((range: Range) => slideSelection(range, paragraphs.current), []);
  const interactive = useRef({ edit, onEscape });
  interactive.current = { edit, onEscape };
  const closeManual = () => {
    const paragraph = manual?.paragraph as HTMLElement | undefined;
    setManual(undefined);
    if (paragraph?.isConnected) paragraph.focus({ preventScroll: true });
    else frame.current?.focus({ preventScroll: true });
  };

  const startManual = useCallback((paragraph: Element, selection?: SlidePreviewSelection) => {
    const item = paragraphs.current.get(paragraph);
    if (!item || !interactive.current.edit.active || !interactive.current.edit.replaceSlideText) return;
    const target: SlidePreviewSelection = selection ?? {
      kind: "slide", part: item.part, paragraph: item.paragraph, from: 0, to: item.text.length, text: item.text,
    };
    if (target.text.length > 8000) return;
    paragraph.ownerDocument.getSelection()?.removeAllRanges();
    clearSelection();
    setManual({ paragraph, selection: target });
  }, [clearSelection]);

  // WebKit can lay out and measure the scaled slide correctly while missing
  // pointer events in its SVG foreignObject. Hit-test the rendered text from
  // the unscaled input surface and pass the exact document range to the editor.
  const caretAt = (event: ReactMouseEvent<HTMLDivElement>) => {
    const element = frame.current;
    const doc = element?.contentDocument;
    if (!element || !doc) return null;
    const box = element.getBoundingClientRect();
    const x = (event.clientX - box.x) * element.clientWidth / box.width;
    const y = (event.clientY - box.y) * element.clientHeight / box.height;
    const caret = doc.caretRangeFromPoint?.(x, y);
    const paragraph = caret && slideParagraphAt(caret.startContainer);
    return caret && paragraph && paragraphs.current.has(paragraph) ? { caret, paragraph } : null;
  };
  const updateDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const hit = caretAt(event);
    event.currentTarget.style.cursor = hit ? "text" : "";
    const current = drag.current;
    if (!current || current.id !== event.pointerId || hit?.paragraph !== current.paragraph) return;
    const range = current.anchor.cloneRange();
    if (range.compareBoundaryPoints(Range.START_TO_START, hit.caret) <= 0) {
      range.setEnd(hit.caret.startContainer, hit.caret.startOffset);
    } else {
      range.setStart(hit.caret.startContainer, hit.caret.startOffset);
    }
    current.range = range;
    setHighlight(Array.from(range.getClientRects()));
  };

  useLayoutEffect(() => {
    if (!slideSize || !surface.current) return;
    const document = surface.current.ownerDocument;
    const doubleClick = (event: MouseEvent) => {
      const paragraph = slideParagraphAt(event.target as Node);
      if (paragraph && interactive.current.edit.replaceSlideText) {
        event.preventDefault();
        startManual(paragraph);
      }
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") interactive.current.onEscape?.();
      if (event.key !== "Enter" || event.isComposing) return;
      const paragraph = slideParagraphAt(event.target as Node);
      if (paragraph && interactive.current.edit.replaceSlideText) {
        event.preventDefault();
        startManual(paragraph);
      }
    };
    const selectionChange = () => {
      if (drag.current) return;
      const selection = document.getSelection();
      const range = selection?.rangeCount === 1 && !selection.isCollapsed ? selection.getRangeAt(0) : null;
      setHighlight(range && resolve(range) ? Array.from(range.getClientRects()) : []);
    };
    document.addEventListener("dblclick", doubleClick);
    document.addEventListener("keydown", keydown);
    document.addEventListener("selectionchange", selectionChange);
    return () => {
      document.removeEventListener("dblclick", doubleClick);
      document.removeEventListener("keydown", keydown);
      document.removeEventListener("selectionchange", selectionChange);
    };
  }, [slideSize, startManual, resolve]);

  const load = (event: SyntheticEvent<HTMLIFrameElement>) => {
    const document = event.currentTarget.contentDocument;
    const viewBox = document?.body.querySelector("svg")?.viewBox.baseVal;
    if (!document || !viewBox?.width || !viewBox.height) {
      onError();
      return;
    }
    // The previous image preview kept PPT links inert. Keep that behavior in
    // this scriptless, network-disabled frame while making text selectable.
    document.querySelectorAll("a").forEach(link => {
      link.removeAttribute("href");
      link.removeAttributeNS("http://www.w3.org/1999/xlink", "href");
      link.removeAttribute("target");
    });
    surface.current = document.body;
    paragraphs.current = bindSlideParagraphs(document.body, text);
    setSlideSize({ width: viewBox.width, height: viewBox.height });
    onReady();
  };
  return <>
    <iframe ref={frame} title={label} srcDoc={html} sandbox="allow-same-origin" onLoad={load}
      style={slideSize ? { ...slideSize, transform: `scale(${width / slideSize.width})` } : { visibility: "hidden" }} />
    {slideSize && edit.active && <div className="office-page__slide-input" aria-hidden="true"
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return;
        const hit = caretAt(event);
        frame.current?.contentDocument?.getSelection()?.removeAllRanges();
        setHighlight([]);
        if (!hit) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, anchor: hit.caret, paragraph: hit.paragraph };
      }}
      onPointerMove={updateDrag}
      onPointerUp={event => {
        if (drag.current?.id !== event.pointerId) return;
        updateDrag(event);
        const { range } = drag.current;
        drag.current = undefined;
        if (!range || range.collapsed || !resolve(range)) {
          setHighlight([]);
          return;
        }
        setSelectedRange(range);
      }}
      onPointerCancel={() => {
        drag.current = undefined;
        setHighlight([]);
      }}
      onDoubleClick={event => {
        const hit = caretAt(event);
        if (hit) startManual(hit.paragraph);
      }}>
      {visibleHighlight.map((rect, index) => <span key={index} className="office-page__selection" style={{
        left: `${rect.left / slideSize.width * 100}%`, top: `${rect.top / slideSize.height * 100}%`,
        width: `${rect.width / slideSize.width * 100}%`, height: `${rect.height / slideSize.height * 100}%`,
      }} />)}
    </div>}
    {slideSize && frame.current && !manual && <FileSelectionFeedback surface={surface} edit={edit} frame={frame.current}
      resolveSelection={resolve} selectedRange={selectedRange} onClearSelection={clearSelection} onManualEdit={edit.replaceSlideText ? selection => {
        if (selection.kind !== "slide") return;
        for (const [paragraph, item] of paragraphs.current) {
          if (item.part === selection.part && item.paragraph === selection.paragraph) {
            startManual(paragraph, selection);
            break;
          }
        }
      } : undefined} />}
    {slideSize && manual && edit.active && frame.current && edit.replaceSlideText &&
      <SlideTextEditor frame={frame.current} target={manual} key={manual.selection.paragraph}
        save={edit.replaceSlideText} close={closeManual} />}
  </>;
}
