// Only create inert, allowlisted nodes in the scriptless frame. Never parse guest HTML here.
const html = new Set(
  "div span p h1 h2 h3 h4 h5 h6 button input label select option optgroup textarea table thead tbody tr th td tfoot caption ul ol li b i strong em u s pre code small sub sup section aside main article header footer nav fieldset legend output progress meter br hr details summary canvas style time figure figcaption dl dt dd mark blockquote".split(
    " ",
  ),
);
const svg = new Set(
  "svg g rect circle ellipse path line polyline polygon text tspan title defs linearGradient radialGradient stop clipPath".split(
    " ",
  ),
);
const attr =
  /^(?:id|class|title|lang|dir|role|aria-[\w-]+|data-[\w-]+|hidden|disabled|checked|selected|readonly|multiple|value|min|max|step|rows|cols|colspan|rowspan|placeholder|for|name|open|type|style|width|height|viewBox|preserveAspectRatio|cx|cy|r|rx|ry|x|y|x1|x2|y1|y2|d|points|fill|fill-opacity|stroke|stroke-linecap|stroke-dasharray|stroke-dashoffset|stroke-width|transform|opacity|text-anchor|font-size|font-weight|offset|stop-color)$/i;
const inputType =
  /^(?:number|range|text|radio|checkbox|color|date|time|button|search|month|datetime-local)$/i;
const styles = (css: string) => (/@import|url\s*\(|image-set|\\|expression\s*\(/i.test(css) ? "" : css);
const methods = new Set(
  "beginPath closePath moveTo lineTo arc ellipse quadraticCurveTo bezierCurveTo fill stroke rect fillRect strokeRect clearRect fillText strokeText save restore scale rotate translate setTransform resetTransform".split(
    " ",
  ),
);
const properties = new Set(
  "fillStyle strokeStyle font textAlign textBaseline lineWidth lineCap lineJoin globalAlpha".split(" "),
);
type ElementData = {
  id: number;
  tag: string;
  attrs: [string, string][];
  children: (ElementData | string)[];
  ops?: unknown[][];
  value?: string;
  checked?: boolean;
};
function paint(canvas: HTMLCanvasElement, ops: unknown[][]) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  canvas.width = canvas.width;
  for (const [key, ...args] of ops.slice(-5000)) {
    if (
      typeof key !== "string" ||
      args.length > 8 ||
      !args.every(
        (v) =>
          typeof v === "boolean" ||
          (typeof v === "string" && v.length < 1024) ||
          (typeof v === "number" && Math.abs(v) < 1e6),
      )
    )
      continue;
    if (methods.has(key)) Reflect.apply(Reflect.get(ctx, key), ctx, args);
    if (properties.has(key)) Reflect.set(ctx, key, args[0]);
  }
}

export function mirror(doc: Document, root: Element, tree: ElementData) {
  let count = 0,
    canvasCount = 0;
  function render(parent: Element, data: ElementData | string, i: number, depth: number) {
    if (depth > 52 || ++count > 8000) throw Error("画面过大");
    let current = parent.childNodes[i];
    if (typeof data === "string") {
      if (current?.nodeType === 3) {
        if (current.nodeValue !== data) current.nodeValue = data;
      } else {
        const text = doc.createTextNode(data);
        if (current) current.replaceWith(text);
        else parent.append(text);
      }
      return;
    }
    const { tag, attrs, children, id } = data;
    if (tag === "canvas" && ++canvasCount > 8) throw Error("画布数量过多");
    const name = svg.has(tag) || html.has(tag) ? tag : "div";
    if (!Number.isSafeInteger(id)) throw Error("无效节点");
    const fresh =
      current?.nodeType !== 1 ||
      (current as Element).localName !== name ||
      (current as Element).getAttribute("data-echo-node") !== String(id);
    if (fresh) {
      const el = svg.has(tag)
        ? doc.createElementNS("http://www.w3.org/2000/svg", name)
        : doc.createElement(name);
      if (current) current.replaceWith(el);
      else parent.append(el);
      current = el;
    }
    const el = current as Element;
    const allowed = new Map([["data-echo-node", String(id)]]);
    for (const [k, v] of attrs) {
      if (typeof k !== "string" || typeof v !== "string" || !attr.test(k) || /^data-echo-node$/i.test(k))
        continue;
      if (k.toLowerCase() === "type" && !inputType.test(v)) continue;
      if (name === "canvas" && /^(width|height)$/i.test(k) && (!/^\d{1,4}$/.test(v) || Number(v) > 2048))
        continue;
      allowed.set(k, /^(style|fill|stroke)$/i.test(k) ? styles(v) : v);
    }
    if (name === "input") allowed.set("autocomplete", "off");
    for (const a of Array.from(el.attributes)) if (!allowed.has(a.name)) el.removeAttribute(a.name);
    for (const [k, v] of allowed) if (el.getAttribute(k) !== v) el.setAttribute(k, v);
    if (name === "style") {
      const css = styles(children.filter((c) => typeof c === "string").join(""));
      if (el.textContent !== css) el.textContent = css;
      return;
    }
    children.forEach((child, j) => render(el, child, j, depth + 1));
    while (el.childNodes.length > children.length) el.lastChild!.remove();
    if (["select", "textarea", "input"].includes(name)) {
      const control = el as HTMLInputElement;
      if (data.value != null && control.value !== String(data.value)) control.value = String(data.value);
      if (typeof data.checked === "boolean") control.checked = data.checked;
    }
    if (name === "canvas" && data.ops) paint(el as HTMLCanvasElement, data.ops);
  }
  render(root, tree, 0, 0);
}
