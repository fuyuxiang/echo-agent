import type { SlidePreviewSelection } from "./file-preview-edit";
import type { SlideText } from "./office-preview";

const DRAWING = new Set([
  "http://schemas.openxmlformats.org/drawingml/2006/main",
  "http://purl.oclc.org/ooxml/drawingml/main",
]);
const PRESENTATION = new Set([
  "http://schemas.openxmlformats.org/presentationml/2006/main",
  "http://purl.oclc.org/ooxml/presentationml/main",
]);
const drawing = (node: Element) => DRAWING.has(node.namespaceURI ?? "");
const presentation = (node: Element) => PRESENTATION.has(node.namespaceURI ?? "");
const childrenNamed = (element: Element, name: string, belongs: (node: Element) => boolean) =>
  Array.from(element.children).filter(child => child.localName === name && belongs(child));
const descendantsNamed = (element: Element | Document, name: string, belongs: (node: Element) => boolean) =>
  Array.from(element.getElementsByTagNameNS("*", name)).filter(belongs);
const paragraphKey = (shape: string, cell: string, index: string | number) => `${shape}/${cell}/${index}`;

export function readSlideText(xml: Document, part: string): SlideText[] {
  if (!/^ppt\/slides\/[^/]+\.xml$/.test(part)) return [];
  const shapeCounts = new Map<string, number>();
  for (const properties of descendantsNamed(xml, "cNvPr", presentation)) {
    const id = properties.getAttribute("id");
    if (id) shapeCounts.set(id, (shapeCounts.get(id) ?? 0) + 1);
  }
  const keys = new Map<Element, string>();
  const indexBody = (body: Element, shape: string, cell = "") => {
    childrenNamed(body, "p", drawing).forEach((paragraph, index) => {
      keys.set(paragraph, paragraphKey(shape, cell, index));
    });
  };
  for (const name of ["sp", "graphicFrame"]) {
    for (const shape of descendantsNamed(xml, name, presentation)) {
      const nonvisual = shape.firstElementChild;
      const id = nonvisual && childrenNamed(nonvisual, "cNvPr", presentation)[0]?.getAttribute("id");
      if (!id || shapeCounts.get(id) !== 1) continue;
      if (name === "sp") {
        const body = childrenNamed(shape, "txBody", presentation)[0];
        if (body) indexBody(body, id);
      } else {
        const table = descendantsNamed(shape, "tbl", drawing)[0];
        if (!table) continue;
        childrenNamed(table, "tr", drawing).forEach((row, r) => {
          childrenNamed(row, "tc", drawing).forEach((cell, c) => {
            const body = childrenNamed(cell, "txBody", drawing)[0];
            if (body) indexBody(body, id, `${r},${c}`);
          });
        });
      }
    }
  }
  // The package editor numbers all DrawingML paragraphs, including empty
  // ones and fields, even when the renderer has no selectable text for them.
  return descendantsNamed(xml, "p", drawing).flatMap((node, paragraph) => {
    const children = Array.from(node.children).filter(drawing);
    if (children.some(child => child.localName === "fld")) return [];
    const text = children.map(child => child.localName === "br" ? "\n" : child.localName === "r"
      ? childrenNamed(child, "t", drawing)[0]?.textContent ?? "" : "").join("");
    return text.trim() ? [{ part, paragraph, text, renderKey: keys.get(node) }] : [];
  });
}

const decoration = "[data-slide-decoration],[aria-hidden='true'],defs,style,title,desc";
function renderedText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node.nodeType === Node.ELEMENT_NODE) {
    const element = node as Element;
    if (element.matches(decoration)) return "";
    if (element.localName === "br") return "\n";
  }
  return Array.from(node.childNodes, renderedText).join("");
}

export function bindSlideParagraphs(body: HTMLElement, source: SlideText[]): Map<Element, SlideText> {
  const byKey = new Map(source.filter(item => item.renderKey).map(item => [item.renderKey, item]));
  const paragraphs = new Map<Element, SlideText>();
  for (const element of body.querySelectorAll("[data-pptx-paragraph]")) {
    if (element.closest(decoration)) continue;
    const shape = element.closest("[data-pptx-shape-id]")?.getAttribute("data-pptx-shape-id");
    const cell = element.closest("[data-pptx-cell]")?.getAttribute("data-pptx-cell") ?? "";
    const index = element.getAttribute("data-pptx-paragraph");
    const item = shape && index !== null ? byKey.get(paragraphKey(shape, cell, index)) : undefined;
    if (!item) continue;
    if (renderedText(element) !== item.text && element.localName === "p") {
      const bullet = element.firstElementChild;
      if (bullet?.localName === "span" && (bullet as HTMLElement).style.marginRight) {
        bullet.setAttribute("data-slide-decoration", "");
        if (renderedText(element) !== item.text) bullet.removeAttribute("data-slide-decoration");
      }
    }
    // Refuse to bind slots when fields, list prefixes, or a renderer layout
    // path prevents an exact character-for-character comparison.
    if (renderedText(element) !== item.text) continue;
    element.setAttribute("data-slide-editable", "");
    element.setAttribute("tabindex", "0");
    paragraphs.set(element, item);
  }
  return paragraphs;
}

export function slideParagraphAt(node: Node | null): Element | null {
  const element = node?.nodeType === Node.ELEMENT_NODE ? node as Element : node?.parentElement;
  return element && !element.closest(decoration) ? element.closest("[data-slide-editable]") : null;
}

export function slideSelection(range: Range, paragraphs: Map<Element, SlideText>): SlidePreviewSelection | null {
  const paragraph = slideParagraphAt(range.startContainer);
  if (!paragraph || paragraph !== slideParagraphAt(range.endContainer)) return null;
  const item = paragraphs.get(paragraph);
  if (!item) return null;
  const prefix = paragraph.ownerDocument.createRange();
  prefix.selectNodeContents(paragraph);
  prefix.setEnd(range.startContainer, range.startOffset);
  const from = renderedText(prefix.cloneContents()).length;
  const text = renderedText(range.cloneContents());
  const to = from + text.length;
  return from < to && item.text.slice(from, to) === text
    ? { kind: "slide", part: item.part, paragraph: item.paragraph, from, to, text } : null;
}
