import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openWorkspaceView } from "./session-review-navigation.mjs";
import { createUiReviewServer, reviewChromium } from "./ui-review-runtime.mjs";

const output = mkdtempSync(join(tmpdir(), "echo-session-team-retirement-"));
const server = await createUiReviewServer(0);
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  for (const width of [420, 1180]) for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=execution&state=running&theme=${theme}`);
    await page.locator('[data-execution-ready="true"]').waitFor();
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const { useSubagentStore } = await import("/src/stores/subagent-store.ts");
      const { sessionId } = useSessionStore.getState();
      useSubagentStore.getState().applyEvent({ sessionId, subagentId: "team-test",
        phase: "spawned", description: "核验交付文件", status: "running" });
    });
    await openWorkspaceView(page, "运行与协作");
    const subagents = page.getByRole("region", { name: "子代理运行时" });
    await subagents.waitFor();
    const panelPosition = await subagents.boundingBox();
    assert.ok(panelPosition && panelPosition.y >= 0 && panelPosition.y < 900, "Task navigation must reveal the subagent panel");
    assert.equal(await page.getByRole("tab", { name: "团队", exact: true }).count(), 0);
    assert.equal(await page.getByRole("region", { name: "团队状态" }).count(), 0);
    await page.screenshot({ path: join(output, `subagents-${width}-${theme}.png`) });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`Production ChatView retains the subagent panel without a team tab in four layouts. Screenshots: ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
