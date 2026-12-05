import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";
import { validateExecutionProgressInteractions } from "./validate-execution-progress-interactions.mjs";
import { validateExecutionReview } from "./validate-execution-review.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-execution-progress-")));
const server = await createUiReviewServer(0, { freezeMotion: false });
const base = `http://127.0.0.1:${server.httpServer.address().port}`;
let browser, page;
const errors = [], layouts = [];
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  for (const { width, height, theme, scenario, reducedMotion } of [
    { width: 1440, height: 900, theme: "light", scenario: "planned", reducedMotion: "no-preference" },
    { width: 1024, height: 680, theme: "dark", scenario: "revised", reducedMotion: "no-preference" },
    { width: 390, height: 844, theme: "dark", scenario: "unplanned", reducedMotion: "reduce" },
  ]) {
    await page?.close();
    page = await browser.newPage({ viewport: { width, height }, reducedMotion });
    page.setDefaultTimeout(15_000);
    page.setDefaultNavigationTimeout(60_000);
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${base}/__ui-review?surface=workbench&state=empty&platform=mac&theme=${theme}`);
    await page.locator(".session-header").waitFor();
    if (width < 720) await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
    const emit = (action, title) => page.evaluate(async ({ action, title }) => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const store = useSessionStore.getState(), sid = "review-conversation", promptId = "process-review";
      const event = (sessionUpdate, payload) => store.applyUpdate({
        sessionUpdate, __sessionId: sid, ...payload, _meta: { promptId, agentTimestampMs: Date.now() },
      });
      const plan = (current, future) => event("plan", { entries: [
        { content: current, status: "in_progress", priority: "medium" },
        { content: future, status: "pending", priority: "medium" },
      ] });
      const commentary = text => event("agent_message_chunk", { content: { type: "text", text, _meta: { phase: "commentary" } } });
      const call = (id, status) => event("tool_call", {
        toolCallId: id, kind: "read_file", title: `Read /review/${id}.pptx`, status, content: [],
      });
      if (action === "start") {
        store.clearReplaySuppression(sid);
        store.pushUser("读取资料并整理要点");
        store.startStreaming(sid, promptId);
        if (title) plan(title, "旧计划中的收尾阶段");
        if (!title) commentary("正在处理本轮资料。");
        call("first", "in_progress");
      } else if (action === "plan") plan(title, "新计划中的待执行阶段");
      else if (action === "clear-plan") event("plan", { entries: [] });
      else if (action === "next") {
        event("tool_call_update", { toolCallId: "first", status: "completed" });
        for (let i = 0; i < 35; i++) call(`record-${i}`, "completed");
      } else if (action === "end") {
        event("agent_message_chunk", { content: { type: "text", text: "资料已核对，以下是整理结果。", _meta: { phase: "final_answer" } } });
        store.markComplete({ sessionId: sid, promptId, stopReason: "end_turn" });
      }
    }, { action, title });

    const firstTitle = scenario === "unplanned" ? undefined : "读取两份资料";
    await emit("start", firstTitle);
    const process = page.locator(".execution-process"), header = process.locator(".execution-process__header");
    const body = process.locator(".execution-process__body"), status = header.getByRole("status");
    await status.waitFor();
    assert.match(await status.textContent(), /正在读取.*first\.pptx/);
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    assert.equal(await process.locator(".toolcall, .execution-process__body").count(), 0);
    assert.equal(await page.getByRole("button", { name: /查看(执行)?计划/ }).count(), 0);
    assert.equal(await header.locator(".waiting-indicator").count(), 1);
    const before = await header.locator(".execution-process__meta").textContent();
    await page.waitForFunction(value => document.querySelector(".execution-process__meta")?.textContent !== value, before);
    const animation = await header.locator(".waiting-indicator").evaluate(el => getComputedStyle(el).animationName);
    assert.equal(animation !== "none", reducedMotion !== "reduce");
    await page.screenshot({ path: join(output, `collapsed-${scenario}.png`) });

    await header.focus();
    await page.keyboard.press("Enter");
    await body.waitFor();
    assert.equal(await process.locator(".execution-process__stage h4").count(), firstTitle ? 1 : 0);
    if (!firstTitle) {
      assert.equal(await body.getByText("正在处理本轮资料。", { exact: true }).count(), 1);
      assert.equal(await body.locator(".execution-process__opening").count(), 0);
    }
    if (scenario === "planned") await page.screenshot({ path: join(output, "expanded-planned.png") });
    const nextTitle = scenario === "revised" ? "制作两份资料的对照摘要" : undefined;
    if (nextTitle) {
      await emit("plan", nextTitle);
      assert.equal(await process.locator(".execution-process__stage h4").count(), 1, "planning alone does not create a historical stage");
    }
    await emit("next");
    await body.locator('[data-tool-call-id="record-34"]').waitFor({ state: "attached" });
    const titles = await process.locator(".execution-process__stage h4").allTextContents();
    assert.deepEqual(titles, [firstTitle, nextTitle].filter(Boolean));
    assert.equal(await body.locator(".toolcall").count(), 36);
    assert.equal(await body.locator('[data-tool-call-id="first"]').count(), 1);
    assert.equal(await body.locator(".toolcall__status-mark, .toolcall__status-label").count(), 0);
    assert.equal(await body.locator('[aria-current="step"]').count(), 0);
    if (nextTitle) {
      await emit("clear-plan");
      await status.filter({ hasText: "正在整理内容" }).waitFor();
      assert.deepEqual(await process.locator(".execution-process__stage h4").allTextContents(), titles);
    }
    assert.deepEqual(await body.evaluate(el => ({
      innerScroll: ["auto", "scroll"].includes(getComputedStyle(el).overflowY),
      fits: el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1,
    })), { innerScroll: false, fits: true });

    await emit("end");
    await page.getByText("资料已核对，以下是整理结果。", { exact: true }).waitFor({ state: "attached" });
    assert.equal(await process.locator(".waiting-indicator").count(), 0);
    assert.equal(await header.getAttribute("aria-expanded"), "true", "explicit reading remains open on completion");
    await header.focus();
    await page.keyboard.press("Enter");
    await body.waitFor({ state: "detached" });
    assert(await header.evaluate(el => el === document.activeElement));
    layouts.push({ width, height, theme, scenario, titles });
  }
  const weatherRecord = await validateExecutionProgressInteractions(page, base, output);
  await validateExecutionReview(page, output);
  assert.deepEqual(errors, []);
  writeFileSync(join(output, "evidence.json"), JSON.stringify({ layouts, weatherRecord, errors }, null, 2));
  console.log(JSON.stringify({ ok: true, output, layouts, weatherRecord, errors }, null, 2));
} catch (error) {
  if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  console.error(`Execution progress evidence: ${output}`);
  throw error;
} finally { await browser?.close(); await server.close(); }
