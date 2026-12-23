import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-execution-outcome-")));
console.log(`Execution outcome evidence: ${output}`);
const server = await createUiReviewServer(0);
const base = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=workbench&state=empty&platform=mac&noNativeTask=1`;
let browser, page;
const evidence = [];
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  page = await browser.newPage();
  page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(60000);
  const errors = []; page.on("pageerror", error => errors.push(error.message));
  const setup = scenario => page.evaluate(async scenario => {
    const { useSessionStore } = await import("/src/stores/session-store.ts");
    const store = useSessionStore.getState(), sid = "review-conversation";
    store.clearReplaySuppression(sid);
    store.pushUser("上一轮问题"); store.pushAssistant("上一轮已回复。"); store.pushUser("查询资料并生成报告");
    if (scenario !== "history") store.startStreaming(sid, "outcome-review");
    const timestamp = Date.now() - 5000;
    const emit = (kind, payload, offset, generation) => store.applyUpdate({ sessionUpdate: kind, __sessionId: sid, ...payload, _meta: { agentTimestampMs: timestamp + offset, ...(scenario === "history" ? { isReplay: true } : { promptId: "outcome-review" }), ...(generation ? { streamStartMs: generation } : {}), ...(scenario.includes("browser-upload") && payload.toolCallId === "query-2" ? {"echo.agent/tool":{version:1,name:"echoagent-browser__browser_upload"}} : {}) } });
    if (scenario === "mixed-delivery") {
      emit("tool_call", { toolCallId: "publish-report", kind: "publish", title: "发布报告", status: "in_progress", content: [] }, 0, "publish-report");
      emit("tool_call_update", { toolCallId: "publish-report", status: "failed" }, 500, "publish-report");
      emit("tool_call", { toolCallId: "upload-unknown", kind: "upload", title: "上传附件一", status: "in_progress", content: [] }, 1000, "upload-attachments");
      emit("tool_call", { toolCallId: "upload-failed", kind: "upload", title: "上传附件二", status: "in_progress", content: [] }, 2000, "upload-attachments");
      emit("tool_call_update", { toolCallId: "upload-failed", status: "failed" }, 3000, "upload-attachments");
      emit("agent_message_chunk", { content: { type: "text", text: "报告正文已整理。", _meta: { phase: "final_answer" } } }, 4000);
      return;
    }
    const firstFails = ["recovered", "alternate", "failed", "all-failed"].includes(scenario);
    emit("tool_call", { toolCallId: "query-1", kind: "web_fetch", title: "查询资料", rawInput: { city: "北京", source: "weather" }, status: "in_progress", content: [] }, 0, "weather-query");
    emit("tool_call_update", { toolCallId: "query-1", status: firstFails ? "failed" : "completed",
      content: [{ type: "text", text: firstFails ? "首次连接超时" : "资料查询成功" }],
      ...(scenario === "alternate" ? { rawOutput: { desktopToolFailure: "timeout" } } : {}) }, 1000, "weather-query");
    const retry = ["recovered", "failed", "history", "alternate"].includes(scenario);
    const kind = scenario.includes("browser-upload") ? "other" : scenario === "uncertain-send" ? "send_message" : retry ? "web_fetch" : "write_file";
    const rawInput = retry ? { city: "北京", source: scenario === "alternate" ? "another-source" : "weather" } : { path: "/review/report.md", content: "报告" };
    emit("tool_call", { toolCallId: "query-2", kind, title: retry ? "查询资料" : "生成报告", rawInput, status: "in_progress", content: [] }, 2000, retry ? "weather-query-retry" : "write-report");
    if (!["unfinished", "history", "uncertain-send", "uncertain-browser-upload"].includes(scenario)) emit("tool_call_update", { toolCallId: "query-2", status: retry ? "completed" : "failed", content: [{ type: "text", text: retry ? "已取得查询结果" : "报告目录无写入权限" }] }, 3000, retry ? "weather-query-retry" : "write-report");
    if (!["all-failed", "blocked-file"].includes(scenario)) emit("agent_message_chunk", {
      content: { type: "text", text: "这里保留已经整理好的查询结果。" },
    }, 4000, scenario === "unfinished" ? "write-report" : undefined);
  }, scenario);
  const settle = scenario => page.evaluate(async scenario => {
    const { useSessionStore } = await import("/src/stores/session-store.ts");
    if (scenario === "history") { useSessionStore.getState().finalizeIncompleteReplay("review-conversation"); return; }
    useSessionStore.getState().markComplete({ sessionId: "review-conversation", promptId: "outcome-review", stopReason: scenario === "failed" ? "error" : "end_turn", ...(scenario === "failed" ? { agentResult: "连接中断，最终检查未完成" } : {}) });
    if (scenario === "failed") useSessionStore.getState().setError("连接中断，最终检查未完成", {sessionId:"review-conversation",promptId:"outcome-review"});
  }, scenario);

  for (const [width, height, theme] of [[1440, 900, "light"], [1280, 800, "dark"], [1024, 768, "light"], [390, 844, "dark"]]) {
    for (const scenario of ["recovered", "alternate", "partial", "failed"]) {
      console.log(`Checking ${scenario} ${width} ${theme}`);
      await page.setViewportSize({ width, height }); await page.goto(`${base}&theme=${theme}`);
      await page.locator(".session-header").waitFor();
      if (width < 720) await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
      await setup(scenario);
      const process = page.locator(".execution-process"), header = process.locator(".execution-process__header");
      await page.locator(".execution-process--running").waitFor();
      assert.doesNotMatch(await header.textContent(), /已完成|查看过程/);
      assert.equal(await header.getAttribute("aria-expanded"), "false");
      assert.equal(await page.locator(".session-header [role=status]").count(), 0);
      await settle(scenario);
      await page.waitForFunction(() => !document.querySelector(".execution-process--running"));
      assert.equal(await page.locator('.msg--assistant :is(.msg__header, .waiting-indicator, img[src="/app-icon.png"])').count(), 0);
      assert.equal(await header.getAttribute("aria-expanded"), "false");
      assert.equal(await process.locator(".toolcall, .execution-process__body").count(), 0);
      assert.doesNotMatch(await header.textContent(), /部分|失败|项操作|待确认/);
      assert.equal(await page.locator(".session-header [role=status]").count(), 0);
      const hasIssue = scenario === "failed" || scenario === "partial";
      assert.equal(await page.locator(".execution-notice").count(), hasIssue ? 1 : 0);
      assert.equal(await page.locator(".chatview__error-banner").count(), 0, "a terminal failure must have only one presentation");
      if (hasIssue) {
        const notice = page.locator(".execution-notice");
        assert((await notice.textContent()).includes(scenario === "partial" ? "文件保存失败" : "连接中断"));
        if (scenario === "partial") {
          assert.equal(await notice.locator(".execution-notice__copy p").textContent(), "没有写入权限。");
        }
        const surface = await notice.evaluate(element => {
          const style = getComputedStyle(element);
          return [style.backgroundColor, style.borderTopWidth, style.boxShadow];
        });
        assert.deepEqual(surface, ["rgba(0, 0, 0, 0)", "0px", "none"], "The notice sits on the transcript surface");
        const order = await page.locator(".msg--assistant").last().evaluate(element => {
          const answer = element.querySelector(".markdown-body"), notice = element.querySelector(".execution-notice");
          return Boolean(answer && notice && (answer.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING));
        });
        assert(order, "the retained answer precedes its result notice");
      }
      const geometry = await process.evaluate(element => {
        const box = element.getBoundingClientRect(), marker = element.querySelector(".execution-process__status");
        const button = element.querySelector(".execution-process__header").getBoundingClientRect();
        return { x: box.x, right: box.right, width: box.width, buttonWidth: button.width,
          overflow: document.documentElement.scrollWidth > innerWidth + 1, clipped: element.scrollWidth > element.clientWidth + 1,
          hasMarker: Boolean(marker) };
      });
      assert(!geometry.overflow && !geometry.clipped && geometry.x >= 0 && geometry.right <= width + 1);
      assert.equal(geometry.hasMarker, false, "the process disclosure never repeats a terminal warning");
      assert(geometry.buttonWidth <= geometry.width, "the compact disclosure fits the transcript");
      assert.doesNotMatch(await header.textContent(), /查看过程|收起过程/);
      assert.equal(await header.getAttribute("title"), "查看执行记录");
      await page.screenshot({ path: join(output, `${scenario}-${width}-${theme}.png`) });
      await header.click({ position: { x: geometry.buttonWidth - 6, y: 15 } });
      const records = process.locator(".execution-process__body");
      const recovered = ["recovered", "failed"].includes(scenario);
      assert.equal(await records.locator(".toolcall").count(), recovered ? 1 : 2);
      assert.equal(await records.locator(".toolcall__status-mark, .toolcall__status-label").count(), 0);
      assert.doesNotMatch(await records.textContent(), /项失败操作|项操作结果待确认/);
      if (recovered) {
        assert.equal(await records.locator('[data-tool-call-id="query-1"]').count(), 0);
        assert.doesNotMatch(await records.textContent(), /首次连接超时/);
      } else {
        const tool = records.locator(`[data-tool-call-id="${scenario === "partial" ? "query-2" : "query-1"}"]`);
        await tool.click();
        await records.getByText(scenario === "partial" ? "报告目录无写入权限" : "首次连接超时", { exact: true }).waitFor();
        assert.equal(await tool.getAttribute("aria-expanded"), "true");
        await tool.click();
      }
      if (width === 1440) {
        await page.locator('.sidebar__conv[data-session-id="review-other"] .sidebar__conv-select').click();
        await page.locator('.sidebar__conv[data-session-id="review-conversation"] .sidebar__conv-select').click();
        await page.locator(".execution-process__body").waitFor();
      }
      evidence.push({ scenario, width, height, theme, geometry });
    }
  }
  for (const scenario of ["all-failed", "blocked-file", "unfinished", "history", "uncertain-send", "browser-upload", "uncertain-browser-upload"]) {
    console.log(`Checking ${scenario}`);
    await page.setViewportSize({ width: 1280, height: 800 }); await page.goto(`${base}&theme=light`);
    await page.locator(".session-header").waitFor(); await setup(scenario); await settle(scenario);
    const header = page.getByRole("button", { name: /查看过程$/ });
    await header.waitFor();
    assert.equal(await header.locator(".execution-process__status, .waiting-indicator").count(), 0);
    assert.equal(await page.locator(".session-header [role=status]").count(), 0);
    const notice = page.locator(".execution-notice");
    assert.equal(await notice.count(), ["all-failed", "blocked-file", "unfinished", "uncertain-send", "browser-upload", "uncertain-browser-upload"].includes(scenario) ? 1 : 0);
    if (scenario === "unfinished") {
      await notice.getByText("文件保存结果待确认").waitFor();
      assert.equal(await page.getByRole("button", { name: "重新执行", exact: true }).count(), 0);
    }
    if (["unfinished", "history"].includes(scenario)) {
      await page.getByText("这里保留已经整理好的查询结果。", { exact: true }).waitFor();
      await header.focus();
      await header.press("Enter");
      await page.locator('[data-tool-call-id="query-2"]').click();
      assert.equal(await page.locator(".tool-detail__status--pending").textContent(), "结果待确认");
      if (scenario === "history") await page.getByText("历史记录缺少这项操作的完成回执。", { exact: true }).waitFor();
    }
    if (scenario === "blocked-file") {
      assert.match(await notice.locator(".execution-notice__copy p").textContent(), /^没有写入权限。$/);
    }
    if (scenario === "browser-upload") {
      assert.equal(await notice.locator(".execution-notice__copy strong").textContent(), "文件上传失败");
    }
    if (["uncertain-send", "uncertain-browser-upload"].includes(scenario)) {
      assert.match(await notice.textContent(), /结果待确认/);
      assert.match(await notice.textContent(), /避免重复操作/);
    }
    if (scenario === "uncertain-send") {
      const before = await page.evaluate(() => window.workbenchCalls.filter(call => call.command === "review_send").length);
      assert.equal(await page.getByRole("button", { name: /^(检查并继续|重试|重新执行)$/ }).count(), 0);
      await notice.getByRole("button", { name: "查看详情" }).click();
      assert.equal(await page.evaluate(() => window.workbenchCalls.filter(call => call.command === "review_send").length), before);
      assert.equal(await page.locator(".msg__continuation-event").count(), 0);
    }
  }
  for (const [width, height, theme] of [[1280, 800, "light"], [390, 844, "dark"]]) {
    const scenario = "mixed-delivery";
    console.log(`Checking ${scenario} ${width} ${theme}`);
    await page.setViewportSize({ width, height }); await page.goto(`${base}&theme=${theme}`);
    await page.locator(".session-header").waitFor();
    if (width < 720) await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
    await setup(scenario); await settle(scenario);
    const notice = page.locator(".execution-notice");
    const header = page.locator(".execution-process__header");
    await notice.waitFor();
    assert.equal(await notice.locator("strong").textContent(), "操作结果待确认");
    assert.equal(await notice.locator("p").textContent(), "发布操作、文件上传失败。另有文件上传结果待确认，请先核对，避免重复操作。");
    assert(await notice.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1));
    assert.equal(await header.getAttribute("aria-expanded"), "false");

    const details = notice.getByRole("button", { name: "查看详情", exact: true });
    if (width < 720) await details.press("Enter");
    else await details.click();
    const panel = page.locator(".tool-side-panel");
    await panel.getByRole("heading", { name: "上传附件一", exact: true }).waitFor();
    assert.equal(await panel.locator(".tool-detail__status--pending").textContent(), "结果待确认");
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    await panel.getByRole("button", { name: "收起工作区", exact: true }).click();
    evidence.push({ scenario, width, height, theme, detail: "upload-unknown" });
  }
  // Goal actions are driven by the runtime event, never by a message or a generic failure.
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 810 });
    await page.goto(base);
    await page.locator(".session-header").waitFor();
    if (width < 720) await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
    const goal = page.getByRole("group", { name: "长期目标" });
    assert.equal(await goal.count(), 0);
    const updateGoal = status => page.evaluate(async status => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const store = useSessionStore.getState();
      store.applyUpdate({ __sessionId: store.sessionId, sessionUpdate: "goal_updated", status,
        goal_id: status === "cleared" ? "" : "goal-review", objective: "整理资料并检查交付结果", token_budget: 10000 });
    }, status);
    await updateGoal("user_paused");
    await goal.waitFor();
    assert(await goal.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1));
    const editGoal = goal.getByRole("button", { name: "编辑", exact: true });
    assert(await goal.locator("span").first().evaluate(el => el.clientWidth >= 90));
    await editGoal.click();
    await page.waitForFunction(() => document.querySelector(".echo-composer__input")?.value === "/goal 整理资料并检查交付结果 --budget 10000");
    assert.equal(await page.evaluate(() => window.workbenchCalls.filter(c => c.command === "review_send").length), 0);
    await updateGoal("cleared");
    await goal.waitFor({ state: "detached" });
    const draft = page.locator(".echo-composer__input");
    assert.equal(await draft.inputValue(), "/goal 整理资料并检查交付结果 --budget 10000");
    await draft.fill("");
  }
  assert.deepEqual(errors, []);
  writeFileSync(join(output, "evidence.json"), JSON.stringify({ layouts: evidence, errors }, null, 2));
  console.log(JSON.stringify({ ok: true, output, layouts: evidence.length, checks: ["explicit process outcome", "alternate recovery", "single runtime error", "delivery impact", "uncertain side effect", "mixed delivery detail", "history", "retained records", "no replay on uncertainty", "goal controls and draft", "session restoration"], errors }, null, 2));
} catch (error) {
  if (page) {
    await page.screenshot({path: join(output, "failure.png")}).catch(() => {});
    writeFileSync(join(output, "failure-text.txt"), await page.locator("body").innerText().catch(() => "unavailable"));
    console.error("Page errors:", await page.evaluate(() => ({titles: [...document.querySelectorAll(".execution-process__title")].map(e => e.textContent), processes: document.querySelectorAll(".execution-process").length})).catch(() => null));
  }
  throw error;
} finally { await browser?.close(); await server.close(); }
