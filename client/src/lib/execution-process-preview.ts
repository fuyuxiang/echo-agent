/** A stable heading from the beginning of actual public progress. */
export function progressStageTitle(text: string): string {
  const plain = plainProgressText(readableProse(text));
  const firstSentence = plain.match(/^[^。！？!?\n]+/)?.[0]?.trim() ?? "";
  const characters = Array.from(firstSentence);
  return characters.slice(0, 48).join("") + (characters.length > 48 ? "…" : "");
}

function plainProgressText(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+)/gm, "")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Read only prose outside fenced code blocks for the stage heading. */
function readableProse(text: string): string {
  let prose = "";
  let cursor = 0;
  let fence: { marker: string; length: number } | undefined;
  const append = (value: string) => {
    prose += value.slice(0, 2_048 - prose.length);
  };
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
    const marker = match[1][0];
    if (!fence) {
      // A backtick fence's info string cannot itself contain backticks.
      if (marker === "`" && match[2].includes("`")) continue;
      append(text.slice(cursor, match.index));
      append("\n\n");
      fence = { marker, length: match[1].length };
    } else if (marker === fence.marker && match[1].length >= fence.length && !match[2].trim()) {
      fence = undefined;
      cursor = match.index + match[0].length;
    }
  }
  if (!fence) append(text.slice(cursor));
  return prose;
}
