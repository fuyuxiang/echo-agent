import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { buildInputs, licenses, officeRoot, projectRoot as root, verifyOfficeResources, writeOfficeManifest } from "./lib/office-resources.mjs";

const output = resolve(officeRoot, "worker.mjs");
await mkdir(officeRoot, { recursive: true });
const worker = await build({
  absWorkingDir: root, metafile: true,
  entryPoints: [resolve(root, "scripts/office-worker.mjs")],
  outfile: output,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // ExcelJS uses unzipper for local ZIP streams. Its separate S3 reader loads this optional SDK on demand.
  external: ["@aws-sdk/client-s3"],
  sourcemap: false,
  legalComments: "eof",
  banner: { js: 'import { createRequire as __echoCreateRequire } from "node:module"; const require = __echoCreateRequire(import.meta.url);' },
});
const { verifyCore, vendor } = await import('./import-document-core.mjs');
await verifyCore(vendor);
const reader = await build({
  absWorkingDir: root, metafile: true,
  entryPoints: [resolve(root, "scripts/document-reader.mjs")],
  outfile: resolve(officeRoot, "reader.mjs"),
  platform: "node", bundle: true, format: "esm", target: "node22",
  legalComments: "eof",
  banner: { js: 'import { createRequire as __echoCreateRequire } from "node:module"; const require = __echoCreateRequire(import.meta.url);' },
});
// Fail the build if a new project import would escape stale-input detection.
// Installed dependencies are pinned separately by pnpm-lock.yaml.
for (const bundle of [worker, reader]) {
  for (const file of Object.keys(bundle.metafile.inputs)) {
    if (!file.split("/").includes("node_modules") && !buildInputs.includes(file)) {
      throw new Error(`Add ${file} to buildInputs in scripts/lib/office-resources.mjs`);
    }
  }
}
const licenseDirectory = resolve(officeRoot, "licenses");
await mkdir(licenseDirectory, { recursive: true });
for (const [source, target] of Object.entries(licenses)) {
  await copyFile(resolve(root, "node_modules", source), resolve(licenseDirectory, target));
}
writeOfficeManifest();
verifyOfficeResources();
console.log(`Built and verified Office worker and reader: ${output}`);
