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

  result = result.replace(/\\\[([\s\S]*?)\\\]/g, (_, content: string) => `$$${content}$$`);
  result = result.replace(/\\\(([\s\S]*?)\\\)/g, (_, content: string) => `$${content}$`);

  return protectTableFormulas(result);
}

// GFM treats an unescaped absolute-value delimiter as a new cell. Only
// repair a row when we can restore exactly the declared column count.
function protectTableFormulas(source: string): string {
  if (!source.includes("|")) return source;
  const lines = source.split("\n");
  let fence = "", columns = 0;
  const count = (line: string) => line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).length;
  return lines.map((line, index) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      columns = 0;
      return line;
    }
    if (fence || !line.includes("|")) { columns = 0; return line; }
    if (index > 0 && /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/.test(line)) {
      columns = count(lines[index - 1]) === count(line) ? count(line) : 0;
      return line;
    }
    if (!columns || count(line) <= columns || line.length > 16384) return line;
    const fixed = line.replace(/([−+×÷=*/-]\s*)\|([^|\n]{1,128})\|(?=\s*(?:[|+−×÷=*/-]|$))/gu,
      (_, before: string, value: string) => before + "\\|" + value + "\\|");
    return count(fixed) === columns ? fixed : line;
  }).join("\n");
}
