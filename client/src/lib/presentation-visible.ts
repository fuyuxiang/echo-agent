import { xmlNodes } from "./office-preview";

/** Keep the renderer's source index separate from the visible page number.
 * Never enumerate orphaned slide files when relationships are missing. */
export function visiblePresentation(read: (path: string) => Document | null) {
  const presentation = read("ppt/presentation.xml");
  const list = presentation && xmlNodes(presentation, "sldIdLst")[0];
  const rels = read("ppt/_rels/presentation.xml.rels");
  if (!list || !rels) throw new Error("无法核对幻灯片关系");
  const targets = new Map(xmlNodes(rels, "Relationship")
    .filter(r => !/^external$/i.test(r.getAttribute("TargetMode") ?? ""))
    .map(r => [r.getAttribute("Id"), r.getAttribute("Target")]));
  const order = xmlNodes(list, "sldId");
  if (!order.length || order.length > 300) throw new Error("演示文稿为空或超过 300 页预览上限");
  const pages = order.flatMap((node, index) => {
    const id = Array.from(node.attributes).find(a => a.localName === "id" && a.prefix)?.value;
    const target = id && targets.get(id);
    if (!target || !/^(?:\/ppt\/)?slides\/[^/]+\.xml$/.test(target)) throw new Error("无法核对幻灯片关系");
    const name = target.startsWith("/") ? target.slice(1) : "ppt/" + target;
    const xml = read(name);
    if (!xml || xml.documentElement.localName !== "sld") throw new Error("幻灯片内容缺失");
    if (/^(0|false|off)$/i.test(xml.documentElement.getAttribute("show")?.trim() ?? "")) return [];
    const hidden = xmlNodes(xml, "cNvPr").filter(n => /^(1|true|on)$/i.test(n.getAttribute("hidden")?.trim() ?? ""))
      .map(n => n.parentElement?.parentElement).filter((n): n is HTMLElement => !!n);
    // Keep paragraph positions for the package editor, but redact the text.
    for (const shape of hidden) for (const t of xmlNodes(shape, "t")) t.textContent = "";
    const lines = xmlNodes(xml, "p").map(p => xmlNodes(p, "t").map(t => t.textContent ?? "").join("")).filter(Boolean);
    return [{ index, name, xml, lines, hidden }];
  });
  if (!pages.length) throw new Error("没有可见幻灯片");
  return { presentation, pages, count: order.length };
}
