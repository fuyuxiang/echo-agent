import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertSupportedNodeVersion } from "./node-runtime-version.mjs";

const excelRequire = createRequire(import.meta.resolve("exceljs"));
const archiverRequire = createRequire(excelRequire.resolve("archiver"));

test("bundled Node versions must meet the Office runtime minimum", () => {
  for (const version of ["22.23.4", "22.24.0", "24.22.1"]) assert.doesNotThrow(() => assertSupportedNodeVersion(version));
  for (const version of ["20.19.0", "22.14.0", "22.23.3", "24.17.0", "24.22.0", "25.0.0"]) assert.throws(() => assertSupportedNodeVersion(version), /requires Node.js/);
});

test("readdir-glob retains the callable minimatch API without globparts preprocessing", () => {
  const readDirRequire = createRequire(archiverRequire.resolve("readdir-glob"));
  const minimatch = readDirRequire("minimatch");
  assert.equal(readDirRequire("minimatch/package.json").version, "5.1.9");
  assert.equal(typeof minimatch, "function");
  const matcher = new minimatch.Minimatch("**/*.ts", { optimizationLevel: 2 });
  assert.equal(matcher.match("中文/main.ts"), true);
  assert.equal(matcher.match("中文/main.js"), false);
  assert.equal(matcher.firstPhasePreProcess, undefined);
  assert.equal(matcher.secondPhasePreProcess, undefined);
});

test("archiver and zip-stream can expand filenames with the upgraded glob", async t => {
  const directory = await mkdtemp(join(tmpdir(), "echo-archive-glob-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "中文.xlsx"), "");
  await writeFile(join(directory, "notes.txt"), "");
  const zipStreamRequire = createRequire(archiverRequire.resolve("zip-stream"));
  for (const resolveDependency of [archiverRequire, zipStreamRequire]) {
    const { file } = resolveDependency("archiver-utils");
    assert.deepEqual(file.expand({ cwd: directory }, "*.xlsx"), ["中文.xlsx"]);
  }
});
