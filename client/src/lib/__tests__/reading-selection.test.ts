import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installReadingSelection } from "../reading-selection";

describe("reading selection", () => {
  let surface: HTMLParagraphElement;
  let text: Text;
  let stop: () => void;
  const restorers: (() => void)[] = [];

  function replaceMethod(object: object, key: string, value: unknown) {
    const previous = Object.getOwnPropertyDescriptor(object, key);
    Object.defineProperty(object, key, { configurable: true, value });
    restorers.push(() => {
      if (previous) Object.defineProperty(object, key, previous);
      else Reflect.deleteProperty(object, key);
    });
  }

  function mouseDown(target: Element, x: number, detail = 2) {
    return target.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, cancelable: true, detail, clientX: x, clientY: 12,
    }));
  }

  function select(start: number, end: number) {
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(text, start, text, end);
    document.dispatchEvent(new Event("selectionchange"));
    return selection;
  }

  beforeEach(() => {
    surface = document.createElement("p");
    surface.dataset.readingSelection = "";
    text = document.createTextNode("你好\n");
    surface.append(text);
    document.body.append(surface);
    replaceMethod(document, "caretPositionFromPoint", vi.fn(() => ({ offsetNode: text, offset: 2 })));
    replaceMethod(Range.prototype, "getClientRects", vi.fn(() => [{
      left: 10, right: 24, top: 8, bottom: 20, width: 14, height: 12,
    }]));
    stop = installReadingSelection(document);
  });

  afterEach(() => {
    stop();
    surface.remove();
    document.getSelection()?.removeAllRanges();
    restorers.splice(0).reverse().forEach(restore => restore());
  });

  it("blocks a double-click in prose padding and allows ordinary pointer actions", () => {
    expect(mouseDown(surface, 70)).toBe(false);
    expect(mouseDown(surface, 70, 1)).toBe(true);
    expect(mouseDown(surface, 18)).toBe(true);
    const input = document.createElement("textarea");
    surface.append(input);
    expect(mouseDown(input, 70)).toBe(true);
  });

  it("clears a line-break-only double-click range and preserves real text", () => {
    mouseDown(surface, 18);
    expect(select(0, 2).toString()).toBe("你好");
    expect(select(2, 3).isCollapsed).toBe(true);
  });

  it("leaves whitespace selection after an ordinary drag or keyboard action alone", () => {
    mouseDown(surface, 18, 1);
    expect(select(2, 3).toString()).toBe("\n");
    mouseDown(surface, 18);
    surface.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "a", metaKey: true }));
    expect(select(2, 3).toString()).toBe("\n");
  });
});
