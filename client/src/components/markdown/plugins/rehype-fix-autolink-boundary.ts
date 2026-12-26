import { visit } from "unist-util-visit";
import type { Root, Element, ElementContent, Parents } from "hast";

function extractTextContent(node: Element): string {
  const parts: string[] = [];
  const collect = (n: ElementContent) => {
    if (n.type === "text") parts.push(n.value);
    else if (n.type === "element" && n.children) n.children.forEach(collect);
  };
  node.children.forEach(collect);
  return parts.join("");
}

function hasNonASCII(text: string) {
  return /[^\x00-\x7F]/.test(text);
}

function shouldSplitUrl(
  href: string,
  linkText: string,
): { correctUrl: string; extraText: string } | null {
  if (/%[\da-f]{2}/i.test(linkText)) {
    const extraText = linkText.match(/[^\x00-\x7F]+$/u)?.[0];
    if (!extraText) return null;
    try {
      const encodedSuffix = encodeURI(extraText);
      // Preserve authored percent escapes and strip only the appended prose.
      if (href.endsWith(encodedSuffix)) return { correctUrl: href.slice(0, -encodedSuffix.length), extraText };
    } catch {
      // An unpaired UTF-16 surrogate cannot be encoded as a URI.
    }
    return null;
  }
  let decodedHref = href;
  try {
    decodedHref = decodeURIComponent(href);
  } catch {
    decodedHref = href;
  }
  if (!hasNonASCII(decodedHref) && !hasNonASCII(linkText)) return null;

  const urlMatch = decodedHref.match(/^([a-z]+:\/\/[^/\s]+)(\/[^\s]*)?$/i);
  if (!urlMatch) return null;

  const baseUrl = urlMatch[1];
  const pathPart = urlMatch[2] || "";

  if (hasNonASCII(baseUrl)) {
    const cleanBaseUrl = baseUrl.replace(/[^\x00-\x7F]+$/, "");
    const extraText = baseUrl.slice(cleanBaseUrl.length) + pathPart;
    const extra =
      linkText === decodedHref || linkText.startsWith(decodedHref)
        ? extraText + linkText.slice(decodedHref.length)
        : extraText;
    try {
      return { correctUrl: encodeURI(cleanBaseUrl), extraText: extra };
    } catch {
      return { correctUrl: cleanBaseUrl, extraText: extra };
    }
  }

  if (hasNonASCII(pathPart)) {
    const cleanPath = pathPart.replace(/[^\x00-\x7F]+$/, "");
    const extraFromPath = pathPart.slice(cleanPath.length);
    if (!extraFromPath) {
      // path itself is non-ASCII but fully part of the URL — leave alone
    } else {
      const correctUrl = baseUrl + cleanPath;
      const extra =
        linkText === decodedHref || linkText.startsWith(decodedHref)
          ? extraFromPath + linkText.slice(decodedHref.length)
          : extraFromPath;
      try {
        return { correctUrl: encodeURI(correctUrl), extraText: extra };
      } catch {
        return { correctUrl, extraText: extra };
      }
    }
  }

  if (linkText.length > decodedHref.length && linkText.startsWith(decodedHref)) {
    const extraText = linkText.slice(decodedHref.length);
    if (hasNonASCII(extraText)) return { correctUrl: href, extraText };
  }

  return null;
}

/**
 * Fix CJK / non-ASCII characters glued to autolinked URLs by splitting them
 * out of the <a> into a following text node.
 */
export function rehypeFixAutolinkBoundary() {
  return (tree: Root, file: { toString: () => string }) => {
    const source = String(file);
    visit(tree, "element", (node: Element, index, parent) => {
      if (node.tagName !== "a" || !parent || index === undefined) return;
      const offset = node.position?.start.offset;
      // Authored links, references and angle-bracket links already specify an exact URL.
      if (offset !== undefined && (source[offset] === "[" || source[offset] === "<")) return;
      const href = node.properties?.href;
      if (typeof href !== "string" || !href) return;

      const label = extractTextContent(node);
      const splitResult = shouldSplitUrl(href, label);
      if (!splitResult) return;

      node.properties = { ...node.properties, href: splitResult.correctUrl };
      node.children = [{ type: "text", value: splitResult.correctUrl }];
      (parent as Parents).children.splice(index + 1, 0, {
        type: "text",
        value: splitResult.extraText,
      });
    });
  };
}
