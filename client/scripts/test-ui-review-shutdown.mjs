import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import { createUiReviewServer } from "./ui-review-runtime.mjs";

for (const baseline of [false, true]) {
  test(`UI review releases its listener when crawl idle never arrives (baseline=${baseline})`, { timeout: 60_000 }, async () => {
    // A real optimizer cache is enough to verify reclamation. This test does
    // not load a fixture page or need the full Office and Markdown bundles.
    const server = await createUiReviewServer(0, { baseline, prebundle: ["react"] });
    const directory = baseline ? dirname(server.config.cacheDir) : server.config.cacheDir;
    // An aborted fixture import can leave Vite's crawl-idle promise pending.
    // Its public close still has to cancel work and release actual resources.
    server.waitForRequestsIdle = () => new Promise(() => {});
    let deadline;
    try {
      await Promise.race([
        server.close(),
        new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error("Vite did not shut down within 15 seconds")), 15_000);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
    assert.equal(server.httpServer.listening, false);
    assert.equal(existsSync(directory), false, "Snapshot and optimizer cache must be reclaimed");
    await server.close();
  });
}
