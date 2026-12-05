import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-loading-progress-")));
const server = await createUiReviewServer(0, { freezeMotion: false });
const base = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=workbench&platform=mac`;
const layouts = [], errors = [];
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  const page = await browser.newPage();
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(60_000);
  page.on("pageerror", error => errors.push(error.message));
  const load = async (width, height, theme, state = "running") => {
    await page.setViewportSize({ width, height });
    await page.goto(`${base}&state=${state}&theme=${theme}`);
    await page.locator(".session-header").waitFor();
    if (width < 720) await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
  };
  const chunk = kind => page.evaluate(async kind => {
    const { useSessionStore } = await import("/src/stores/session-store.ts");
    const store = useSessionStore.getState(), sessionId = "review-conversation";
    store.clearReplaySuppression(sessionId);
    store.applyUpdate({
      __sessionId: sessionId,
      ...(kind === "tool" ? {
        sessionUpdate: "tool_call", toolCallId: "loading-review-tool", kind: "read_file",
        title: "读取交付文档", status: "in_progress",
      } : {
        sessionUpdate: kind === "thought" ? "agent_thought_chunk" : "agent_message_chunk",
        content: { type: "text", text: kind === "thought" ? "正在分析实际需求" : "开始输出正式回答" },
      }),
    });
  }, kind);

  for (const [width, height, theme, kind] of [
    [1440, 900, "light", "text"], [1024, 768, "light", "thought"], [390, 844, "dark", "tool"],
  ]) {
    const reduce = width < 720;
    await page.emulateMedia({ reducedMotion: reduce ? "reduce" : "no-preference" });
    await load(width, height, theme);
    const row = page.locator(".msg__loading");
    const label = row.getByRole("status");
    await label.waitFor();
    assert.equal(await row.locator(".waiting-indicator").count(), 1);
    const before = await row.locator(".execution-process__meta").textContent();
    assert.match(before, /^已用时 \d+ 秒$/);
    await label.filter({ hasText: "正在等待模型响应" }).waitFor();
    await page.waitForFunction(value => document.querySelector(".msg__loading .execution-process__meta")?.textContent !== value, before);
    assert.equal(await row.locator(".waiting-indicator").evaluate(el => getComputedStyle(el).animationName === "none"), reduce);
    assert(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1));
    const input = page.locator(".echo-composer__input");
    await input.fill("等待期间保留的输入草稿");
    await chunk(kind);
    await row.waitFor({ state: "hidden" });
    if (kind === "text") {
      await page.getByText("开始输出正式回答", { exact: true }).waitFor();
      await page.locator(".msg__writing").getByRole("status").filter({ hasText: "正在生成回复" }).waitFor();
    } else {
      await page.locator(".execution-process--running").getByRole("status").waitFor();
    }
    assert.equal(await page.locator(".msg--assistant .waiting-indicator").count(), 1);
    assert.equal(await page.locator(".msg--assistant [role=status]").count(), 1);
    assert.equal(await input.inputValue(), "等待期间保留的输入草稿");
    assert(await input.evaluate(el => el === document.activeElement));
    await page.screenshot({ path: join(output, `progress-${width}-${theme}.png`) });
    layouts.push({ width, height, theme, kind });
  }

  for (const state of ["permission", "paused", "failed"]) {
    await load(1280, 800, "light", state);
    assert.equal(await page.locator(".msg__loading").count(), 0, `${state} must present its actual state`);
  }
  await load(1280, 800, "light");
  await page.locator(".msg__loading").waitFor();
  await page.evaluate(async () => {
    const { useSessionStore } = await import("/src/stores/session-store.ts");
    useSessionStore.getState().requestControl("review-conversation", "pause");
  });
  await page.locator(".msg__loading").waitFor({ state: "hidden" });
  await page.getByText("正在暂停任务…", { exact: true }).waitFor();
  assert.equal(await page.locator(".session-header [role=status]").count(), 0);
  assert.deepEqual(errors, []);
  writeFileSync(join(output, "evidence.json"), JSON.stringify({ layouts, errors }, null, 2));
  console.log(JSON.stringify({ ok: true, output, layouts }, null, 2));
} finally { await browser?.close(); await server.close(); }
