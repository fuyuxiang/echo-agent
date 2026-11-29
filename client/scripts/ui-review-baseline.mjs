import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { normalizePath } from "vite";

const viteAssetQuery = /[?&](raw|url|worker|sharedworker)([=&]|$)/;

/** CSS @import reads files outside Vite's load hooks. A physical HEAD snapshot
 * keeps nested styles and assets consistent. HEAD fixtures retain entry order. */
export function createUiReviewBaseline(root = process.cwd(), { currentFixtures = false, revision: requestedRevision = "HEAD" } = {}) {
  root = resolve(root);
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "echo-ui-review-head-"));
  const archivePrefix = `${normalizePath(directory)}/`;
  const rootPrefix = `${normalizePath(root)}/`;
  const close = () => rmSync(directory, { recursive: true, force: true });
  try {
    const revision = execFileSync("git", ["rev-parse", "--verify", `${requestedRevision}^{commit}`], { cwd: root, encoding: "utf8" }).trim();
    const archive = execFileSync("git", ["archive", revision, "src", "scripts/fixtures", "index.html"], {
      cwd: root, maxBuffer: 128 * 1024 * 1024,
    });
    execFileSync("tar", ["-x", "-C", directory], { input: archive });
    const sourcePath = (path) => {
      const name = relative(root, path);
      // New acceptance scenarios can exercise HEAD production components with
      // exactly the same controlled data and interactions as the working tree.
      if (currentFixtures && /^scripts[/\\]fixtures[/\\]/.test(name)) return null;
      return /^(src|scripts[/\\]fixtures)[/\\]/.test(name) ? name : null;
    };
    return {
      directory, revision, close,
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
          if (!stylesheet && viteAssetQuery.test(source)) return null;
          const path = /^\/(src|scripts\/fixtures)\//.test(file) ? resolve(root, file.slice(1))
            : isAbsolute(file) ? file
            : file.startsWith(".") && importer ? resolve(dirname(importer.split("?")[0]), file) : null;
          const name = path && sourcePath(path);
          if (!name) return null;
          const original = normalizePath(join(directory, name));
          const query = source.slice(file.length);
          if (stylesheet) {
            if (!existsSync(original)) throw new Error(`Baseline stylesheet is absent from ${revision}: ${name}`);
            return original + query;
          }
          // Let Vite resolve extensions and directory entries against the archive.
          // Worktree module IDs keep relative imports and dependencies anchored to the project.
          return this.resolve(original + query, importer, { ...options, skipSelf: true }).then((archived) => {
            if (!archived?.id.startsWith(archivePrefix) || !/\.tsx?$/.test(archived.id.split("?", 1)[0])) return null;
            return { ...archived, id: rootPrefix + archived.id.slice(archivePrefix.length) };
          });
        },
        load(id) {
          if (viteAssetQuery.test(id)) return null;
          const path = id.split("?")[0];
          const name = sourcePath(path);
          if (!name || !/\.(tsx?|css)$/.test(path)) return null;
          const original = join(directory, name);
          if (!existsSync(original)) throw new Error(`Baseline source is absent from ${revision}: ${name}`);
          return readFileSync(original, "utf8");
        },
      },
    };
  } catch (error) { close(); throw error; }
}
