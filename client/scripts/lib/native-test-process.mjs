import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { requireActive, requireExecuted } from "./required-rust-tests.mjs";

function verifyRequiredTests(check, env) {
  try {
    check();
  } catch (error) {
    reportNativeTestFailure(1, ["", error.message], env, "Required Rust tests missing");
    throw error;
  }
}

export function requireActiveNativeTests(discovery, required, env = process.env) {
  verifyRequiredTests(() => requireActive(discovery, required), env);
}

// Keep compiler/test progress live, and expose the actual failure in public
// check annotations even when downloading the complete job log needs login.
export async function runNativeTestProcess(command, args, { failureTitle, requiredTests, ...options } = {}) {
  const env = options.env ?? process.env;
  let directory;
  if (env.NATIVE_TEST_OUTPUT) {
    mkdirSync(env.NATIVE_TEST_OUTPUT, { recursive: true });
    directory = mkdtempSync(join(env.NATIVE_TEST_OUTPUT, "test-"));
  }
  const child = spawn(command, args, { ...options, env, stdio: ["inherit", "pipe", "pipe"] });
  const tails = ["", ""];
  const logs = [];
  // Record only matching libtest lines even for large Runtime suites.
  const passed = new Set();
  if (requiredTests) {
    const expected = new Set(requiredTests.map(name => `test ${name} ... ok`));
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", line => {
      if (expected.has(line)) passed.add(line);
    });
  }
  for (const [index, [stream, output]] of [[child.stdout, process.stdout], [child.stderr, process.stderr]].entries()) {
    const decoder = new StringDecoder("utf8");
    const retain = (text) => { tails[index] = (tails[index] + text).slice(-12_000); };
    stream.pipe(output, { end: false });
    if (directory) {
      const file = createWriteStream(join(directory, index === 0 ? "stdout.log" : "stderr.log"));
      stream.pipe(file);
      const saved = finished(file);
      void saved.catch(() => {});
      logs.push(saved);
    }
    stream.on("data", chunk => retain(decoder.write(chunk)));
    stream.on("end", () => retain(decoder.end()));
  }
  const status = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
  await Promise.all(logs);
  if (status !== 0 && env.GITHUB_ACTIONS === "true") {
    reportNativeTestFailure(status, tails, env, failureTitle);
  }
  if (status === 0 && requiredTests) verifyRequiredTests(() => requireExecuted(passed, requiredTests), env);
  return status;
}

export function reportNativeTestFailure(status, tails, env = process.env, title = "Native host tests failed") {
  if (env.GITHUB_ACTIONS !== "true") return;
  // libtest writes failed assertions to stdout; Cargo writes build warnings
  // to stderr. Combining them loses stdout, and a 12k annotation is itself
  // truncated by GitHub before its useful tail. Retain each channel within
  // the annotation limit and preserve the complete streams as artifacts.
  // A child can leave stderr mid-line. GitHub requires commands on a fresh line.
  console.error();
  for (const [index, tail] of tails.entries()) {
    if (!tail && (index !== 0 || tails[1])) continue;
    const text = tail.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
    // Count bytes after command escaping. Keep the tail intact at both
    // Unicode code-point and workflow escape boundaries.
    let remaining = 2800;
    const suffix = [];
    for (const char of Array.from(text.slice(-2802)).reverse()) {
      const token = char === "%" ? "%25" : char === "\r" ? "%0D" : char === "\n" ? "%0A" : char;
      remaining -= Buffer.byteLength(token);
      if (remaining < 0) break;
      suffix.push(token);
    }
    const message = suffix.reverse().join("");
    console.error(`::error title=${title}::Exit code ${status}%0A${index === 0 ? "stdout" : "stderr"}%0A${message}`);
  }
}
