import { Marked } from "marked";

const environmentVariable = /^\$(?:[A-Z_][A-Z0-9_]+(?!\w)|\{[A-Za-z_]\w*\})/;

// Protect mathematical source before Markdown consumes HTML-looking terms or
// backslash escapes. These tokens preserve text; Office does not render TeX.
const markdownLexer = new Marked({ gfm: true, extensions: [
  {
    name: "math_source", level: "block",
    start(source) { return source.search(/^ {0,3}(?:\${2,}|\\\[)[ \t]*(?:\r?\n|$)/m); },
    tokenizer(source) {
      const opening = /^ {0,3}(\${2,}|\\\[)[ \t]*\r?\n/.exec(source);
      if (!opening) return;
      const remainder = source.slice(opening[0].length);
      const delimiter = opening[1] === "\\[" ? "\\]" : opening[1];
      for (const closing of remainder.matchAll(/^ {0,3}(\${2,}|\\\])[ \t]*(?:\r?\n|$)/gm)) {
        if (closing[1] !== delimiter) continue;
        const raw = source.slice(0, opening[0].length + closing.index + closing[0].length);
        return { type: "math_source", raw, text: raw };
      }
    },
  },
  {
    name: "math_source", level: "inline",
    start(source) {
      const positions = [source.indexOf("$"), source.search(/\\(?:\(|\[)/)].filter((index) => index >= 0);
      return positions.length ? Math.min(...positions) : -1;
    },
    tokenizer(source) {
      const bracket = /^\\(?:\(|\[)/.exec(source)?.[0];
      if (bracket) {
        const closing = source.indexOf(bracket === "\\(" ? "\\)" : "\\]", bracket.length);
        if (closing < 0) return;
        const raw = source.slice(0, closing + 2);
        return { type: "math_source", raw, text: raw };
      }
      const opening = /^\$+/.exec(source)?.[0];
      if (!opening) return;
      const startsWithAmount = opening === "$" && /^\$\d/.test(source);
      const variable = opening === "$" ? /^\$(?:[a-z_]\w*|\{[a-z_]\w*\})/i.exec(source)?.[0] : undefined;
      for (let index = opening.length; index < source.length; index++) {
        if (source[index] === "`" && source[index - 1] !== "\\") {
          const ticks = /^`+/.exec(source.slice(index))![0];
          const rest = source.slice(index + ticks.length);
          const end = [...rest.matchAll(/`+/g)].find(run => run[0].length === ticks.length);
          if (end?.index !== undefined) {
            if (rest.slice(0, end.index).includes("$")) return;
            index += ticks.length + end.index + ticks.length - 1;
            continue;
          }
          index += ticks.length - 1;
        }
        if (source[index] !== "$") continue;
        const closing = /^\$+/.exec(source.slice(index))![0];
        let backslashes = 0;
        for (let previous = index - 1; previous >= 0 && source[previous] === "\\"; previous--) backslashes++;
        if (closing === opening && backslashes % 2 === 0
            && source.slice(opening.length, index).trim()) {
          // A dollar sign at the start of another variable, price or formula
          // cannot close an earlier bare variable or price.
          const next = source[index + 1] ?? "";
          const startsAnotherTerm = /[\w\\{]/.test(next) && !/[\w)\]}]/.test(source[index - 1]);
          const adjacentVariables = variable !== undefined && index === variable.length
            && environmentVariable.test(variable) && environmentVariable.test(source.slice(index));
          if (adjacentVariables || (startsWithAmount && /\d/.test(next))
            || ((startsWithAmount || variable) && startsAnotherTerm)) return;
          const raw = source.slice(0, index + closing.length);
          return { type: "math_source", raw, text: raw };
        }
        index += closing.length - 1;
      }
    },
  },
] });
export function lexDocumentMarkdown(markdown: string) {
  return markdownLexer.lexer(markdown);
}
