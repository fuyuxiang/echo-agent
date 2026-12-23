import { SKIP, visit } from "unist-util-visit";
import type { Root, Element } from "hast";

/** Mark inline code outside links so an anchor remains the only click target. */
export function rehypeInlineCode() {
  return (root: Root) => {
    visit(root, "element", (node: Element, _index, parent) => {
      if (node.tagName === "a") return SKIP;
      if (node.tagName !== "code") return;
      const isCodeBlock =
        parent &&
        parent.type === "element" &&
        (parent as Element).tagName === "pre";
      const data = (node.data ??= {}) as { inline?: boolean; rawCode?: string };
      data.inline = !isCodeBlock;
      if (!isCodeBlock) data.rawCode = node.children.flatMap(child => child.type === "text" ? [child.value] : []).join("");
    });
  };
}
