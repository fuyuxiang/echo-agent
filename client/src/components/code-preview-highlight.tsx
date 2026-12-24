import type { ReactNode } from "react";
import type { RootContent } from "hast";
import { common, createLowlight } from "lowlight";
import clojure from "highlight.js/lib/languages/clojure";
import dart from "highlight.js/lib/languages/dart";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import elixir from "highlight.js/lib/languages/elixir";
import erlang from "highlight.js/lib/languages/erlang";
import gradle from "highlight.js/lib/languages/gradle";
import groovy from "highlight.js/lib/languages/groovy";
import haskell from "highlight.js/lib/languages/haskell";
import ocaml from "highlight.js/lib/languages/ocaml";
import powershell from "highlight.js/lib/languages/powershell";
import protobuf from "highlight.js/lib/languages/protobuf";
import scala from "highlight.js/lib/languages/scala";

const highlighter = createLowlight({
  ...common,
  clojure, dart, dockerfile, elixir, erlang, gradle, groovy, haskell, ocaml, powershell, protobuf, scala,
});
highlighter.registerAlias("xml", ["vue", "svelte", "astro"]);

// Bound the work on the UI thread and keep the full preview text available.
const MAX_HIGHLIGHT_CHARS = 128 * 1024;

function renderTokens(nodes: readonly RootContent[]): ReactNode[] {
  return nodes.map((node, index) => {
    if (node.type === "text") return node.value;
    if (node.type !== "element") return null;
    const classes = node.properties.className;
    return <span key={index} className={Array.isArray(classes) ? classes.join(" ") : undefined}>
      {renderTokens(node.children)}
    </span>;
  });
}

export function highlightPreviewCode(language: string, content: string): ReactNode {
  if (!content || language === "text" || content.length > MAX_HIGHLIGHT_CHARS || !highlighter.registered(language)) return content;
  try {
    return renderTokens(highlighter.highlight(language, content).children);
  } catch {
    return content;
  }
}
