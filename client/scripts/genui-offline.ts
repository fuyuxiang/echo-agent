import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

// Produce a lazy offline bundle using exactly the same renderer and VM as the webview.
// Guest code is never concatenated into the executable part of an export.
export async function offlineBundle(root: string) {
  const resolve = createRequire(path.join(root, "package.json")).resolve;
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
            builder.onResolve({ filter: /\?raw$/ }, ({ path: p, resolveDir }) => ({
              path: p.startsWith(".")
                ? path.resolve(resolveDir, p.slice(0, -4))
                : path.join(path.dirname(resolve("linkedom/package.json")), "worker.js"),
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
