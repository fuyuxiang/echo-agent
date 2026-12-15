import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePath } from "vite";

const viteAssetQuery = /[?&](raw|url|worker|sharedworker)([=&]|$)/;
const sourceDirectory = /^(src|scripts\/fixtures)\//;
const typescriptFile = /\.tsx?$/;
const viteFilePrefix = "/@fs/";

function filesystemPath(file) {
  if (file.startsWith("file://")) return fileURLToPath(file);
  const viteFile = file.startsWith(viteFilePrefix);
  const path = viteFile ? file.slice(viteFilePrefix.length) : file;
  if (process.platform === "win32" && /^\/[a-z]:[/\\]/i.test(path)) return path.slice(1);
  if (isAbsolute(path)) return path;
  return viteFile ? `/${path}` : null;
}

function pathWithin(directory, path) {
  const relativePath = relative(directory, path);
  if (!relativePath || isAbsolute(relativePath)) return null;
  const name = normalizePath(relativePath);
  return name !== ".." && !name.startsWith("../") ? name : null;
}

/** CSS @import reads files outside Vite's load hooks. A physical HEAD snapshot
 * keeps nested styles and assets consistent. HEAD fixtures retain entry order. */
export function createUiReviewBaseline(checkout = process.cwd(), { currentFixtures = false, revision: requestedRevision = "HEAD" } = {}) {
  const requestedRoot = resolve(checkout);
  // Match the native paths Vite resolves against its filesystem allowlist,
  // even when the checkout is opened through a Windows 8.3 alias.
  const root = realpathSync.native(requestedRoot);
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), "echo-ui-review-head-"));
  const rootPrefix = `${normalizePath(root)}/`;
  const requestPath = file => file.startsWith("/") && sourceDirectory.test(file.slice(1))
    ? resolve(root, file.slice(1)) : filesystemPath(file);
  const close = () => rmSync(directory, { recursive: true, force: true });
  try {
    const revision = execFileSync("git", ["rev-parse", "--verify", `${requestedRevision}^{commit}`], { cwd: root, encoding: "utf8" }).trim();
    const archive = execFileSync("git", ["archive", revision, "src", "scripts/fixtures", "index.html"], {
      cwd: root, maxBuffer: 128 * 1024 * 1024,
    });
    execFileSync("tar", ["-x", "-C", directory], { input: archive });
    const sourcePath = (path) => {
      const name = pathWithin(root, path) ?? pathWithin(requestedRoot, path);
      if (!name || !sourceDirectory.test(name)) return null;
      // New acceptance scenarios can exercise HEAD production components with
      // exactly the same controlled data and interactions as the working tree.
      return currentFixtures && name.startsWith("scripts/fixtures/") ? null : name;
    };
    return {
      root, directory, revision, close,
      plugin: {
        name: "ui-review-original-source", enforce: "pre",
        transformIndexHtml: {
          order: "pre",
          handler(html, context) {
            const path = context.path.split("?")[0];
            return path === "/" || path === "/index.html" ? readFileSync(join(directory,"index.html"),"utf8") : html;
          },
        },
        resolveId(source, importer, options) {
          const [file] = source.split("?", 1);
          const stylesheet = file.endsWith(".css");
          const json = file.endsWith(".json");
          if (!stylesheet && !json && viteAssetQuery.test(source)) return null;
          const importerPath = file.startsWith(".") && importer && requestPath(importer.split("?", 1)[0]);
          const path = requestPath(file) ?? (importerPath ? resolve(dirname(importerPath), file) : null);
          const name = path && sourcePath(path);
          if (!name) return null;
          const original = normalizePath(join(directory, name));
          const query = source.slice(file.length);
          if (stylesheet || json) {
            if (!existsSync(original)) throw new Error(`Baseline asset is absent from ${revision}: ${name}`);
            return original + query;
          }
          if (typescriptFile.test(name) && statSync(original, { throwIfNoEntry: false })?.isFile()) {
            const archivedName = pathWithin(directory, realpathSync.native(original));
            if (archivedName && typescriptFile.test(archivedName)) return rootPrefix + archivedName + query;
          }
          // Let Vite resolve extensions and directory entries against the archive.
          // Worktree module IDs keep relative imports and dependencies anchored to the project.
          return this.resolve(original + query, importer, { ...options, skipSelf: true }).then((archived) => {
            if (!archived || archived.external) return null;
            const [resolvedFile] = archived.id.split("?", 1);
            const resolvedPath = filesystemPath(resolvedFile);
            const archivedName = resolvedPath && pathWithin(directory, resolvedPath);
            if (!archivedName || !typescriptFile.test(archivedName)) return null;
            return { ...archived, id: rootPrefix + archivedName + archived.id.slice(resolvedFile.length) };
          });
        },
        load(id) {
          if (viteAssetQuery.test(id)) return null;
          const path = requestPath(id.split("?", 1)[0]);
          const name = path && sourcePath(path);
          if (!name || !/\.(tsx?|css)$/.test(name)) return null;
          const original = join(directory, name);
          if (!existsSync(original)) throw new Error(`Baseline source is absent from ${revision}: ${name}`);
          return readFileSync(original, "utf8");
        },
      },
    };
  } catch (error) { close(); throw error; }
}
