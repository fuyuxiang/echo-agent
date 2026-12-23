/**
 * rehype-find-highlight —— 在 markdown 渲染前的 hast 树上把命中关键词的文本切片包成 `<mark>`。
 *
 * 命中处输出 `<mark class="find-hit">`。激活态由 ChatView 按最终 DOM 顺序统一管理。
 * 该插件由 Markdown 组件在 rehype 流水线中按需注入(query 为空时短路)。
 *
 * 为何走 rehype 而不是 react-markdown 组件覆盖:react-markdown 的文本节点无法被组件化,
 * 只能通过包装父节点再 walk children 重组。rehype 直接改 hast,渲染阶段无需做额外处理。
 */
import { SKIP, visit, type VisitorResult } from "unist-util-visit";
import type { Element, Root, RootContent, Text } from "hast";
import { createTextHighlighter } from "@/lib/extract-text";

interface Options {
  /** 当前查询关键词(已 trim)。空字符串表示关闭高亮。 */
  query: string;
}

function visitFindText(root: Root, callback: (node: Text, index: number, parent: Element) => VisitorResult) {
  visit(root, ["element", "text"], (node, index, parent) => {
    if (node.type === "element") {
      const classNames = node.properties.className;
      // The accessible KaTeX copy and graphical code previews have separate
      // renderers. Search the visible KaTeX text and ordinary code instead.
      if (Array.isArray(classNames) && classNames.includes("katex-mathml")
        || node.tagName === "pre" && ["mermaid", "latex"].includes(String((node.data as { language?: string } | undefined)?.language))) return SKIP;
      return;
    }
    if (node.type === "text" && typeof index === "number" && parent?.type === "element") {
      return callback(node, index, parent);
    }
  });
}

export function markdownFindTextNodes(root: Root): string[] {
  const result: string[] = [];
  visitFindText(root, node => { result.push(node.value); });
  return result;
}

type Transformer = (root: Root) => void;

export const rehypeFindHighlight =
  (options: Options): Transformer =>
  (root) => {
    const { query } = options;
    if (!query) return;
    const highlight = createTextHighlighter(query);
    visitFindText(root, (node, index, parent) => {
      const segments = highlight(node.value);
      if (!segments.some(segment => segment.hit)) return;
      const replacements: RootContent[] = segments.map(({ text, hit }) => hit
        ? {
          type: "element",
          tagName: "mark",
          properties: { className: ["find-hit"] },
          children: [{ type: "text", value: text }],
        } : { type: "text", value: text });
      const parentEl = parent as Element & { children: RootContent[] };
      parentEl.children.splice(index, 1, ...replacements);
      return [SKIP, index + replacements.length];
    });
  };
