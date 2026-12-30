const readingSurface = "[data-reading-selection]";
const nativeInteraction = `a, button, input, textarea, select, summary, [contenteditable],
  [role="button"], [role="link"], pre, code, img, svg, math`;

function hitsText(doc: Document, surface: Element, x: number, y: number): boolean {
  const caret = doc.caretPositionFromPoint?.(x, y);
  const range = caret ? null : doc.caretRangeFromPoint?.(x, y);
  const node = caret?.offsetNode ?? range?.startContainer;
  const offset = caret?.offset ?? range?.startOffset;
  if (node?.nodeType !== Node.TEXT_NODE || offset === undefined || !surface.contains(node)) return false;

  // A caret can snap to nearby text even when the pointer is over padding.
  // Check both characters adjacent to it, including at a soft line break.
  const text = node as Text;
  const glyph = doc.createRange();
  return [offset - 1, offset].some(start => {
    if (start < 0 || start >= text.length) return false;
    glyph.setStart(text, start);
    glyph.setEnd(text, start + 1);
    return Array.from(glyph.getClientRects()).some(rect => rect.width > 0 && rect.height > 0 &&
      x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
  });
}

/** Preserve word and drag selection in reading panes while excluding empty double-click ranges. */
export function installReadingSelection(doc: Document = document): () => void {
  const win = doc.defaultView;
  if (!win) return () => {};
  let pending: { surface: Element; expires: number } | null = null;
  let frame = 0;

  const clearEmptyRange = () => {
    if (!pending || win.performance.now() > pending.expires) return;
    const selection = doc.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
    const range = selection.getRangeAt(0);
    if (!pending.surface.contains(range.startContainer) && !pending.surface.contains(range.endContainer)) return;
    if (selection.toString().trim()) return;
    pending = null;
    selection.removeAllRanges();
  };

  const reset = () => {
    pending = null;
    win.cancelAnimationFrame(frame);
  };

  const onMouseDown = (event: MouseEvent) => {
    reset();
    if (event.defaultPrevented || event.button !== 0 || event.detail !== 2 || !(event.target instanceof Element)) return;
    const surface = event.target.closest(readingSurface);
    if (!surface || event.target.closest(nativeInteraction)) return;

    const canHitTest = typeof doc.caretPositionFromPoint === "function" || typeof doc.caretRangeFromPoint === "function";
    if (canHitTest && !hitsText(doc, surface, event.clientX, event.clientY)) {
      event.preventDefault();
    }
    // WebKit can choose a paragraph boundary even over the last printed glyph.
    // Inspect the new native selection after the second mouse-down default action.
    pending = { surface, expires: win.performance.now() + 500 };
    frame = win.requestAnimationFrame(clearEmptyRange);
  };

  doc.addEventListener("mousedown", onMouseDown, true);
  doc.addEventListener("keydown", reset, true);
  doc.addEventListener("selectionchange", clearEmptyRange);
  return () => {
    reset();
    doc.removeEventListener("mousedown", onMouseDown, true);
    doc.removeEventListener("keydown", reset, true);
    doc.removeEventListener("selectionchange", clearEmptyRange);
  };
}
