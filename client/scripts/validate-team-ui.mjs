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
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=execution&state=running&theme=${theme}`,
      { waitUntil: "domcontentloaded", timeout: 90000 });
    await page.locator('[data-execution-ready="true"]').waitFor();
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const { useSubagentStore } = await import("/src/stores/subagent-store.ts");
      const { sessionId } = useSessionStore.getState();
      useSubagentStore.getState().applyEvent({ sessionId, subagentId: "team-test",
        phase: "spawned", description: "核验交付文件", status: "running" });
    });
    await openWorkspaceView(page, "成果");
    const docked = page.getByRole("region", { name: "成果与进度", exact: true });
    const overview = docked.or(page.getByRole("menu", { name: "成果与进度", exact: true }));
    await overview.waitFor();
    const isDocked = await docked.isVisible();
    const history = page.locator(".chatview__scroll");
    const composer = page.locator(".echo-composer__input");
    const historyBox = await history.boundingBox();
    const composerBox = await composer.boundingBox();
    await openWorkspaceView(page, "运行与协作");
    const summary = isDocked ? docked : page.getByRole("dialog", { name: "成果与进度", exact: true });
    const progress = summary.getByRole("region", { name: "任务进度", exact: true });
    const subagents = progress.getByRole("region", { name: "子代理运行时" });
    await subagents.waitFor();
    const panelPosition = await subagents.boundingBox();
    assert.ok(panelPosition && panelPosition.y >= 0 && panelPosition.y < 900, "Task navigation must reveal the subagent panel");
    assert.deepEqual(await history.boundingBox(), historyBox, "Progress must not push the conversation down");
    assert.deepEqual(await composer.boundingBox(), composerBox, "Progress must not move the composer");
    assert.equal(await page.getByRole("tab", { name: "团队", exact: true }).count(), 0);
    assert.equal(await page.getByRole("region", { name: "团队状态" }).count(), 0);
    await page.screenshot({ path: join(output, `subagents-${width}-${theme}.png`) });
    await progress.getByRole("button", { name: "返回成果与进度" }).click();
    await overview.waitFor();
    assert.ok(await progress.isHidden());
    await openWorkspaceView(page, "运行与协作");
    if (isDocked) await progress.getByRole("button", { name: "收起任务进度", exact: true }).click();
    else await page.keyboard.press("Escape");
    assert.ok(await summary.isHidden());
    assert.ok(await page.getByRole("button", { name: "成果与进度", exact: true })
      .evaluate(button => button === document.activeElement));
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`Production ChatView retains the subagent panel without a team tab in four layouts. Screenshots: ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
