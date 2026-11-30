import assert from "node:assert/strict";
import { join } from "node:path";

/** Exercise receipt updates and reading intent in the production ChatView. */
export async function validateExecutionProgressInteractions(page, base, output) {
  const reset = async (theme = "light") => {
    await page.goto(`${base}/__ui-review?surface=execution&state=running&theme=${theme}`);
    await page.locator('[data-execution-ready="true"]').waitFor();
  };
  const tool = (id, status = "completed", kind = "bash") => ({
    kind: "tool_call", toolCall: { toolCallId: id, kind, title: id, status, content: [] },
  });
  const set = async (parts, complete = false) => {
    await page.evaluate(async ({ parts, complete }) => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const store = useSessionStore.getState();
      const id = store.streamingMessageId ?? [...store.messages].reverse().find(message => message.role === "assistant")?.id;
      const promptId = store.messages.find(message => message.id === id)?.promptId;
      // Complete through the actual ACK rail below, after installing an open
      // message. Pre-closing it would make the ACK look like a replay duplicate.
      store.setMessages([{ id, role: "assistant", complete: false, promptId,
        startedAt: Date.now() - 5000, lastActivityAt: Date.now(), stopReason: complete ? "end_turn" : undefined, parts }]);
      if (complete) store.markComplete({ sessionId: store.sessionId, promptId: promptId ?? "", stopReason: "end_turn" });
    }, { parts, complete });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  const later = ["one", "two", "three"].map(id => tool(id));

  const statusGeometry = selector => page.locator(selector).evaluate(element => {
    const box = element.getBoundingClientRect();
    const body = element.closest(".msg__body").getBoundingClientRect();
    const style = getComputedStyle(element);
    return { x: box.x - body.x, y: box.y - body.y, height: box.height,
      font: [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight, style.color] };
  });
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    await page.setViewportSize({ width, height: 800 });
    await reset(theme);
    await set([]);
    const waiting = await statusGeometry(".msg__loading-main");
    const thought = { kind: "thought", text: "仅在展开后显示的思考内容。" };
    const progress = { kind: "text", streamId: "public-progress", text: "我先检查工作区，再整理可用资料。" };
    const running = { ...tool("check-workspace", "in_progress", "read_file"), streamId: "workspace" };
    const completed = { ...running, toolCall: { ...running.toolCall, status: "completed" } };
    const header = page.locator(".execution-process__header");
    const excerpt = page.getByLabel("当前阶段进展", { exact: true }).locator("p");
    await set([thought]);
    await header.getByText("正在思考", { exact: true }).waitFor();
    assert.deepEqual(await statusGeometry(".execution-process__title"), waiting, "waiting and thinking share the same text baseline and style");

    await set([thought, running, progress]);
    assert.equal(await excerpt.textContent(), progress.text);
    const readerStatus = await statusGeometry(".execution-process__title");
    const progressGeometry = await statusGeometry(".execution-process__excerpt p");
    assert.equal(readerStatus.x, progressGeometry.x, "the quiet status aligns with the prose");
    assert.deepEqual(readerStatus.font.slice(0, 4), waiting.font.slice(0, 4));
    assert.notEqual(readerStatus.font[4], waiting.font[4], "the ordinary status has muted emphasis");
    assert(progressGeometry.y < readerStatus.y, "the current status follows the live entries");
    assert(parseFloat(progressGeometry.font[1]) > parseFloat(waiting.font[1]), "public updates lead the lighter operation rows");
    assert.notEqual(progressGeometry.font[4], waiting.font[4], "public and operational content have distinct emphasis");
    assert.deepEqual((await statusGeometry(".toolcall--activity .toolcall__title")).font, waiting.font, "tool labels also share the baseline typography");
    await page.screenshot({ path: join(output, `steady-progress-${theme}.png`) });

    await set([thought, completed, progress]);
    await header.getByText("正在生成回复", { exact: true }).waitFor();
    assert.deepEqual((await statusGeometry(".execution-process__title")).font, readerStatus.font);
    assert.equal(await page.locator(".msg__writing").count(), 0);
    await set([thought, completed, progress, { ...tool("check-sources", "in_progress"), streamId: "sources" }]);
    assert.equal(await excerpt.textContent(), progress.text, "changing tool streams keeps the latest public progress in place");
    assert.deepEqual((await statusGeometry(".execution-process__title")).font, readerStatus.font);

    const nextProgress = { ...progress, streamId: "next-update", text: "资料已找到，接下来核对日期。" };
    await set([thought, progress, completed, nextProgress, { ...tool("check-date", "in_progress"), streamId: "dates" }]);
    const orderedRows = await page.getByRole("list", { name: "执行进展" }).locator(":scope > li").allTextContents();
    assert.equal(orderedRows[0], progress.text);
    assert.match(orderedRows[1], /check-workspace/);
    assert.equal(orderedRows[2], nextProgress.text);
    assert.match(orderedRows[3], /check-date/);
    const current = page.locator(".execution-process__activity--current > button");
    assert.match(await current.textContent(), /运行命令.*check-date/);
    assert.doesNotMatch(await current.textContent(), /运行中/);
    assert.match(await current.getAttribute("aria-label"), /运行中$/);
    assert.equal(await header.locator(".execution-process__meta").count(), 0);
    assert.equal(await header.locator(".execution-process__chevron").isVisible(), true);
    const currentIcon = current.locator(".toolcall__activity-icon");
    assert.equal(await currentIcon.evaluate(el => getComputedStyle(el).animationName), "none");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    assert.equal(await currentIcon.evaluate(el => getComputedStyle(el).animationName), "execution-activity-highlight");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.screenshot({ path: join(output, `ordered-progress-${theme}.png`) });

    const answer = { kind: "text", phase: "final_answer", text: "资料已核对。以下是整理后的结果。" };
    await set([thought, completed, progress, answer]);
    await header.getByText("正在生成回复", { exact: true }).waitFor();
    assert.equal(await page.getByText(progress.text, { exact: true }).count(), 1, "unclassified public text remains readable");
    assert.equal(await page.locator(".execution-process__live").count(), 1, "the earlier operation remains in the live transcript");
    await page.mouse.move(0, 0);
    await set([thought, completed, progress, answer], true);
    await page.locator(".execution-process--compact").waitFor();
    const elapsed = await statusGeometry(".execution-process__meta");
    assert.equal(elapsed.y, waiting.y, "elapsed time keeps the vertical status baseline");
    assert.deepEqual(elapsed.font.slice(0, 4), waiting.font.slice(0, 4));
    assert.match(elapsed.font[4], /^rgb\((\d+), \1, \1\)$/, "the elapsed time uses a neutral gray in both themes");
    const alignment = await header.evaluate(el => {
      const time = el.querySelector(".execution-process__meta");
      const answer = el.closest(".msg__body").querySelector(".markdown-body > div > p");
      const arrow = el.querySelector(".execution-process__chevron");
      return { offset: time.getBoundingClientRect().left - answer.getBoundingClientRect().left,
        arrowColor: getComputedStyle(arrow).color };
    });
    assert(Math.abs(alignment.offset) <= 0.5, "elapsed time aligns with the answer text");
    assert.equal(alignment.arrowColor, elapsed.font[4]);
    assert.equal(await header.getAttribute("title"), "查看过程");
    const summaryText = (await header.textContent()).trim();
    assert.match(summaryText, /^用时 \d+ 秒$/);
    const arrow = header.locator(".lucide-chevron-right");
    assert.equal(await arrow.count(), 1);
    await header.focus();
    await page.keyboard.press("Enter");
    assert.equal(await header.getAttribute("aria-expanded"), "true");
    assert.equal(await header.getAttribute("title"), "收起过程");
    assert.equal((await header.textContent()).trim(), summaryText);
    assert.notEqual(await arrow.evaluate(el => getComputedStyle(el).transform), "none");
    await page.keyboard.press("Enter");
    assert.equal(await header.getAttribute("aria-expanded"), "false");
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  await reset();
  const weatherIntro = { kind: "text", text: "我来查一下北京的实时天气。", streamId: "weather-discovery" };
  const discovery = { kind: "tool_call", streamId: "weather-discovery", toolCall: {
    toolCallId: "weather-tools", kind: "other", toolName: "search_tool", title: 'Search tools: "weather"',
    status: "completed", content: [],
  } };
  await set([weatherIntro, discovery]);
  const discoveryRow = await page.locator('[data-tool-call-id="weather-tools"]').elementHandle();
  const forecast = { kind: "tool_call", streamId: "weather-query", toolCall: {
    toolCallId: "weather-query", kind: "other", toolName: "use_tool", title: "echoagent-live-info__weather_forecast",
    rawInput: { variant: "UseTool", tool_name: "echoagent-live-info__weather_forecast", tool_input: { location: "北京" } },
    status: "in_progress", content: [],
  } };
  await set([weatherIntro, discovery, forecast]);
  const weatherTimeline = page.getByRole("list", { name: "执行进展", exact: true });
  const weatherRows = await weatherTimeline.locator(":scope > li").allTextContents();
  assert.equal(weatherRows[0], weatherIntro.text);
  assert.match(weatherRows[1], /查找可用工具/);
  assert.match(weatherRows[2], /查询天气.*北京/);
  assert.doesNotMatch(weatherRows[2], /运行中/);
  assert(await discoveryRow.evaluate(el => el.isConnected), "the new query retains the earlier discovery row");
  await page.screenshot({ path: join(output, "weather-running.png") });
  const receipt = { ...forecast, toolCall: { ...forecast.toolCall, status: "completed" } };
  const weatherAnswer = { kind: "text", phase: "final_answer", text: "北京当前天气。", streamId: "weather-answer" };
  await set([weatherIntro, discovery, receipt, weatherAnswer]);
  assert.equal(await weatherTimeline.locator(":scope > li").count(), 3, "the weather process stays visible while the answer streams");
  await set([weatherIntro, discovery, receipt, weatherAnswer], true);
  await weatherTimeline.waitFor({ state: "detached" });
  await page.getByRole("button", { name: /查看过程$/ }).waitFor();
  await page.screenshot({ path: join(output, "weather-complete.png") });
  await page.getByRole("button", { name: /查看过程$/ }).click();
  assert.equal(await page.getByRole("region", { name: "执行过程详情" }).locator(".toolcall").count(), 2);

  await reset();
  const search = { kind: "text", phase: "commentary", text: "我先查找资料，核对本体论的定义和出处。" };
  const failedSearch = { kind: "tool_call", toolCall: {
    toolCallId: "search-invalid", kind: "web_search", title: "本体 是什么", status: "failed",
    failureCode: "invalid_arguments", content: [{ type: "text", text: "本次搜索缺少查询参数。" }],
  } };
  const retry = { kind: "tool_call", toolCall: {
    toolCallId: "search-retry", kind: "web_search", title: "本体论 定义与出处", status: "in_progress", content: [],
  } };
  await set([search, failedSearch, retry]);
  const failedRow = page.getByRole("button", { name: /本体 是什么 参数不完整或无效$/ });
  assert.doesNotMatch(await failedRow.textContent(), /参数不完整或无效/);
  assert.equal(await failedRow.locator(".toolcall__status-mark--failed").count(), 1);
  await page.screenshot({ path: join(output, "quiet-search-progress.png") });
  await failedRow.focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.locator(".tool-detail__status").innerText(), "参数不完整或无效");
  await page.getByText("本次搜索缺少查询参数。", { exact: true }).waitFor();
  await page.getByRole("button", { name: "关闭面板", exact: true }).click();

  await page.setViewportSize({ width: 1024, height: 680 });
  await reset();
  const firstUpdate = { kind: "text", phase: "commentary", streamId: "first-update",
    text: "我先核对项目资料。\n\n- 核对配置\n- 整理校验结果" };
  const middle = Array.from({ length: 14 }, (_, index) => [
    tool("operation-" + index), { kind: "text", phase: "commentary", text: "已核对第 " + (index + 1) + " 项资料。", streamId: "update-" + index },
  ]).flat();
  const recentUpdate = { ...firstUpdate, streamId: "recent-update", text: "已汇总项目资料。\n\n- 核对配置\n- 整理校验结果" };
  await set([firstUpdate, ...middle, recentUpdate]);
  const scroll = page.locator(".chatview__scroll");
  await scroll.evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
    element.scrollTop = (element.scrollHeight - element.clientHeight) / 2;
    element.dispatchEvent(new Event("scroll"));
  });
  const returnToLatest = page.getByRole("button", { name: "回到最新消息", exact: true });
  await returnToLatest.waitFor();
  const readTop = await scroll.evaluate(el => el.scrollTop);
  const original = await page.getByText("已汇总项目资料。", { exact: true }).elementHandle();
  const live = page.getByRole("list", { name: "执行进展", exact: true });
  const additional = { kind: "text", phase: "commentary", text: "所有资料已核对，正在整理结果。", streamId: "last-update" };
  await set([firstUpdate, ...middle, recentUpdate, additional]);
  assert.equal(await live.locator(":scope > li").count(), 12, "live progress stays bounded while reading");
  assert(await original.evaluate(el => el.isConnected), "appending updates keeps the earlier prose node");
  assert.equal(await live.getByText("核对配置", { exact: true }).count(), 1, "Markdown paragraphs and lists stay readable");
  assert(Math.abs(await scroll.evaluate(el => el.scrollTop) - readTop) <= 1, "new entries do not move a reader reviewing earlier output");
  const threaded = { kind: "text", phase: "final_answer", text: "这是完整结果。" };
  await set([firstUpdate, ...middle, recentUpdate, additional, threaded]);
  assert.equal(await live.locator(":scope > li").count(), 12, "streaming the final answer keeps the reader's window");
  await returnToLatest.click();
  await set([firstUpdate, ...middle, recentUpdate, additional, threaded], true);
  await live.waitFor({ state: "detached" });
  await page.getByRole("button", { name: /查看过程$/ }).click();
  assert.equal(await page.getByRole("region", { name: "执行过程详情" }).locator(".toolcall").count(), 14);
  await page.getByRole("region", { name: "执行过程详情" }).getByText("我先核对项目资料。", { exact: true }).waitFor();

  await reset();
  await set([tool("slow-a", "in_progress"), tool("slow-b", "in_progress"), ...later]);
  assert.equal(await page.locator(".execution-process__live .toolcall--run").count(), 2,
    "all parallel operations stay visible, with just one receiving the current highlight");
  assert.equal(await page.locator(".execution-process__activity--current").count(), 1);
  await page.locator(".execution-process__header").click();
  assert.equal(await page.locator(".execution-process__body .toolcall--run").count(), 2);

  await reset();
  const reads = [tool("read-a", "completed", "read_file"), tool("read-b", "completed", "read_file")];
  await set(reads);
  const group = await page.locator(".execution-process__activity-group").elementHandle();
  await group.focus();
  await set([...reads, tool("read-c", "completed", "read_file"), ...later]);
  assert(await group.evaluate(el => el === document.activeElement), "a focused group must retain its DOM node");
  assert.match(await group.textContent(), /文件读取 · 2 次操作/);
  const corrected = reads.map(part => part.toolCall.toolCallId === "read-b"
    ? { ...part, toolCall: { ...part.toolCall, status: "failed" } } : part);
  await set([...corrected, ...later]);
  assert(await group.evaluate(el => el === document.activeElement));
  assert.match(await group.textContent(), /1 项失败/, "retaining a group must still display updated receipts");
  await set([...corrected, ...later], true);
  assert(await group.evaluate(el => el === document.activeElement));
  await group.evaluate(el => el.blur());
  await page.locator(".execution-process__live").waitFor({ state: "detached" });

  for (const grouped of [false, true]) {
    await reset();
    const parts = grouped ? reads : [tool("selected")];
    await set(parts);
    const label = page.locator(grouped ? ".execution-process__activity-group > span" : ".toolcall__title").first();
    const selected = await label.textContent();
    await label.evaluate(el => {
      const range = document.createRange(); range.selectNodeContents(el);
      const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await set([...parts, ...later]);
    assert.equal(await page.evaluate(() => document.getSelection().toString()), selected);
    await set([...parts, ...later, { kind: "text", phase: "final_answer", text: "已整理结果。" }], true);
    assert.equal(await page.evaluate(() => document.getSelection().toString()), selected);
    await page.evaluate(() => {
      document.getSelection().removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    await page.locator(".execution-process__live").waitFor({ state: "detached" });
  }

  await reset();
  await set([tool("waiting-focus", "in_progress")]);
  const focused = await page.locator('[data-tool-call-id="waiting-focus"]').elementHandle();
  await focused.focus();
  for (const kind of ["question", "permission"]) {
    await page.evaluate(async kind => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const { sessionId } = useSessionStore.getState();
      if (kind === "question") {
        const { useQuestionStore } = await import("/src/stores/question-store.ts");
        useQuestionStore.getState().request({ requestId: "progress-question", sessionId, toolCallId: "waiting-focus", title: "确认范围", mode: "default",
          questions: [{ id: "scope", question: "需要检查哪些资料？", options: [], multiSelect: false }] });
      } else {
        const { usePermissionStore } = await import("/src/stores/permission-store.ts");
        usePermissionStore.getState().request({ requestId: "progress-permission", sessionId, toolCallId: "waiting-focus", toolKind: "read_file", title: "读取资料",
          options: [{ optionId: "allow", title: "允许一次", kind: "allow_once" }] });
      }
    }, kind);
    await page.locator(".execution-process__title").getByText(kind === "question" ? "等待你补充信息" : "等待你批准操作", { exact: true }).waitFor();
    assert.equal(await page.locator(".execution-process__header").getAttribute("aria-expanded"), "false");
    assert(await focused.evaluate(el => el === document.activeElement), "waiting must not replace the focused live action");
    await page.evaluate(async kind => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const { sessionId } = useSessionStore.getState();
      if (kind === "question") {
        const { useQuestionStore } = await import("/src/stores/question-store.ts");
        useQuestionStore.getState().dismiss("progress-question", sessionId);
      } else {
        const { usePermissionStore } = await import("/src/stores/permission-store.ts");
        usePermissionStore.getState().dismiss("progress-permission", sessionId);
      }
    }, kind);
  }

  await reset();
  const command = "pnpm test -- --project ui";
  await set([{ kind: "tool_call", toolCall: { ...tool("command").toolCall, title: "Run test", rawInput: { command } } }]);
  const commandButton = page.getByRole("button", { name: `bash ${command} 完成`, exact: true });
  assert.match(await commandButton.getAttribute("title"), /pnpm test -- --project ui/);
  assert.match(await commandButton.textContent(), /pnpm test -- --project ui/);

  await reset();
  const unknown = { kind: "tool_call", toolCall: { toolCallId: "unknown", kind: "other", toolName: "computer_click", title: "点击按钮", status: "failed",
    content: [{ type: "text", text: '{"status":"result_unknown","receiptId":"action-1"}' }] } };
  await set([unknown, ...later]);
  assert.match(await page.locator(".execution-process__attention").textContent(), /1 项操作结果待确认/);
  await page.locator(".execution-process__header").click();
  assert.equal(await page.locator(".execution-process__metrics").textContent(), "已完成 3 项操作 · 1 项结果待确认");
  assert.equal(await page.locator(".toolcall--err").count(), 0);
  await page.locator(".execution-process__header").click();
  await set([unknown, ...later, { kind: "text", phase: "final_answer", text: "请核验点击结果。" }], true);
  assert.match(await page.locator(".execution-notice").textContent(), /电脑操作结果待确认/);
  await page.screenshot({ path: join(output, "pending-desktop-outcome.png") });
  await set([unknown, ...later, { kind: "tool_call", toolCall: { toolCallId: "verified", kind: "other", toolName: "automation_complete", title: "核验成果", status: "completed",
    content: [{ type: "text", text: '{"task":{"phase":"completed","receipts":[{"id":"action-1"}]}}' }] } }], true);
  await page.locator(".execution-notice").waitFor({ state: "detached" });
  await page.locator(".execution-process__header").click();
  await page.getByRole("button", { name: /点击按钮 后续任务已核验$/ }).click();
  assert.equal(await page.locator(".tool-detail__status").textContent(), "后续任务已核验");

  for (const [context, query] of [["ordinary", ""], ["project", "&project=1"],
    ["browser", "&automationMode=browser_use"], ["desktop", "&automationMode=computer_use"]]) {
    await page.goto(`${base}/__ui-review?surface=execution&state=running&theme=light${query}`);
    await page.locator('[data-execution-ready="true"]').waitFor();
    const analysis = { kind: "thought", text: "核对来源并保留依据。", streamId: "unified" };
    await set([analysis]);
    const header = page.locator(".execution-process__header");
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    await header.click();
    await page.getByText(analysis.text, { exact: true }).waitFor();
    assert.equal(await page.locator(".execution-process__stage-heading").count(), 0);
    assert.equal(await page.getByText("分析详情", { exact: true }).count(), 0);
    if (context === "project") await page.getByRole("button", { name: "资料核对项目", exact: true }).waitFor();
    await page.screenshot({ path: join(output, `unified-${context}-analysis.png`) });
    await header.click();
    if (context === "browser" || context === "desktop") {
      const native = { kind: "tool_call", toolCall: { toolCallId: "native-between-turns", kind: "other",
        toolName: context === "browser" ? "browser_snapshot" : "computer_screenshot", title: "读取应用界面", status: "in_progress", content: [] } };
      await set([tool("model-ended", "in_progress", "read_file"), native], true);
      await page.locator(".execution-process--running").waitFor();
      assert.equal(await page.locator(".execution-notice").count(), 0, "native work continues without a false empty-answer notice");
      await header.click();
      await page.getByLabel("应用操作情况", { exact: true }).waitFor();
      assert.doesNotMatch(await page.locator(".execution-process").innerText(), /原生控件|鼠标键盘后备|general-purpose/);
      const nativeRow = page.locator('.execution-process [data-tool-call-id="native-between-turns"]');
      const endedRow = page.locator('.execution-process [data-tool-call-id="model-ended"]');
      assert.match(await nativeRow.innerText(), /运行中/);
      assert.match(await endedRow.innerText(), /结果待确认/);
      await nativeRow.click();
      assert.equal(await page.locator(".tool-detail__status").innerText(), "运行中", "native record and detail agree between model turns");
      await page.getByRole("button", { name: "关闭面板", exact: true }).click();
      await endedRow.click();
      assert.equal(await page.locator(".tool-detail__status").innerText(), "结果待确认", "native activity cannot revive the model's old file operation");

      await page.goto(`${base}/__ui-review?surface=execution&state=running&theme=light${query}`);
      await page.locator('[data-execution-ready="true"]').waitFor();
      const ongoing = tool("model-active", "in_progress", "read_file");
      await set([native, ongoing]);
      await page.evaluate(() => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (command, args) => {
          const result = await invoke(command, args);
          return command === "automation_status" ? { ...result, paused: true,
            task: { ...result.task, phase: "paused", authorized: false } } : result;
        };
        window.dispatchEvent(new Event("focus"));
      });
      await page.locator(".execution-process__native-status").waitFor();
      assert.match(await page.locator(".execution-process__native-status").innerText(), /应用操作已中断，本轮其他处理仍在继续/);
      assert.equal(await page.locator(".execution-process--running").count(), 1);
      assert.equal(await page.locator(".execution-process__live .toolcall--run").count(), 1);
      await page.locator(".execution-process__header").click();
      await nativeRow.click();
      assert.equal(await page.locator(".tool-detail__status").innerText(), "结果待确认");
      await page.getByRole("button", { name: "关闭面板", exact: true }).click();
      await page.locator('.execution-process [data-tool-call-id="model-active"]').click();
      assert.equal(await page.locator(".tool-detail__status").innerText(), "运行中", "native pause leaves file work live in records and details");
      await set([native, ongoing], true);
      await page.locator(".execution-process--stopped").waitFor();
      assert.equal(await page.locator(".execution-process .toolcall--run").count(), 0);
      assert.equal(await page.locator(".tool-detail__status").innerText(), "结果待确认");
      await page.screenshot({ path: join(output, `unified-${context}-ownership.png`) });
    }
  }

  await reset();
  const planned = { ...tool("single-stage"), stageTitle: "核对唯一计划阶段" };
  await set([planned], true);
  await page.locator(".execution-process__header").click();
  await page.getByRole("heading", { name: "核对唯一计划阶段", exact: true }).waitFor();
  await page.screenshot({ path: join(output, "completed-plan-heading.png") });

  await reset();
  const sameName = ["frontend", "backend"].map(directory => ({ kind: "tool_call", toolCall: {
    toolCallId: directory, kind: "read_file", title: `Read /review/isolated-EchoAgent/${directory}/config.ts`, status: "completed", content: [],
    rawInput: { path: `/review/isolated-EchoAgent/${directory}/config.ts` },
  } }));
  await set(sameName, true);
  await page.locator(".execution-process__header").click();
  for (const directory of ["frontend", "backend"]) {
    const row = page.getByRole("button", { name: `read_file ${directory}/config.ts 完成`, exact: true });
    await row.waitFor();
    assert.match(await row.getAttribute("title"), new RegExp(`${directory}/config.ts`));
  }
  await page.screenshot({ path: join(output, "full-record-file-paths.png") });

  await page.setViewportSize({ width: 1024, height: 680 });
  await reset();
  const longProgress = Array.from({ length: 80 }, (_, index) => tool(`long-operation-${index}`));
  const ending = { kind: "text", phase: "final_answer", text: "核对完成，以下是结果。" };
  await set([...longProgress, ending]);
  const longLive = page.locator(".execution-process__live");
  const longScroll = page.locator(".chatview__scroll");
  assert.equal(await longLive.locator(".execution-process__activity").count(), 12);
  const readingRows = await longLive.locator("[data-tool-call-id]").evaluateAll(rows => rows.map(row => row.dataset.toolCallId));
  const longReadingTop = await longScroll.evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
    element.scrollTop = (element.scrollHeight - element.clientHeight) / 2;
    element.dispatchEvent(new Event("scroll"));
    return element.scrollTop;
  });
  assert(longReadingTop > 0);
  const resumeLongProgress = page.getByRole("button", { name: "回到最新消息", exact: true });
  await resumeLongProgress.waitFor();
  await set([...longProgress, tool("late-operation"), ending], true);
  assert.deepEqual(await longLive.locator("[data-tool-call-id]").evaluateAll(rows => rows.map(row => row.dataset.toolCallId)), readingRows);
  assert.ok(Math.abs(await longScroll.evaluate(element => element.scrollTop) - longReadingTop) <= 2);
  await resumeLongProgress.click();
  await longLive.waitFor({ state: "detached" });
  await page.locator(".execution-process__header").click();
  assert.equal(await page.locator(".execution-process__body .toolcall").count(), 81);

  await page.goto(`${base}/__ui-review?surface=execution&state=error&theme=light`);
  await page.locator(".execution-notice").waitFor();
  assert.equal(await page.locator(".chatview__error-banner").count(), 0, "owned runtime errors have one recovery surface");
  assert.equal(await page.getByText("本轮未能继续", { exact: true }).count(), 1);
}
