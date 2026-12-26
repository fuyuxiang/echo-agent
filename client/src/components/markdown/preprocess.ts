import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { visit } from "unist-util-visit";

const commonmark = unified().use(remarkParse).use(remarkGfm);

const MAX_REPEAT = 200;

/**
 * Normalize model output before markdown parse:
 * - Cap pathological repeated characters (streaming / model glitches)
 * - Convert LaTeX delimiters \[ \] / \( \) into remark-math $$ / $
 */
export function preprocessMarkdown(source: string): string {
  let result = source;

  result = result.replace(/(.)\1{200,}/g, (match, char: string) => {
    return `${char.repeat(MAX_REPEAT)}…[${match.length - MAX_REPEAT} chars omitted]`;
  });

  return protectTableFormulas(normalizeMath(result));
}

function normalizeMath(source: string): string {
  if (!source.includes("\\[") && !source.includes("\\(")) return source;
  const literalRanges: Array<{ start: number; end: number; kind: "literal" | "inline-code" | "bare-link" }> = [];
  visit(commonmark.parse(source), ["code", "inlineCode", "link", "linkReference", "definition", "image", "imageReference"], node => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    // An authored link label can contain math. Its destination and title are literal.
    const authoredLink = source[start] === "[" || source[start] === "<";
    const labelEnd = (node.type === "link" || node.type === "linkReference") && source[start] === "["
      ? node.children[node.children.length - 1]?.position?.end.offset : undefined;
    const kind = node.type === "inlineCode" ? "inline-code"
      : node.type === "link" && !authoredLink ? "bare-link" : "literal";
    literalRanges.push({ start: labelEnd ?? start, end, kind });
  });
  literalRanges.sort((a, b) => a.start - b.start);
  const hardRanges = literalRanges.filter(range => range.kind === "literal");
  let literalIndex = 0;
  let hardIndex = 0;
  let outputOffset = 0;
  let open: { offset: number; close: string; marker: string } | undefined;
  const parts: string[] = [];
  for (const match of source.matchAll(/(?<!\\)((?:\\\\)*)\\([\[\]()])/g)) {
    if (match.index === undefined) continue;
    const offset = match.index + match[1].length;
    const delimiter = match[2];
    while (literalIndex < literalRanges.length && literalRanges[literalIndex].end <= offset) ++literalIndex;
    const literal = literalRanges[literalIndex];
    if (literal && literal.start < offset + 2) {
      // GFM can consume the backslash at the end of a URL inside TeX text.
      // Let a formula opened before the URL close at that token's boundary.
      const closesFormula = literal.kind === "bare-link" && open && open.offset < literal.start
        && delimiter === open.close && offset + 2 >= literal.end;
      if (!closesFormula) continue;
    }
    if (delimiter === "[" || delimiter === "(") {
      open = { offset, close: delimiter === "[" ? "]" : ")", marker: delimiter === "[" ? "$$" : "$" };
      continue;
    }
    if (!open || delimiter !== open.close) continue;
    while (hardIndex < hardRanges.length && hardRanges[hardIndex].end <= open.offset) ++hardIndex;
    const hard = hardRanges[hardIndex];
    // TeX text can contain paired backticks that look like inline Markdown code.
    // Code blocks and authored link destinations are real boundaries.
    if (!hard || hard.start >= offset + 2) {
      parts.push(source.slice(outputOffset, open.offset), open.marker, source.slice(open.offset + 2, offset), open.marker);
      outputOffset = offset + 2;
    }
    open = undefined;
  }
  parts.push(source.slice(outputOffset));
  return parts.join("");
}

// GFM treats an unescaped absolute-value delimiter as a new cell. Only
// repair a row when we can restore exactly the declared column count.
function protectTableFormulas(source: string): string {
  if (!source.includes("|")) return source;
  const lines = source.split("\n");
  const isDelimiter = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
  if (!lines.some(line => isDelimiter.test(line))) return source;
  const codeLines = new Set<number>();
  visit(commonmark.parse(source), "code", node => {
    if (!node.position) return;
    for (let line = node.position.start.line; line <= node.position.end.line; ++line) codeLines.add(line);
  });
  let columns = 0;
  const count = (line: string) => line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).length;
  return lines.map((line, index) => {
    if (codeLines.has(index + 1) || !line.includes("|")) { columns = 0; return line; }
    if (index > 0 && isDelimiter.test(line)) {
      columns = !codeLines.has(index) && count(lines[index - 1]) === count(line) ? count(line) : 0;
      return line;
    }
    if (!columns || count(line) <= columns || line.length > 16384) return line;
    const fixed = line.replace(/([−+×÷=*/-]\s*)\|([^|\n]{1,128})\|(?=\s*(?:[|+−×÷=*/-]|$))/gu,
      (_, before: string, value: string) => before + "\\|" + value + "\\|");
    return count(fixed) === columns ? fixed : line;
  }).join("\n");
}
