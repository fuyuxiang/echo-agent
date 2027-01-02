import { expect, it } from "vitest";
import ts from "typescript";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import dom from "virtual:echo-genui-dom";
import { worker } from "virtual:echo-genui-offline";
import prelude from "../src/components/genui/prelude.js?raw";

it("embeds the same DOM program in the standalone worker as in the app", () => {
  // Compare the decoded literal, independent of the minifier's quoting and escapes.
  const source = ts.createSourceFile("worker.js", worker, ts.ScriptTarget.ESNext);
  const containsProgram = (node) =>
    (ts.isStringLiteralLike(node) && node.text === dom) || ts.forEachChild(node, containsProgram);
  expect(containsProgram(source)).toBe(true);
});

it("runs the bundled parser and selectors entirely inside QuickJS", async () => {
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  const vm = engine.newContext();
  try {
    const result = vm.unwrapResult(vm.evalCode(`${prelude}\n${dom}\n
      const {document} = dom.parseHTML('<html><body><section><p>A &amp; B</p></section></body></html>');
      document.querySelector("section > p").textContent;
    `));
    try {
      expect(vm.getString(result)).toBe("A & B");
    } finally {
      result.dispose();
    }
  } finally {
    vm.dispose();
  }
});
