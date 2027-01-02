import { newQuickJSWASMModuleFromVariant, type QuickJSContext } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import dom from "linkedom/worker?raw";
import setup from "./guest.js?raw";
import prelude from "./prelude.js?raw";

// No browser objects, network primitives, callbacks or message ports are installed in the VM.
// JSON is the only boundary. The parent separately validates the VM's untrusted output.
let vm: QuickJSContext;
let deadline = 0;
function evaluate(source: string) {
  const result = vm.evalCode(source);
  if (result.error) {
    const error = vm.dump(result.error);
    result.error.dispose();
    throw Error(String(error?.message || "脚本无法运行").slice(0, 240));
  }
  try {
    return vm.typeof(result.value) === "string" ? vm.getString(result.value) : "";
  } finally {
    result.value.dispose();
  }
}
const literal = (data: unknown) => "JSON.parse(" + JSON.stringify(JSON.stringify(data)) + ")";

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "init") {
      const engine = await newQuickJSWASMModuleFromVariant(variant);
      vm = engine.newContext();
      vm.runtime.setMemoryLimit(48 * 1024 * 1024);
      vm.runtime.setMaxStackSize(1024 * 1024);
      vm.runtime.setInterruptHandler(() => performance.now() > deadline);
      deadline = performance.now() + 2400;
      const end = dom.lastIndexOf("export {");
      if (end < 0) throw Error("缺少离线 DOM");
      evaluate(prelude + "void 0");
      evaluate(
        "globalThis.dom=(()=>{" +
          dom.slice(0, end) +
          "\nreturn {parseHTML,Event:GlobalEvent,HTMLCanvasElement,HTMLSelectElement};})();void 0",
      );
      evaluate("(" + setup.trim().replace(/;$/, "") + ")(" + literal(data) + ");void 0");
      data = { type: "ready" };
    } else deadline = performance.now() + 300;
    const pending = vm.runtime.executePendingJobs(64);
    if (pending.error) {
      pending.error.dispose();
      throw Error("异步任务执行失败");
    }
    const result = evaluate("__frame(" + literal(data) + ")");
    if (result.length > 2_000_000) throw Error("画面数据过大");
    const frame = JSON.parse(result);
    if (vm.runtime.hasPendingJob()) frame.next = 32;
    self.postMessage({ frame });
  } catch (e) {
    self.postMessage({ error: String(e).slice(0, 256) });
  }
};
