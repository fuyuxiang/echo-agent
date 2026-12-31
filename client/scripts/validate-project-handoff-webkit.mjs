// Run the project-task fixture in a detached macOS WebView, without Playwright or a foreground window.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { createUiReviewServer } from "./ui-review-runtime.mjs";

if (process.platform !== "darwin") {
  console.log("Native project handoff validation requires macOS.");
  process.exit(0);
}
const run = promisify(execFile);
const output = mkdtempSync(join(tmpdir(), "echo-handoff-webkit-"));
try {
  const executable = join(output, "review");
  await run("clang++", ["-fobjc-arc", "-framework", "AppKit", "-framework", "WebKit", resolve("scripts/validate-project-handoff-webkit.mm"), "-o", executable]);
  const server = await createUiReviewServer(0, { fixture: "/scripts/fixtures/expert-project-review.tsx", baseline: false });
  try {
    server.httpServer.prependListener("request", (request, response) => {
      if (request.url.startsWith("/__ui-review")) response.setHeader("Content-Security-Policy",
        "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'none'; object-src 'none'");
    });
    for (const theme of ["light", "dark"]) {
      const { stdout } = await run(executable, [String(server.httpServer.address().port), theme], { timeout: 120000 });
      console.log(stdout.trim(), theme);
    }
  } finally {
    await server.close();
  }
} finally {
  rmSync(output, { recursive: true, force: true });
}
