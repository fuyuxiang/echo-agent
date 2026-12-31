// Only build outputs are packaged. Source hashes let the test launcher and
// release checks reject a coherent but stale bundle left by a previous build.
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { officeEntries, runtimePathFor } from "./office-entries.mjs";
import { assertSupportedNodeVersion } from "../node-runtime-version.mjs";

export const projectRoot = resolve(import.meta.dirname, "../..");
export const officeRoot = join(projectRoot, "src-tauri/resources/office");
export const runtimePath = runtimePathFor();
export const licenses = {
  "docx/LICENSE": "docx-LICENSE",
  "exceljs/LICENSE": "exceljs-LICENSE",
  "pptxgenjs/LICENSE": "pptxgenjs-LICENSE",
  "pdf-lib/LICENSE.md": "pdf-lib-LICENSE.md",
  "marked/LICENSE": "marked-LICENSE",
  "jszip/LICENSE.markdown": "jszip-LICENSE.markdown",
  "fast-csv/LICENSE": "fast-csv-LICENSE",
  "@xmldom/xmldom/LICENSE": "@xmldom-xmldom-LICENSE",
  "pdfjs-dist/LICENSE": "pdfjs-dist-LICENSE",
  "@pdf-lib/fontkit/package.json": "pdf-lib-fontkit-package.json",
  "@tiptap/react/LICENSE.md": "tiptap-LICENSE.md",
  "@tiptap/pm/LICENSE": "tiptap-pm-LICENSE",
  "@tiptap/pm/THIRD_PARTY_LICENSES.md": "prosemirror-THIRD_PARTY_LICENSES.md",
};
export const officeFiles = [
  ...officeEntries(), "fonts/LICENSE",
  ...Object.values(licenses).map(file => "licenses/" + file),
];
const vendor = "scripts/vendor/echo-document-core/";
export const buildInputs = [
  "pnpm-lock.yaml", "scripts/ensure-office-node-writable.mjs", "scripts/stage-office-node.mjs", "scripts/build-office-worker.mjs",
  "scripts/lib/office-resources.mjs", "scripts/lib/office-entries.mjs", "scripts/node-runtime-version.mjs", "scripts/import-document-core.mjs",
  "scripts/lib/task-document-coverage.mjs", "scripts/document-reader.mjs", "scripts/office-worker.mjs", "scripts/office-document.mjs",
  "scripts/office-slide-layouts.mjs", "scripts/office-structured.mjs",
  "src/lib/document-model.ts", "src/lib/document-markdown.ts", "src/lib/word-layout.ts",
  "src-tauri/resources/desktop-capabilities/skills/echo-presentation-outline/assets/templates.json",
  vendor + "manifest.json",
  ...Object.keys(JSON.parse(readFileSync(join(projectRoot, vendor, "manifest.json"), "utf8")).files).map(file => vendor + file),
];

// Tauri bundles the entire tree. Reject unlisted entries, including symlinks
// and interrupted review backups. Never follow an unexpected directory.
export function checkOfficeInventory(directory = officeRoot, retireTo) {
  const allowed = new Set([...officeFiles, "manifest.json"]);
  const foreignRuntime = process.platform === "win32" ? "node/bin/node" : "node/node.exe";
  const walk = (prefix = "") => {
    for (const entry of readdirSync(join(directory, prefix), { withFileTypes:true })) {
      const key = prefix + entry.name;
      if (entry.isDirectory() && [...allowed, foreignRuntime].some(file => file.startsWith(key + "/"))) {
        walk(key + "/");
      } else if (entry.isFile() && allowed.has(key)) {
        continue;
      } else if (entry.isFile() && key === foreignRuntime && retireTo) {
        // Keep the previous platform's binary outside the bundled directory.
        mkdirSync(retireTo, {recursive:true});
        const backup = join(mkdtempSync(join(retireTo, "office-")),entry.name);
        renameSync(join(directory,key), backup);
        console.log("Preserved previous platform's Office runtime in", backup);
      } else {
        throw new Error(`Unexpected Office resource: ${key}. Inspect it before packaging.`);
      }
    }
  };
  const root = lstatSync(directory, {throwIfNoEntry:false});
  if (!root) return;
  if (!root.isDirectory()) throw new Error("Invalid Office resources directory");
  walk();
}

function hashes(directory, files) {
  return Object.fromEntries(files.map(file => {
    const path = join(directory, file);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing or invalid Office resource: ${file}. Run pnpm office:build.`);
    }
    return [file, createHash("sha256").update(readFileSync(path)).digest("hex")];
  }));
}

export function officeManifest(directory = officeRoot, source = projectRoot) {
  assertSupportedNodeVersion();
  return {
    version: 1, platform: process.platform, arch: process.arch, node: process.versions.node,
    inputs: hashes(source, buildInputs), outputs: hashes(directory, officeFiles),
  };
}

export function writeOfficeManifest(directory = officeRoot, source = projectRoot) {
  const manifest = officeManifest(directory, source);
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

export function verifyOfficeResources(directory = officeRoot, source = projectRoot) {
  checkOfficeInventory(directory);
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  const actual = officeManifest(directory, source);
  if (process.platform !== "win32") {
    try { accessSync(join(directory, runtimePath), constants.X_OK); }
    catch { throw new Error("Office Node runtime is not executable. Run pnpm office:build."); }
  }
  if (!isDeepStrictEqual(actual, manifest)) {
    const changed = ["inputs", "outputs"].flatMap(group => Object.keys(actual[group])
      .filter(file => actual[group][file] !== manifest?.[group]?.[file]));
    throw new Error(`Stale Office resources (${changed.join(", ") || "runtime or inventory mismatch"}). Run pnpm office:build.`);
  }
  return actual;
}

export function verifyInstalledOffice(executable) {
  const installed = process.platform === "darwin" ? resolve(executable, "../../Resources/office")
    : resolve(executable, "../office");
  const manifest = verifyOfficeResources(installed);
  // The build copy of the manifest remains available even when the review
  // harness hides development payloads to force the installed fallback.
  const staged = JSON.parse(readFileSync(join(officeRoot, "manifest.json"), "utf8"));
  if (!isDeepStrictEqual(staged, manifest)) throw new Error("Installed Office resources differ from the verified build");
}
