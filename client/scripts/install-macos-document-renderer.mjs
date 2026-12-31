// Install a separately obtained, approved headless build. No download, PATH
// lookup, Office association, user-profile modification or signature bypass.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

assert(process.platform === "darwin" && process.arch === "arm64", "Requires Apple Silicon");
const base = join(homedir(), "Library/Application Support/com.echoagent.desktop/renderers");
const target = join(base, "LibreOffice-26.8.0.0.app");
const requirement = readFileSync(resolve(import.meta.dirname, "../src-tauri/src/document-office.requirement"), "utf8").trim();
function check(path) {
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", "-R=" + requirement, path]);
}
if (!existsSync(target)) {
  assert(process.argv[2], "Pass the approved LibreOfficeDev.app (headless 26.8.0.0) as the only argument.");
  const source = realpathSync(process.argv[2]);
  check(source);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  assert.equal(realpathSync(base), base, "Refusing a redirected renderer directory");
  const staging = mkdtempSync(join(base, ".install-"));
  try {
    const copy = join(staging, "LibreOffice-26.8.0.0.app");
    execFileSync("/usr/bin/ditto", [source, copy]);
    check(copy);
    renameSync(copy, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
assert.equal(realpathSync(target), target, "Refusing a redirected renderer");
check(target);
console.log("Managed headless Office renderer signature and version verified.");
