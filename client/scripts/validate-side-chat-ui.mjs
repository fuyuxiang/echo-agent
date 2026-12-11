import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-side-chat-")));
const server = await createUiReviewServer(0);
const base = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=workbench&workspaceAudit=1&platform=mac&windowChrome=1`;
const evidence = [];
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(60000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const side = page.getByRole("region", { name: "侧边聊天", exact: true });
  const mainInput = page.locator(".chatview__main .echo-composer__input");
  const sideInput = side.getByRole("textbox", { name: "侧边聊天输入", exact: true });
  const openSideChat = async (suffix = "") => {
    await page.goto(base + suffix);
    await page.locator(".session-header").waitFor();
    const expand = page.getByRole("button", { name: "展开工作区", exact: true });
    if (await expand.count()) await expand.click();
    if (!await side.isVisible()) {
      const saved = page.getByRole("tab", { name: "侧边聊天", exact: true });
      if (await saved.count()) await saved.click();
      else await page.getByRole("button", { name: "侧边聊天", exact: true }).click();
    }
    await side.getByRole("heading", { name: "侧边聊天", exact: true }).waitFor();
    await side.locator(".permission-picker__trigger").waitFor();
  };
  const geometry = () => page.evaluate(() => {
    const box = node => node.getBoundingClientRect().toJSON();
    const pane = node => ({ card: box(node.querySelector(".echo-composer")),
      input: box(node.querySelector(".echo-composer__input")),
      tools: box(node.querySelector(".composer-primary-tools")),
      send: box(node.querySelector(".echo-composer__send:last-child")),
      disclaimer: box(node.querySelector(".echo-composer__disclaimer")),
      permission: box(node.querySelector(".permission-picker__trigger")),
      usage: box(node.querySelector(".context-usage__pill")),
      overflow: node.querySelector(".echo-composer").scrollWidth > node.querySelector(".echo-composer").clientWidth + 1 });
    return { main: pane(document.querySelector(".chatview__main")), side: pane(document.querySelector(".workspace-side-chat")),
      maximized: Boolean(document.querySelector(".tool-side-panel--maximized:not([hidden])")),
      overflow: document.documentElement.scrollWidth > innerWidth + 1,
      headers: [...document.querySelectorAll(".session-header, .tool-side-panel__header")].map(box) };
  });
  const closeTo = (a, b, label) => assert(Math.abs(a - b) <= 1, `${label}: ${a} != ${b}`);
  for (const [width, height] of [[1440, 900], [1130, 826], [1024, 680], [900, 680], [390, 844]]) {
    for (const theme of ["light", "dark"]) for (const font of [16, 20]) {
      await page.setViewportSize({ width, height });
      await openSideChat(`&theme=${theme}`);
      await page.evaluate(size => { document.documentElement.style.fontSize = `${size}px`; }, font);
      // Let ResizeObserver finish the same reflow triggered by the app's size setting.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const layout = await geometry();
      assert.equal(layout.overflow, false, `page overflow at ${width}/${theme}/${font}`);
      assert.equal(layout.side.overflow, false, `side composer overflow at ${width}/${theme}/${font}`);
      for (const box of [layout.side.card, layout.side.send]) {
        assert(box.x >= 0 && box.right <= width + 1 && box.bottom <= height + 1, "side controls clipped");
      }
      if (!layout.maximized) {
        assert.equal(layout.main.overflow, false, "main composer overflow");
        closeTo(layout.main.card.bottom, layout.side.card.bottom, "composer bottoms");
        closeTo(layout.main.card.top, layout.side.card.top, `default composer tops at ${width}/${theme}/${font}`);
        closeTo(layout.main.tools.bottom, layout.side.tools.bottom, "toolbar baselines");
        closeTo(layout.main.permission.y, layout.side.permission.y, "permission control baselines");
        closeTo(layout.main.usage.y, layout.side.usage.y, "usage control baselines");
        closeTo(layout.main.disclaimer.top, layout.side.disclaimer.top, "disclaimer baselines");
        closeTo(layout.headers[0].height, layout.headers[1].height, "header heights");
      }
      const empty = await side.locator(".workspace-side-chat__empty").boundingBox();
      const viewport = await side.locator(".workspace-side-chat__scroll").boundingBox();
      closeTo(empty.y + empty.height / 2, viewport.y + viewport.height / 2, "empty state center");
      await sideInput.fill(Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行补充问题`).join("\n"));
      const expanded = await geometry();
      assert(expanded.side.card.height > layout.side.card.height, "multiline draft grows upward");
      closeTo(expanded.side.card.bottom, layout.side.card.bottom, "multiline composer bottom");
      assert(await side.getByRole("button", { name: "发送", exact: true }).isEnabled());
      assert.equal(await page.evaluate(() => window.workbenchCalls.filter(call => call.command === "agent_new_session").length), 0);
      await sideInput.fill("");
      await sideInput.blur();
      if (font === 16) await page.screenshot({ path: join(output, `${width}-${theme}.png`) });
      evidence.push({ width, height, theme, font, layout });
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await openSideChat();
  const separator = page.getByRole("separator", { name: "调整工作面板宽度", exact: true });
  for (const font of [16, 20]) {
    await page.evaluate(size => { document.documentElement.style.fontSize = `${size}px`; }, font);
    for (let i = 0; i < 3; i++) await separator.press("ArrowRight");
    for (const size of ["minimum", "maximum"]) {
      if (size === "maximum") await separator.press("End");
      const layout = await geometry();
      assert.equal(layout.main.overflow || layout.side.overflow, false, "resized composers must fit");
      closeTo(layout.main.card.top, layout.side.card.top, `${size} panel default tops at font ${font}`);
      closeTo(layout.main.tools.bottom, layout.side.tools.bottom, `${size} panel toolbar baselines`);
      evidence.push({ size, font, layout });
    }
    await separator.press("Home");
  }
  await page.evaluate(() => { document.documentElement.style.fontSize = "16px"; });
  await mainInput.fill("主聊天草稿保持独立");
  await sideInput.fill("侧边聊天草稿保持独立");
  await page.evaluate(async () => {
    const original = window.__TAURI_INTERNALS__.invoke;
    window.sideChatRecoveryMode = "hold";
    window.sideChatRecoveries = 0;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === "agent_recover_session" && args.sessionId.startsWith("side-ui-")) {
        window.sideChatRecoveries++;
        const mode = window.sideChatRecoveryMode;
        if (mode === "hold") await new Promise((resolve, reject) => { window.rejectSideChatRecovery = () => reject(new Error("连接暂不可用")); });
        if (mode === "fail") throw new Error("连接暂不可用");
        return { modelId: "review/side" };
      }
      return original(command, args);
    };
    const { useSessionsStore } = await import("/src/stores/sessions-store.ts");
    useSessionsStore.getState().updateSideChat("review-conversation", { childId: "side-ui-recovery" });
  });
  await side.getByRole("heading", { name: "正在恢复侧边聊天" }).waitFor();
  assert.equal(await side.getByRole("heading", { name: "侧边聊天", exact: true }).count(), 0);
  assert(await side.getByRole("button", { name: "发送", exact: true }).isDisabled());
  await sideInput.press("Enter");
  assert.equal(await sideInput.inputValue(), "侧边聊天草稿保持独立");
  await page.evaluate(() => { window.rejectSideChatRecovery(); });
  await side.getByRole("heading", { name: "暂时无法恢复侧边聊天" }).waitFor();
  assert.equal(await page.evaluate(() => window.sideChatRecoveries), 1, "failed recovery must not loop");
  await page.evaluate(() => { window.sideChatRecoveryMode = "ready"; });
  await side.getByRole("button", { name: "重试恢复", exact: true }).click();
  await side.getByRole("heading", { name: "侧边聊天", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.sideChatRecoveries), 2);
  assert.equal(await sideInput.inputValue(), "侧边聊天草稿保持独立");
  assert.equal(await mainInput.inputValue(), "主聊天草稿保持独立");

  // An old request completing after a conversation switch cannot replace the
  // active conversation's ready state with its error.
  await page.evaluate(async () => {
    window.sideChatRecoveryMode = "hold";
    const { useSessionsStore } = await import("/src/stores/sessions-store.ts");
    useSessionsStore.getState().updateSideChat("review-conversation", { childId: "side-ui-stale" });
  });
  await side.getByRole("heading", { name: "正在恢复侧边聊天" }).waitFor();
  await page.waitForFunction(() => window.sideChatRecoveries === 3);
  await page.evaluate(async () => {
    window.sideChatRecoveryMode = "ready";
    const { useSessionsStore } = await import("/src/stores/sessions-store.ts");
    useSessionsStore.getState().updateSideChat("review-conversation", { childId: "side-ui-recovery" });
  });
  await side.getByRole("heading", { name: "侧边聊天", exact: true }).waitFor();
  await page.evaluate(() => { window.rejectSideChatRecovery(); });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert(await side.getByRole("heading", { name: "侧边聊天", exact: true }).isVisible());
  assert.equal(await side.getByRole("button", { name: "重试恢复", exact: true }).count(), 0);

  // History follows late content growth, and deliberate reading keeps its place.
  const appendHistory = count => page.evaluate(async count => {
    const { useSessionStore } = await import("/src/stores/session-store.ts");
    const store = useSessionStore.getState();
    for (let i = 0; i < count; i++) {
      store.applyUpdate({ __sessionId: "side-ui-recovery", sessionUpdate: "user_message_chunk", content: { type: "text", text: `历史问题 ${i}` } });
      store.applyUpdate({ __sessionId: "side-ui-recovery", sessionUpdate: "agent_message_chunk", content: { type: "text", text: "独立侧边回答。\n\n".repeat(8) } });
    }
  }, count);
  await appendHistory(12);
  const scroll = side.locator(".workspace-side-chat__scroll");
  await page.waitForFunction(() => {
    const node = document.querySelector(".workspace-side-chat__scroll");
    return node.scrollHeight > node.clientHeight && node.scrollHeight - node.clientHeight - node.scrollTop <= 2;
  });
  await scroll.evaluate(node => { node.scrollTop = 100; node.dispatchEvent(new Event("scroll")); });
  await side.getByRole("button", { name: "回到最新消息", exact: true }).waitFor();
  const top = await scroll.evaluate(node => node.scrollTop);
  await appendHistory(1);
  closeTo(await scroll.evaluate(node => node.scrollTop), top, "reading position");
  await side.getByRole("button", { name: "回到最新消息", exact: true }).click();
  await page.waitForFunction(() => {
    const node = document.querySelector(".workspace-side-chat__scroll");
    return node.scrollHeight - node.clientHeight - node.scrollTop <= 2;
  });
  await page.screenshot({ path: join(output, "history.png") });

  // Deletion supersedes a failed recovery: offer creation, never retry a
  // deleted conversation, while keeping the user's unsubmitted draft.
  await page.evaluate(async () => {
    window.sideChatRecoveryMode = "fail";
    const { useSessionsStore } = await import("/src/stores/sessions-store.ts");
    useSessionsStore.getState().updateSideChat("review-conversation", { childId: "side-ui-deleted" });
  });
  await side.getByRole("heading", { name: "暂时无法恢复侧边聊天" }).waitFor();
  await page.evaluate(async () => {
    const { useSessionsStore } = await import("/src/stores/sessions-store.ts");
    useSessionsStore.setState({ deletedSessionIds: ["side-ui-deleted"] });
  });
  await side.getByRole("heading", { name: "原侧边聊天已删除" }).waitFor();
  assert.equal(await side.getByRole("button", { name: "重试恢复", exact: true }).count(), 0);
  assert(await sideInput.isDisabled());
  await side.getByRole("button", { name: "新建侧边聊天", exact: true }).click();
  await side.getByRole("heading", { name: "侧边聊天", exact: true }).waitFor();
  assert.equal(await sideInput.inputValue(), "侧边聊天草稿保持独立");
  assert(await sideInput.isEnabled());
  await sideInput.press("Tab");
  assert(await side.getByRole("button", { name: "添加", exact: true }).evaluate(node => node === document.activeElement));

  // The two toolbars share controls; each reads and writes its own session.
  await sideInput.fill("");
  await side.getByRole("button", { name: "上下文用量暂不可用", exact: true }).click();
  await page.getByRole("dialog", { name: "上下文详情" }).getByText("发送首条消息后显示此会话的上下文用量。", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await side.getByRole("button", { name: "请求批准", exact: true }).click();
  await page.getByRole("menuitemradio", { name: /^自动判断/ }).click();
  await side.getByRole("button", { name: "自动判断", exact: true }).waitFor();
  assert(await page.locator(".chatview__main").getByRole("button", { name: "请求批准", exact: true }).isVisible());
  assert.equal(await page.evaluate(() => window.workbenchCalls.filter(call => call.command === "permission_mode_set").length), 0, "draft settings must not mutate an existing session");
  await openSideChat();
  await side.getByRole("button", { name: "自动判断", exact: true }).waitFor();
  await page.evaluate(() => {
    const original = window.__TAURI_INTERNALS__.invoke;
    let mode = "auto";
    const permission = () => ({ sessionId: "review-workspace-side-chat", permissionMode: mode, configuredPermissionMode: mode,
      runtimeAppliedMode: mode, runtimeSyncState: "synced", autoModeAvailable: true, alwaysApproveAvailable: true, locked: false });
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (args.sessionId === "review-workspace-side-chat") {
        if (command === "permission_mode_set") {
          window.workbenchCalls.push({ command, args }); mode = args.mode;
          return { ...permission(), agentRunning: true, runtimeSynced: true, remainingPending: 0 };
        }
        if (command === "permission_mode_get") { window.workbenchCalls.push({ command, args }); return permission(); }
        if (command === "agent_session_info") return { sessionId: args.sessionId, context: { used: 10000, total: 100000, usagePct: 10,
          messageTokens: 2000, toolDefinitionsTokens: 3000, systemPromptTokens: 5000 } };
      }
      return original(command, args);
    };
  });
  await sideInput.fill("检查独立权限设置");
  await sideInput.press("Enter");
  await side.getByText("侧边聊天回复", { exact: true }).waitFor();
  assert(await page.evaluate(() => window.workbenchCalls.some(call => call.command === "agent_new_session"
    && call.args.permissionMode === "auto" && call.args.expectedPermissionMode === "auto")));
  assert(await page.evaluate(() => window.workbenchCalls.some(call => call.command === "agent_send"
    && call.args.sessionId === "review-workspace-side-chat" && call.args.mode === "agent")));
  await side.getByRole("button", { name: "自动判断", exact: true }).click();
  await page.getByRole("menuitemradio", { name: /^本任务免审批/ }).click();
  const confirmation = page.getByRole("alertdialog", { name: "确认本任务免审批" });
  await confirmation.waitFor();
  assert.equal(await page.evaluate(() => window.workbenchCalls.filter(call => call.command === "permission_mode_set").length), 0);
  await confirmation.getByRole("button", { name: "确认开启", exact: true }).click();
  await side.getByRole("button", { name: "本任务免审批", exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.workbenchCalls.filter(call => call.command === "permission_mode_set").map(call => call.args)),
    [{ sessionId: "review-workspace-side-chat", mode: "always-approve" }]);
  assert(await page.locator(".chatview__main").getByRole("button", { name: "请求批准", exact: true }).isVisible());
  await side.getByRole("button", { name: "上下文已使用 10%", exact: true }).waitFor();
  await sideInput.blur();
  await page.screenshot({ path: join(output, "independent-toolbar.png") });
  assert.deepEqual(errors, []);
  writeFileSync(join(output, "geometry.json"), JSON.stringify(evidence, null, 2));
  console.log(`Side chat passed ${evidence.length} layouts, independent permissions/usage, permission confirmation, multiline drafts, recovery/retry, history following and deletion recovery. Evidence: ${output}`);
} finally { await browser?.close(); await server.close(); }
