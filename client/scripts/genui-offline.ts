import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { Plugin } from "vite";

const domId = "virtual:echo-genui-dom";

// LinkeDOM's published worker.js contains its own frozen dependency tree.
// Bundle the ESM entry instead, and evaluate the resulting text only inside QuickJS.
async function buildDom(root: string) {
  const resolve = createRequire(path.join(root, "package.json")).resolve;
  const linkedom = path.dirname(resolve("linkedom/package.json"));
  const { outputFiles, metafile } = await build({
    absWorkingDir: root,
    stdin: {
      contents: `import { parseHTML, Event, HTMLCanvasElement, HTMLSelectElement } from "linkedom";
        globalThis.dom = { parseHTML, Event, HTMLCanvasElement, HTMLSelectElement };`,
      resolveDir: root,
    },
    // Never include the optional native canvas dependency in the guest.
    alias: { canvas: path.join(linkedom, "commonjs/canvas-shim.cjs") },
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2021",
    minify: true,
    write: false,
    metafile: true,
  });

  // Inspect actual inputs, including nested copies, independently of pnpm's store layout.
  const inputs = Object.keys(metafile.inputs);
  const packages = new Set(inputs.flatMap((file) => {
    const match = file.match(/^(.*\bnode_modules\/domutils)\//);
    return match ? [match[1]] : [];
  }));
  if (!packages.size || inputs.some((file) => file.endsWith("/linkedom/worker.js"))) {
    throw Error("GenUI requires the LinkeDOM source dependency graph");
  }
  for (const dir of Array.from(packages)) {
    const { version } = JSON.parse(await readFile(path.resolve(root, dir, "package.json"), "utf8"));
    const [major, minor] = version.split(".").map(Number);
    if (!(major > 4 || (major === 4 && minor >= 1))) {
      throw Error(`GenUI requires domutils >= 4.1.0, found ${version}`);
    }
  }
  return outputFiles[0].text;
}

// Vite uses separate plugin containers for development and production workers.
// Share one immutable guest program with both containers and the offline exporter.
export function genuiBundles(root: string) {
  let program: Promise<string> | undefined;
  const dom = () => (program ??= buildDom(root));
  const domPlugin = (): Plugin => ({
    name: "echo-genui-dom",
    resolveId(id) {
      if (id === domId) return "\0" + id;
    },
    async load(id) {
      if (id === "\0" + domId) return "export default " + JSON.stringify(await dom());
    },
  });
  return { domPlugin, offlineBundle: async () => offlineBundle(root, await dom()) };
}

// Produce a lazy offline bundle using exactly the same renderer and VM as the webview.
// Guest code is never concatenated into the executable part of an export.
async function offlineBundle(root: string, dom: string) {
  const compile = (entry: string) =>
    build({
      entryPoints: [path.join(root, "src/components/genui", entry)],
      bundle: true,
      write: false,
      outfile: "offline.js",
      target: "es2021",
      format: "iife",
      minify: true,
      platform: "browser",
      external: ["module"],
      define: { "process.env.NODE_ENV": '"production"' },
      plugins: [
        {
          name: "genui-offline",
          setup(builder) {
            builder.onResolve({ filter: /^virtual:echo-genui-dom$/ }, () => ({ path: domId, namespace: "dom" }));
            builder.onLoad({ filter: /.*/, namespace: "dom" }, () => ({ contents: dom, loader: "text" }));
            builder.onResolve({ filter: /\?raw$/ }, ({ path: p, resolveDir }) => ({
              path: path.resolve(resolveDir, p.slice(0, -4)),
              namespace: "raw",
            }));
            builder.onLoad({ filter: /.*/, namespace: "raw" }, async ({ path: file }) => ({
              contents: await readFile(file, "utf8"),
              loader: "text",
            }));
          },
        },
      ],
    });
  const [shell, worker] = await Promise.all([compile("standalone.tsx"), compile("guest.worker.ts")]);
  const js = shell.outputFiles.find((f) => f.path.endsWith(".js"))!.text;
  const css = shell.outputFiles.find((f) => f.path.endsWith(".css"))!.text;
  return (
    "export const shell=" +
    JSON.stringify(js) +
    ",css=" +
    JSON.stringify(css) +
    ",worker=" +
    JSON.stringify(worker.outputFiles[0].text)
  );
}
