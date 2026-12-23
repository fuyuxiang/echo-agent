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
  await page.setViewportSize({ width: 1280, height: 800 });
  const header = page.locator(".execution-process__header");
  await reset();
  await set([tool("waiting-focus", "in_progress")]);
  for (const kind of ["question", "permission"]) {
    const pending = open => page.evaluate(async ({ kind, open }) => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const { sessionId } = useSessionStore.getState();
      const requestId = "progress-review-" + kind;
      if (kind === "question") {
        const { useQuestionStore } = await import("/src/stores/question-store.ts");
        const questions = useQuestionStore.getState();
        if (open) questions.request({ requestId, sessionId, toolCallId: "waiting-focus", title: "确认范围", mode: "default",
          questions: [{ id: "scope", question: "需要核对哪些资料？", options: [], multiSelect: false }] });
        else questions.dismiss(requestId, sessionId);
      } else {
        const { usePermissionStore } = await import("/src/stores/permission-store.ts");
        const permissions = usePermissionStore.getState();
        if (open) permissions.request({ requestId, sessionId, toolCallId: "waiting-focus", toolKind: "read_file", title: "读取资料",
          options: [{ optionId: "allow", title: "允许一次", kind: "allow" }] });
        else permissions.dismiss(requestId, sessionId);
      }
    }, { kind, open });
    await pending(true);
    const card = kind === "question"
      ? page.getByRole("heading", { name: "需要核对哪些资料？", exact: true })
      : page.getByRole("button", { name: "允许一次", exact: true });
    await card.waitFor();
    await page.locator(".execution-process--waiting").waitFor();
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    assert.equal(await header.locator(".waiting-indicator").count(), 0);
    assert.equal(await header.getByRole("status").count(), 0);
    await header.click();
    const records = page.getByRole("region", { name: "执行过程详情" });
    assert.equal(await records.locator(".toolcall").count(), 1);
    assert.doesNotMatch(await records.textContent(), /待授权|等待你|结果待确认|需要核对哪些资料/);
    assert.equal(await card.count(), 1);
    await header.click();
    await pending(false);
    await header.locator(".waiting-indicator").waitFor();
  }

  await set([
    tool("review-send-pending", "in_progress", "send_message"),
    { kind: "text", phase: "final_answer", text: "报告已整理。" },
  ], true);
  const notice = page.locator(".execution-notice");
  await notice.filter({ hasText: "消息发送结果待确认" }).waitFor();
  await header.click();
  const records = page.getByRole("region", { name: "执行过程详情" });
  assert.equal(await records.locator('[data-tool-call-id="review-send-pending"]').count(), 1);
  assert.doesNotMatch(await records.textContent(), /结果待确认|检查并继续/);
  assert.equal(await notice.count(), 1);
  await notice.getByRole("button", { name: "查看详情" }).click();
  assert.equal(await page.locator(".tool-detail__status").textContent(), "结果待确认");
  // Reloading the same conversation retains its workspace panel visibility.
  await page.getByRole("button", { name: "收起工作区", exact: true }).click();

  await reset();
  assert.equal(await page.locator(".tool-side-panel").isVisible(), false);
  await set([
    { ...tool("weather-discovery", "completed", "search_tool"), streamId: "100" },
    { kind: "tool_call", streamId: "101", toolCall: {
      toolCallId: "weather-fetch", kind: "other", toolName: "echoagent-live-info__weather_forecast",
      title: "echoagent-live-info__weather_forecast", status: "in_progress", content: [],
      rawInput: { variant: "UseTool", tool_name: "echoagent-live-info__weather_forecast", tool_input: { location: "北京", days: 1 } },
    } },
  ]);
  await header.click();
  const body = page.locator(".execution-process__body");
  const intro = body.getByText("查询北京的天气预报。", { exact: true });
  const discovery = body.locator('[data-tool-call-id="weather-discovery"]');
  const weather = body.getByRole("button", { name: "查询天气 北京", exact: true });
  assert(await intro.isVisible());
  const [introBox, firstBox, secondBox] = await Promise.all([intro.boundingBox(), discovery.boundingBox(), weather.boundingBox()]);
  assert(introBox.y < firstBox.y && firstBox.y < secondBox.y, "explanation precedes the actual actions");
  assert(secondBox.y - firstBox.y <= 36 && firstBox.height >= 26, "adjacent actions are compact and retain a usable target");
  await weather.focus();
  await page.keyboard.press("Enter");
  assert.equal(await weather.getAttribute("aria-expanded"), "true");
  assert(await body.getByText("1 天", { exact: true }).isVisible());
  assert(await body.getByText("暂无可查看的天气结果。", { exact: true }).isVisible());
  assert.equal(await body.locator(".toolcall__raw-input").count(), 0);
  await page.evaluate(async () => {
    const { useSessionStore } = await import("/src/stores/session-store.ts");
    const store = useSessionStore.getState();
    const promptId = store.messages.find(message => message.id === store.streamingMessageId)?.promptId;
    const event = { __sessionId: store.sessionId, _meta: { promptId } };
    store.applyUpdate({
      ...event, sessionUpdate: "tool_call_update", toolCallId: "weather-fetch", status: "completed",
      rawOutput: { type: "MCP", server_name: "echoagent-live-info", tool_name: "weather_forecast", output: {
        OkayOutput: JSON.stringify({
          requested_location: "北京", resolved_location: "Beijing", source: "wttr.in",
          current: { description: "Sunny", temperature_celsius: "22" },
          forecast: [{ date: "2026-12-05", minimum_celsius: "14", maximum_celsius: "24" }],
        }),
      } },
    });
    store.applyUpdate({ ...event, sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "北京晴。", _meta: { phase: "final_answer" } } });
    store.markComplete({ sessionId: store.sessionId, promptId: promptId ?? "", stopReason: "end_turn" });
  });
  await body.getByText("晴 · 22°C", { exact: true }).waitFor();
  assert(await body.getByText("wttr.in", { exact: true }).isVisible());
  assert.equal(await body.locator("pre").count(), 0);
  assert.equal(await weather.getAttribute("aria-expanded"), "true");
  assert.equal(await page.locator(".tool-side-panel").isVisible(), false, "tool output expands in the transcript");
  assert.equal(await body.locator(".tool-detail__status").count(), 0);
  await page.screenshot({ path: join(output, "weather-record-inline.png") });
  return { rowHeight: firstBox.height, rowPitch: secondBox.y - firstBox.y };
}
