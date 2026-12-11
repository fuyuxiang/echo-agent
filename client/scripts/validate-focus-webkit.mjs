import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createUiReviewServer, reviewOutput } from "./ui-review-runtime.mjs";
import { assertNativeReviewSessionUnlocked } from "./lib/native-review-window.mjs";

assert.equal(process.platform, "darwin", "Focus WKWebView acceptance requires macOS");
assertNativeReviewSessionUnlocked();
const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-focus-webkit-")));
console.log(`Native focus evidence: ${output}`);
const server = await createUiReviewServer(0, { fixture: "/scripts/fixtures/focus-review.tsx" });
try {
  const executable = join(output, "focus-review");
  await promisify(execFile)("/usr/bin/swiftc", ["-module-cache-path", process.env.NATIVE_FOCUS_MODULE_CACHE || join(output, "swift-modules"), resolve("scripts/validate-focus-webkit.swift"), "-o", executable], { timeout: 360000 });
  const { stdout } = await promisify(execFile)(executable, [`http://127.0.0.1:${server.httpServer.address().port}`, output], { timeout: 240000 });
  console.log(stdout.trim());
  const results = JSON.parse(readFileSync(join(output, "native-focus.json"), "utf8"));
  assert.equal(results.length, 4);
  assert(results.every(result => result.checks.length === 7));
} finally { await server.close(); }
