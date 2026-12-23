import { openWorkspaceView } from "./session-review-navigation.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";

/** Real component regressions for workflows that cross session/view states. */
export async function validateWorkbenchTransitions(page, base, output) {
  const openView = label => openWorkspaceView(page, label);
  const sessionAction = async name => {
    await page.getByRole("button", { name: "任务操作", exact: true }).click();
    await page.getByRole("menuitem", { name, exact: true }).click();
  };
  const jump = page.getByRole("button", { name: "回到最新消息" });
  const atBottom = () => page.waitForFunction(() => {
    const e = document.querySelector(".chatview__scroll");
    return e && Math.abs(e.scrollHeight - e.clientHeight - e.scrollTop) < 2;
  });

  await page.setViewportSize({ width: 1280, height: 900 });
  for (const action of ["rewind"]) {
    await page.goto(`${base}&state=files`);
    await sessionAction(action === "rewind" ? "回溯…" : "分叉…");
    if (action === "rewind") {
      await page.getByRole("button", { name: /回到此步执行前|恢复从此步起修改的文件/ }).click();
      const confirm = page.getByRole("alertdialog", { name: "确认回溯（全量）？" });
      assert.ok((await confirm.textContent()).includes("第 1 步执行前"));
      assert.ok((await confirm.textContent()).includes("撤销此步骤及后续"));
      assert.ok((await confirm.textContent()).includes("评审投影仪"));
    }
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      useSessionStore.getState().startStreaming("review-conversation", "history-race");
    });
    await page.getByRole("button", { name: action === "rewind" ? "确认回溯" : "创建分叉", exact: true }).waitFor({ state: "hidden" });
    assert.deepEqual(await page.evaluate(() => window.workbenchCalls.filter(c => ["rewind_execute", "session_fork"].includes(c.command))), []);
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      useSessionStore.getState().markComplete({ sessionId: "review-conversation", promptId: "history-race", stopReason: "end_turn" });
    });
    await page.getByRole("button", { name: "停止任务", exact: true }).waitFor({ state: "hidden" });
    assert.equal(await page.getByRole("button", { name: "确认回溯", exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "创建分叉", exact: true }).count(), 0);
    await sessionAction(action === "rewind" ? "回溯…" : "分叉…");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "任务操作", exact: true }).waitFor();
  }
  console.log("History confirmations invalidate when a new turn starts.");

  await page.goto(`${base}&state=empty`);
  await openView("^文件\\s*工作目录$");
  await page.getByRole("complementary", { name: "工作区面板" }).waitFor();
  await openView("网页预览");
  const address = page.getByRole("textbox", { name: "预览网址", exact: true });
  await address.waitFor();
  assert.ok((await address.boundingBox()).width >= 100, "browser address must have usable width in the default panel");
  const previewUrl = "https://example.com/workbench-review";
  await address.fill(previewUrl);
  await page.getByRole("button", { name: "打开网址", exact: true }).click();
  await page.getByRole("tab", { name: "网页验收样例", exact: true }).waitFor();
  assert.equal(await page.locator(".browser-preview__surface img, .browser-preview__surface iframe").count(), 0);
  assert.equal(await address.inputValue(), previewUrl);
  assert.equal(await page.getByRole("tab", { name: "网页验收样例", exact: true }).getAttribute("aria-selected"), "true");
  const countPageOpens = () => page.evaluate(() => window.workbenchCalls.filter(c => c.command === "browser_panel" && c.args?.action?.kind === "open").length);
  const openedPages = await countPageOpens();
  await openView("文件");
  await page.locator(".task-details__list").waitFor();
  await openView("网页预览");
  assert.equal(await address.inputValue(), previewUrl, "view changes preserve the browser tab");
  assert.equal(await countPageOpens(), openedPages);
  await page.screenshot({ path: join(output, "empty-session-workspace.png") });
  console.log("Empty sessions retain directory and web browsing.");

  for (const following of [true, false]) {
    await page.goto(`${base}&state=files`);
    await atBottom();
    if (!following) {
      await page.locator(".chatview__scroll").evaluate(e => {
        e.scrollTop = 600;
        e.dispatchEvent(new WheelEvent("wheel", {deltaY:-1}));
        e.dispatchEvent(new Event("scroll"));
      });
      await jump.waitFor();
    }
    const anchor = await page.locator(".chatview__scroll").evaluate(e => {
      const top=e.getBoundingClientRect().top;
      const row=[...e.querySelectorAll("[data-msg-id]")].find(row=>row.getBoundingClientRect().bottom>top);
      return {id:row?.dataset.msgId, offset:row ? row.getBoundingClientRect().top-top : 0};
    });
    const assertAnchor = async () => {
      if (following) { await atBottom(); return; }
      await page.waitForFunction(anchor => {
        const viewport=document.querySelector(".chatview__scroll");
        const row=[...viewport.querySelectorAll("[data-msg-id]")].find(row=>row.dataset.msgId===anchor.id);
        return row && Math.abs(row.getBoundingClientRect().top-viewport.getBoundingClientRect().top-anchor.offset)<3;
      }, anchor);
      assert.ok(await jump.isVisible(), "view changes must not resume following");
    };
    await openView("文件变更"); await assertAnchor();
    assert.equal(await page.locator(".chatview__inner .chatview__runtime-view").count(),0);
    await page.getByRole("button",{name:"收起工作区",exact:true}).click(); await assertAnchor();
    await openView("网页预览"); await assertAnchor();
    await page.getByRole("button",{name:"收起工作区",exact:true}).click(); await assertAnchor();
  }
  await page.goto(`${base}&state=files&followSend=1`);
  await atBottom();
  await page.locator(".chatview__scroll").evaluate(el => {
    el.scrollTop = 120;
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
    el.dispatchEvent(new Event("scroll"));
  });
  await jump.waitFor();
  const composer = page.getByRole("textbox", { name: "输入问题或任务", exact: true });
  const prompt = "翻看历史后发送的新问题";
  await composer.fill(prompt);
  await composer.press("Enter");
  await page.locator(".msg--user").getByText(prompt, { exact: true }).waitFor();
  await jump.waitFor({ state: "hidden" });
  await atBottom();
  await page.evaluate(async () => {
    const { useSessionStore } = await import("/src/stores/session-store.ts");
    useSessionStore.getState().applyUpdate({
      __sessionId: "review-conversation",
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "这是新问题的回复。" },
      _meta: { promptId: "review-follow-send" },
    });
  });
  await page.locator(".msg--assistant").getByText("这是新问题的回复。", { exact: true }).waitFor();
  await atBottom();
  assert.equal(await jump.count(), 0, "the accepted send resumes following for streamed replies");
  await page.screenshot({ path: join(output, "follow-after-manual-send.png") });

  for (const [width, height, theme] of [[1280, 800, "light"], [1024, 680, "dark"]]) {
    await page.setViewportSize({ width, height });
    await page.goto(`${base}&state=files&inlineEdit=1&theme=${theme}`);
    await page.locator(".session-header").waitFor();
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const messages = ["先确认我所在的城市。", "北京天气怎么样？", "周末有出行建议吗？"].flatMap((text, promptIndex) => [
        { id: `edit-user-${promptIndex}`, role: "user", promptId: `edit-turn-${promptIndex}`, promptIndex, complete: true, parts: [{ kind: "text", text }] },
        { id: `edit-reply-${promptIndex}`, role: "assistant", promptId: `edit-turn-${promptIndex}`, promptIndex, complete: true, parts: [{ kind: "text", text: ["当前城市为北京。", "这是北京的天气预报。", "建议临近出发时核对天气。 "][promptIndex] }] },
      ]);
      useSessionStore.getState().setMessages(messages);
    });
    const draft = page.getByRole("textbox", { name: "输入问题或任务", exact: true });
    await draft.fill("底部另有一份草稿");
    await page.locator('[data-msg-id="edit-user-1"]').getByRole("button", { name: "编辑消息" }).click();
    const edit = page.getByRole("form", { name: "编辑消息" });
    const edited = "查一下北京明天的天气，并只列出气温和降水概率。";
    await edit.getByRole("textbox").fill(edited);
    assert.ok((await edit.boundingBox()).width < width);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({ path: join(output, `edit-message-${theme}.png`) });
    const send = edit.getByRole("button", { name: "发送", exact: true });
    await send.waitFor();
    assert.equal(await edit.getByText(/新对话/).count(), 0);
    if (theme === "light") await send.click();
    else await edit.getByRole("textbox").press("Control+Enter");
    await page.locator(".msg--user").getByText(edited, { exact: true }).waitFor();
    assert.equal(await page.getByRole("alertdialog").count(), 0);
    const requests = await page.evaluate(() => window.workbenchCalls.filter(call =>
      ["session_continue", "session_fork", "rewind_execute", "review_reload", "review_replace", "review_send"].includes(call.command)));
    assert.deepEqual(requests.map(call => call.command), ["review_replace"]);
    assert.equal(requests[0].args.sessionId, "review-conversation");
    assert.equal(requests[0].args.displayText, edited);
    assert.deepEqual(requests[0].args.editTarget, { targetPromptIndex: 1, sourcePromptId: "edit-turn-1" });
    const current = await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const { useMessageQueueStore } = await import("/src/stores/message-queue-store.ts");
      const { useSessionsStore } = await import("/src/stores/sessions-store.ts");
      const { sessionId, messages } = useSessionStore.getState();
      const promptId = "review-edited-prompt";
      useSessionStore.getState().markComplete({ sessionId, promptId, stopReason: "end_turn" });
      useMessageQueueStore.getState().settleSending(sessionId, "consume", promptId);
      return { sessionId, retainedIds: messages.filter(message => message.id.startsWith("edit-")).map(message => message.id),
        prompts: messages.filter(message => message.role === "user").map(message => [message.promptIndex, message.promptId]),
        draft: useSessionsStore.getState().drafts["review-conversation"] };
    });
    assert.equal(current.sessionId, "review-conversation");
    assert.deepEqual(current.retainedIds, ["edit-user-0", "edit-reply-0"]);
    assert.deepEqual(current.prompts, [[0, "edit-turn-0"], [1, "review-edited-prompt"]]);
    assert.equal(current.draft, "底部另有一份草稿");
  }
  console.log("Message edits preserve the active conversation, earlier turns, and the separate composer draft.");

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${base}&state=files`);
  await openView("任务产物");
  await page.getByRole("menu", {name:"成果与进度"}).getByRole("menuitem", { name: /^report\.md/ }).click();
  const reportTab = page.getByRole("tab", { name: /report\.md/ });
  await page.getByRole("button",{name:"关闭标签 report.md",exact:true}).waitFor();
  await openView("网页预览");
  await address.fill("https://example.com/workbench-review");
  await page.getByRole("button",{name:"打开网址",exact:true}).click();
  await reportTab.click();
  assert.equal(await reportTab.getAttribute("aria-selected"), "true");
  await page.getByRole("button", { name: "更多文件操作", exact: true }).waitFor();
  await page.screenshot({path:join(output,"artifact-preview.png")});
  await page.getByRole("button", { name: "收起工作区", exact: true }).click();
  console.log("Message tool navigation preserves fresh reading snapshots.");

  for (const width of [900, 1280]) for (const theme of ["light", "dark"]) for (const mode of ["browser", "computer"]) {
    await page.setViewportSize({ width, height: 720 });
    await page.goto(`${base}&state=${mode}-paused&theme=${theme}`);
    const feedback = page.locator(".chatview__scroll .session-turn-feedback");
    await feedback.getByText("操作已中断，可直接发送消息继续或调整要求", { exact: true }).waitFor();
    assert.equal(await feedback.getByRole("button", { name: "继续任务", exact: true }).count(), 0);
    assert.equal(await page.locator(".task-execution-status").count(), 0, "no mode-specific toolbar");
    assert.equal(await page.locator(".chatview__footer .yield-banner").count(), 0, "task feedback belongs to the turn");
    assert.equal(await page.locator(".tasks-panel").count(), 0, "no floating background controls");
    assert.equal(await page.getByText("浏览器数据与访问范围", {exact:true}).count(), 0);
    assert.equal(await page.getByRole("textbox", { name: "输入问题或任务", exact: true }).isEnabled(), true);
    await page.screenshot({ path: join(output, `unified-pause-${mode}-${width}-${theme}.png`) });
  }
  console.log("All 8 browser/computer layouts use ordinary turn feedback with no dedicated dock.");

  for (const width of [900, 1536]) for (const theme of ["light", "dark"]) {
    const url = new URL(base);
    url.searchParams.set("theme", theme);
    await page.setViewportSize({ width, height: 900 });
    await page.goto(url.href);
    const toggle = page.getByRole("button", { name: "收起侧边栏", exact: true });
    await toggle.click();
    assert.ok(await page.locator(".app__body").evaluate(e => e.classList.contains("app__body--collapsed")));
    const expand = page.getByRole("button", { name: "展开侧边栏", exact: true });
    assert.ok(await expand.evaluate(e => e === document.activeElement));
    await page.keyboard.press("Enter");
    assert.ok(await toggle.evaluate(e => e === document.activeElement));
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.screenshot({ path: join(output, `session-sidebar-${width}-${theme}.png`) });
  }
  console.log("Workbench transitions passed: live history invalidation, rewind boundary, empty-session resources, fresh reading snapshots, follow after manual send, 8 unified tool-mode layouts and 4 session sidebar layouts.");
}
