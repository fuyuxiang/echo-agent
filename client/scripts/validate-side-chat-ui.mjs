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

async function validateReplySelection(browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
  const actions = page.getByRole("group", { name: "选中文字操作" });
  const copy = actions.getByRole("button", { name: "复制", exact: true });
  const toasts = page.locator(".toast-stack").getByRole("status");
  const copied = toasts.getByText("已复制到剪贴板", { exact: true });
  const copyFailed = toasts.getByText("复制失败，请重试", { exact: true });
  const addToChat = actions.getByRole("button", { name: "添加到对话" });
  const askInSideChat = actions.getByRole("button", { name: "侧边提问" });
  const main = page.locator(".chatview__main");
  const mainInput = main.locator(".echo-composer__input");
  const side = page.getByRole("region", { name: "侧边聊天", exact: true });
  const sideInput = side.getByRole("textbox", { name: "侧边聊天输入" });
  const viewport = page.locator(".chatview__main .chatview__scroll");
  const quoteChip = (pane, count = 1) => pane.locator(".echo-composer").getByRole("button", { name: `${count} 条引用`, exact: true });
  const quotePreview = page.getByRole("dialog", { name: "引用内容", exact: true });
  const sentQuote = (row, count = 1) => row.getByRole("button", { name: `${count} 个已选文本片段`, exact: true });
  const reply = page.locator('[data-msg-id="selection-reply"]');
  const firstLine = reply.getByText("选中的第一段正文", { exact: true });
  const lastLine = reply.getByText("补充说明", { exact: true });
  const selectParagraphs = () => reply.evaluate(node => {
    const [first, last] = node.querySelectorAll('.markdown-body[data-md-theme="loose"] p');
    const selection = document.getSelection();
    selection.removeAllRanges();
    selection.setBaseAndExtent(last, last.childNodes.length, first, 0);
    return selection.toString().trim();
  });
  const isFocused = locator => locator.evaluate(node => node === document.activeElement);
  const selectedText = () => page.evaluate(() => document.getSelection().toString());
  const clipboardText = () => page.evaluate(() => navigator.clipboard.readText());
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(60000);
  try {
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await mainInput.waitFor();
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const { useSessionsStore } = await import("/src/stores/sessions-store.ts");
      useSessionStore.getState().setMessages([
        { id: "selection-user", role: "user", complete: true, parts: [{ kind: "text", text: "这是用户原来的问题" }] },
        { id: "selection-reply", role: "assistant", complete: true, parts: [{ kind: "text", text: "选中的第一段正文\n\n**补充说明**" }] },
      ]);
      useSessionsStore.getState().updateSideChat("review-conversation", { draft: "已有侧边草稿" });
    });
    await firstLine.waitFor();
    assert.equal(await side.isVisible(), false);
    const firstLinePoints = await firstLine.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const text = range.getBoundingClientRect();
      const box = node.closest("p").getBoundingClientRect();
      return { word: text.left + 10, blank: (text.right + box.right) / 2, y: text.top + text.height / 2 };
    });
    await page.mouse.dblclick(firstLinePoints.word, firstLinePoints.y);
    await actions.waitFor();
    assert((await selectedText()).trim(), "double-clicking a word must open the selection actions");
    await page.mouse.dblclick(firstLinePoints.blank, firstLinePoints.y);
    await actions.waitFor({ state: "hidden" });
    assert.equal(await selectedText(), "", "double-clicking the paragraph's blank area must not select text");
    await page.getByText("这是用户原来的问题", { exact: true }).evaluate(node => {
      document.getSelection().selectAllChildren(node);
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await actions.isVisible(), false);

    await mainInput.fill("已有主会话草稿");
    await mainInput.blur();
    const excerpt = await selectParagraphs();
    assert.deepEqual(excerpt.split(/\n+/), ["选中的第一段正文", "补充说明"]);
    await actions.waitFor();
    const exactSelection = await selectedText();
    const buttonBoxes = await Promise.all([copy, addToChat, askInSideChat].map(button => button.boundingBox()));
    assert(buttonBoxes.every(box => box.y === buttonBoxes[0].y));
    assert.deepEqual(await actions.getByRole("button").allTextContents(), ["复制", "添加到对话", "侧边提问"]);
    await page.keyboard.press("Tab");
    assert.equal(await isFocused(copy), true);
    await page.keyboard.press("Enter");
    await copied.waitFor();
    await actions.waitFor({ state: "hidden" });
    assert.equal(await isFocused(reply), true);
    assert.equal(await clipboardText(), exactSelection);
    assert.equal(await selectedText(), "");
    assert.equal(await mainInput.inputValue(), "已有主会话草稿");
    assert.equal(await quoteChip(main).count(), 0);
    assert.equal(await side.isVisible(), false);
    await page.screenshot({ path: join(output, "reply-selection-copied.png") });
    await copied.waitFor({ state: "hidden", timeout: 4000 });

    await selectParagraphs();
    await actions.waitFor();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.equal(await isFocused(addToChat), true);
    await page.keyboard.press("Escape");
    await actions.waitFor({ state: "hidden" });
    assert.equal(await mainInput.inputValue(), "已有主会话草稿");

    await selectParagraphs();
    await actions.waitFor();
    await addToChat.click();
    const originalDraft = "已有主会话草稿";
    await page.waitForFunction(value => document.activeElement?.value === value, originalDraft);
    await quoteChip(main).waitFor();
    const chipBox = await quoteChip(main).boundingBox();
    const inputBox = await mainInput.boundingBox();
    assert(chipBox.y + chipBox.height <= inputBox.y);
    assert.equal(await mainInput.inputValue(), originalDraft);
    await actions.waitFor({ state: "hidden" });
    assert.equal(await side.isVisible(), false);
    await page.screenshot({ path: join(output, "reply-quote-main.png") });
    await quoteChip(main).click();
    await quotePreview.waitFor();
    assert.equal(await quotePreview.locator("blockquote").textContent(), excerpt);
    await page.keyboard.press("Escape");
    await quotePreview.waitFor({ state: "hidden" });
    assert(await isFocused(quoteChip(main)));

    await lastLine.evaluate(node => document.getSelection().selectAllChildren(node));
    await actions.waitFor();
    await addToChat.click();
    await quoteChip(main, 2).click();
    await quotePreview.waitFor();
    assert.deepEqual(await quotePreview.locator("blockquote").allTextContents(), [excerpt, "补充说明"]);
    await quotePreview.getByRole("button", { name: "移除第 2 条引用" }).click();
    assert.deepEqual(await quotePreview.locator("blockquote").allTextContents(), [excerpt]);
    await page.keyboard.press("Escape");
    await quotePreview.waitFor({ state: "hidden" });

    const drag = await firstLine.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const bounds = range.getBoundingClientRect();
      return { x1: bounds.left + 1, x2: bounds.right - 1, y: bounds.top + bounds.height / 2 };
    });
    await page.mouse.move(drag.x1, drag.y);
    await page.mouse.down();
    await page.mouse.move(drag.x2, drag.y, { steps: 8 });
    assert.equal(await actions.isVisible(), false);
    await page.mouse.up();
    await actions.waitFor();
    await page.screenshot({ path: join(output, "reply-selection.png") });
    const draggedText = await selectedText();
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async () => { throw new Error("denied"); } });
      Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
    });
    await copy.click();
    await copyFailed.waitFor();
    assert(await copy.isVisible());
    assert.equal(await copied.count(), 0);
    assert.equal(await selectedText(), draggedText);
    await page.evaluate(() => { delete document.execCommand; });
    await copy.click();
    await copied.waitFor();
    await actions.waitFor({ state: "hidden" });
    assert.equal(await clipboardText(), draggedText);
    assert.equal(await selectedText(), "");
    await page.evaluate(() => { delete navigator.clipboard.writeText; });
    await firstLine.evaluate(node => document.getSelection().selectAllChildren(node));
    await askInSideChat.click();
    await quoteChip(side).waitFor();
    assert.equal(await sideInput.inputValue(), "已有侧边草稿");
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "侧边聊天输入");
    await page.screenshot({ path: join(output, "reply-quote-side.png") });
    await quoteChip(side).click();
    await quotePreview.waitFor();
    assert.equal(await quotePreview.locator("blockquote").textContent(), "选中的第一段正文");
    await page.keyboard.press("Escape");
    await side.getByRole("button", { name: "移除引用", exact: true }).click();
    await quoteChip(side).waitFor({ state: "hidden" });
    assert.equal(await sideInput.inputValue(), "已有侧边草稿");

    await lastLine.evaluate(node => document.getSelection().selectAllChildren(node));
    await actions.waitFor();
    await askInSideChat.click();
    await quoteChip(side).click();
    await quotePreview.waitFor();
    assert.equal(await quotePreview.locator("blockquote").textContent(), "补充说明");
    await page.keyboard.press("Escape");
    assert.equal(await mainInput.inputValue(), originalDraft);
    assert.equal(await sideInput.inputValue(), "已有侧边草稿");
    assert.equal(await page.evaluate(() => window.workbenchCalls.some(call =>
      ["agent_new_session", "agent_send", "review_send"].includes(call.command))), false);
    await sideInput.press("Enter");
    await page.waitForFunction(() => window.workbenchCalls.some(call => call.command === "agent_send"
      && call.args.sessionId === "review-workspace-side-chat" && call.args.text.includes("补充说明")
      && call.args.replyQuotes?.[0] === "补充说明"
      && call.args.displayText === "已有侧边草稿"));
    await quoteChip(side).waitFor({ state: "hidden" });
    assert.equal(await mainInput.inputValue(), originalDraft);
    const reference = side.getByRole("button", { name: "引用到主会话", exact: true });
    await mainInput.evaluate(node => node.setSelectionRange(2, 2));
    await sideInput.fill("下一条侧边草稿");
    await reference.click();
    await quoteChip(main, 2).waitFor();
    await page.waitForFunction(value => document.activeElement?.value === value, originalDraft);
    assert.equal(await mainInput.evaluate(node => node.selectionStart), 2);
    await reference.click();
    await toasts.filter({ hasText: "这段内容已在引用中" }).getByRole("button", { name: "关闭提示" }).click();
    assert.equal(await mainInput.inputValue(), originalDraft);
    assert.equal(await sideInput.inputValue(), "下一条侧边草稿");
    assert.equal(await page.evaluate(() => window.workbenchCalls.some(call => call.command === "review_send")), false);
    await quoteChip(main, 2).click();
    await quotePreview.waitFor();
    assert.deepEqual(await quotePreview.locator("blockquote").allTextContents(), [excerpt, "侧边聊天回复"]);
    assert.deepEqual(await quotePreview.locator(".reply-quotes__source").allTextContents(), ["来自主会话", "来自侧边聊天"]);
    await page.screenshot({ path: join(output, "side-chat-mixed-quotes.png") });
    await quotePreview.getByRole("button", { name: "移除第 2 条引用" }).click();
    assert.deepEqual(await quotePreview.locator("blockquote").allTextContents(), [excerpt]);
    await page.keyboard.press("Escape");
    await mainInput.press("Enter");
    await page.waitForFunction(({ text, quote }) => window.workbenchCalls.some(call =>
      call.command === "review_send" && call.args.text === text && call.args.replyQuotes?.[0] === quote),
      { text: originalDraft, quote: excerpt });
    await quoteChip(main).waitFor({ state: "hidden" });
    for (const [pane, body, quote] of [[main, originalDraft, excerpt], [side, "已有侧边草稿", "补充说明"]]) {
      const row = pane.locator(".msg--user").filter({ hasText: body }).last();
      const bubble = row.locator(".msg__bubble");
      assert.equal(await bubble.textContent(), body);
      const bubbleBox = await bubble.boundingBox();
      const sentQuoteBox = await sentQuote(row).boundingBox();
      assert(sentQuoteBox.y + sentQuoteBox.height < bubbleBox.y);
      assert(Math.abs(sentQuoteBox.x + sentQuoteBox.width - bubbleBox.x - bubbleBox.width) < 8);
      await sentQuote(row).click();
      await quotePreview.waitFor();
      assert.equal(await quotePreview.locator("blockquote").textContent(), quote);
      await page.keyboard.press("Escape");
      await quotePreview.waitFor({ state: "hidden" });
    }
    await page.evaluate(() => document.activeElement?.blur());
    await page.screenshot({ path: join(output, "reply-quote-sent.png") });

    await reference.click();
    await quoteChip(main).waitFor();
    assert.equal(await mainInput.inputValue(), "");
    assert(await main.getByRole("button", { name: "发送", exact: true }).isEnabled());
    await page.screenshot({ path: join(output, "side-chat-reference.png") });
    await quoteChip(main).click();
    await quotePreview.getByText("来自侧边聊天", { exact: true }).waitFor();
    assert.equal(await quotePreview.locator("blockquote").textContent(), "侧边聊天回复");
    await page.keyboard.press("Escape");
    await mainInput.fill("请继续分析");
    await mainInput.press("Enter");
    await quoteChip(main).waitFor({ state: "hidden" });
    const sent = await page.evaluate(() => window.workbenchCalls.filter(call => call.command === "review_send").at(-1).args);
    assert.equal(sent.text, "请继续分析");
    assert.deepEqual(sent.replyQuotes, ["侧边聊天回复"]);
    assert.deepEqual(sent.sideChatQuoteIndices, [0]);
    const sentRow = main.locator(".msg--user").last();
    assert.equal(await sentRow.locator(".msg__bubble").textContent(), "请继续分析");
    await sentRow.getByRole("button", { name: "1 条引用", exact: true }).click();
    await quotePreview.getByText("来自侧边聊天", { exact: true }).waitFor();
    assert.equal(await quotePreview.locator("blockquote").textContent(), "侧边聊天回复");
    await page.keyboard.press("Escape");
    assert.equal(await sideInput.inputValue(), "下一条侧边草稿");

    // Quoting several complete replies keeps the original Markdown in order.
    await reference.click();
    const longReply = "示例代码\n\n```text\n" + "x".repeat(5500) + "\n```\n\n结束";
    await page.evaluate(async text => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const chat = useSessionStore.getState();
      const sessionId = "review-workspace-side-chat";
      chat.pushUser("给我一段示例", [], sessionId);
      chat.startStreaming(sessionId, "side-code");
      chat.applyUpdate({ __sessionId: sessionId, sessionUpdate: "agent_message_chunk",
        content: { type: "text", text }, _meta: { promptId: "side-code" } });
      chat.markComplete({ sessionId, promptId: "side-code", stopReason: "end_turn" });
    }, longReply);
    await reference.nth(1).click();
    await quoteChip(main, 2).click();
    await quotePreview.waitFor();
    assert.deepEqual(await quotePreview.locator("blockquote").allTextContents(), ["侧边聊天回复", longReply]);
    assert(await quotePreview.evaluate(node => node.scrollHeight > node.clientHeight && node.scrollWidth <= node.clientWidth));
    await page.keyboard.press("Escape");
    await mainInput.press("Enter");
    await quoteChip(main, 2).waitFor({ state: "hidden" });
    const onlyQuotes = await page.evaluate(() => window.workbenchCalls.filter(call => call.command === "review_send").at(-1).args);
    assert.equal(onlyQuotes.text, "");
    assert.deepEqual(onlyQuotes.replyQuotes, ["侧边聊天回复", longReply]);
    assert.deepEqual(onlyQuotes.sideChatQuoteIndices, [0, 1]);
    assert.equal(await main.locator(".msg--user").last().locator(".msg__bubble").count(), 0);

    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const chat = useSessionStore.getState();
      chat.setMessages([...chat.messages, ...Array.from({ length: 20 }, (_, index) => ({
        id: `selection-history-${index}`, role: "user", complete: true,
        parts: [{ kind: "text", text: `后续消息 ${index + 1}` }],
      }))]);
    });
    await page.setViewportSize({ width: 1024, height: 680 });
    const originalTheme = await page.evaluate(() => {
      const root = document.documentElement;
      const original = root.getAttribute("data-theme");
      root.dataset.theme = "dark";
      return original;
    });
    await firstLine.scrollIntoViewIfNeeded();
    await firstLine.evaluate(node => {
      const scroller = node.closest(".chatview__scroll");
      scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12;
    });
    await selectParagraphs();
    await actions.waitFor();
    const [menuBox, scrollBox, paragraphBox] = await Promise.all([actions, viewport, lastLine].map(locator => locator.boundingBox()));
    assert(menuBox.y >= paragraphBox.y + paragraphBox.height, "Selection menu opens below text near the top edge");
    assert(menuBox.x >= scrollBox.x && menuBox.x + menuBox.width <= scrollBox.x + scrollBox.width);
    assert(menuBox.y + menuBox.height <= scrollBox.y + scrollBox.height);
    await page.screenshot({ path: join(output, "reply-selection-dark.png") });
    await viewport.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await actions.waitFor({ state: "hidden" });
    await page.evaluate(theme => {
      if (theme === null) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = theme;
    }, originalTheme);
    await page.setViewportSize({ width: 1440, height: 900 });

    await firstLine.scrollIntoViewIfNeeded();
    await lastLine.evaluate(node => document.getSelection().selectAllChildren(node));
    await actions.waitFor();
    await addToChat.click();
    assert.equal(await mainInput.inputValue(), "");
    await reference.first().click();
    await quoteChip(main, 2).waitFor();
    await main.getByRole("button", { name: "移除全部引用" }).click();
    await quoteChip(main, 2).waitFor({ state: "hidden" });
    await reference.first().click();
    await quoteChip(main).waitFor();
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      useSessionStore.getState().startStreaming("review-conversation", "quote-queue-test");
    });
    await main.getByRole("button", { name: "加入队列", exact: true }).click();
    await main.getByRole("button", { name: "待发送 1 条", exact: true }).click();
    const queued = main.getByRole("listitem").filter({ has: page.getByRole("button", { name: "编辑消息：仅引用消息", exact: true }) });
    await queued.getByRole("button", { name: "1 条引用", exact: true }).click();
    await quotePreview.waitFor();
    assert.equal(await quotePreview.locator("blockquote").textContent(), "侧边聊天回复");
    assert(await quotePreview.getByText("来自侧边聊天", { exact: true }).isVisible());
    await page.keyboard.press("Escape");
    await quoteChip(main).waitFor({ state: "hidden" });
  } finally {
    await page.close();
  }
}

async function validateNewSideChat(browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const workspace = page.getByRole("complementary", { name: "工作区面板" });
  const launcher = workspace.getByRole("region", { name: "新标签页", exact: true });
  const side = workspace.getByRole("region", { name: "侧边聊天", exact: true });
  const input = side.getByRole("textbox", { name: "侧边聊天输入" });
  const first = workspace.getByRole("tab", { name: "回应问候", exact: true });
  const second = workspace.getByRole("tab", { name: "侧边聊天 2", exact: true });
  const newChat = () => launcher.getByRole("button", { name: "侧边聊天", exact: true }).click();
  const newTab = () => workspace.getByRole("button", { name: "新标签页", exact: true }).click();
  try {
    await page.goto(base);
    const expand = page.getByRole("button", { name: "展开工作区", exact: true });
    await page.locator(".session-header").waitFor();
    if (await expand.count()) await expand.click();
    await newChat();
    await input.fill("第一条侧边会话的消息");
    await input.press("Enter");
    await side.getByText("侧边聊天回复", { exact: true }).waitFor();
    await page.evaluate(async () => {
      const { useSessionsStore } = await import("/src/stores/sessions-store.ts");
      useSessionsStore.getState().upsert({ sessionId: "review-workspace-side-chat", title: "回应问候" });
    });
    await first.waitFor();
    await input.fill("第一条草稿");

    await newTab();
    await newChat();
    await second.waitFor();
    assert.equal(await input.inputValue(), "");
    assert.equal(await side.getByText("侧边聊天回复", { exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => window.workbenchCalls.filter(call => call.command === "agent_new_session").length), 1);
    await input.fill("第二条草稿");
    await first.click();
    await side.getByText("侧边聊天回复", { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "第一条草稿");
    await second.click();
    assert.equal(await input.inputValue(), "第二条草稿");

    await workspace.getByRole("button", { name: "关闭标签 侧边聊天 2", exact: true }).click();
    await second.waitFor({ state: "hidden" });
    assert.equal(await first.getAttribute("aria-selected"), "true");
    assert.equal(await input.inputValue(), "第一条草稿");
    await newTab();
    assert.equal(await launcher.getByText("已保存的侧边聊天", { exact: true }).count(), 0);
    await newChat();
    await second.waitFor();
    assert.equal(await input.inputValue(), "");
    await input.fill("重新创建的草稿");
    await page.reload();
    await second.waitFor();
    assert.equal(await second.getAttribute("aria-selected"), "true");
    assert.equal(await input.inputValue(), "重新创建的草稿");
    await workspace.getByRole("button", { name: "关闭标签 侧边聊天 2", exact: true }).click();
    await workspace.getByRole("tab", { name: /^(回应问候|侧边聊天)$/ }).waitFor();
    await page.evaluate(() => { window.workspaceAuditHoldSideTurn = true; });
    await input.fill("正在生成时关闭");
    await input.press("Enter");
    await page.waitForFunction(() => Boolean(window.workspaceAuditReleaseSideTurn));
    await page.evaluate(async () => {
      const { usePermissionStore } = await import("/src/stores/permission-store.ts");
      usePermissionStore.getState().request({
        sessionId: "review-workspace-side-chat", requestId: "side-pending", toolCallId: "side-tool",
        toolKind: "execute", title: "侧边任务授权", options: [{ kind: "allow", optionId: "allow-once", title: "允许一次" }],
      });
    });
    await side.getByRole("button", { name: "允许一次", exact: true }).waitFor();
    await side.locator(".permission-picker__trigger").click();
    assert(await page.getByRole("menuitemradio", { name: /^帮我批准/ }).isEnabled());
    await page.keyboard.press("Escape");
    await page.evaluate(async () => {
      const { usePermissionStore } = await import("/src/stores/permission-store.ts");
      usePermissionStore.getState().close("side-pending", "review-workspace-side-chat");
    });
    await side.getByRole("button", { name: "允许一次", exact: true }).waitFor({ state: "hidden" });
    await workspace.getByRole("button", { name: /^关闭标签 (回应问候|侧边聊天)$/ }).click();
    await workspace.waitFor({ state: "hidden" });
    assert.equal(await page.getByRole("alertdialog").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.workbenchCalls
      .filter(call => call.command === "agent_delete_session").map(call => call.args.sessionId)), ["review-workspace-side-chat"]);
    assert.equal(await page.locator(".chatview__main").isVisible(), true);
    await expand.click();
    await newChat();
    assert.equal(await input.inputValue(), "");
    assert.equal(await side.getByText("正在生成时关闭", { exact: true }).count(), 0);
    assert.equal(await first.count(), 0);
  } finally {
    await page.close();
  }
}

try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  await validateNewSideChat(browser);
  await validateReplySelection(browser);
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
    await page.waitForFunction(() => {
      const panel = document.querySelector("#session-workspace");
      const header = document.querySelector(".session-header");
      return (panel && !panel.hidden) || (header && getComputedStyle(header).visibility !== "hidden");
    });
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
  const permissionModeUpdates = () => page.evaluate(() => window.workbenchCalls
    .filter(call => ["permission_mode_set", "desktop_permission_mode_set"].includes(call.command)).map(call => call.args));
  await sideInput.fill("");
  await side.getByRole("button", { name: "上下文用量暂不可用", exact: true }).click();
  await page.getByRole("dialog", { name: "上下文详情" }).getByText("发送首条消息后显示此会话的上下文用量。", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await side.getByRole("button", { name: "请求批准", exact: true }).click();
  await page.getByRole("menuitemradio", { name: /^帮我批准/ }).click();
  await side.getByRole("button", { name: "帮我批准", exact: true }).waitFor();
  assert(await page.locator(".chatview__main").getByRole("button", { name: "请求批准", exact: true }).isVisible());
  assert.deepEqual(await permissionModeUpdates(), [{ mode: "auto", confirmedFullAccess: false }]);
  await openSideChat();
  await side.getByRole("button", { name: "帮我批准", exact: true }).waitFor();
  await page.evaluate(() => {
    const original = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (args.sessionId === "review-workspace-side-chat") {
        if (command === "agent_session_info") return { sessionId: args.sessionId, context: { used: 10000, total: 100000, usagePct: 10,
          messageTokens: 2000, toolDefinitionsTokens: 3000, systemPromptTokens: 5000 } };
      }
      return original(command, args);
    };
  });
  await sideInput.fill("检查任务权限设置");
  await sideInput.press("Enter");
  await side.getByText("侧边聊天回复", { exact: true }).waitFor();
  assert(await page.evaluate(() => window.workbenchCalls.some(call => call.command === "agent_new_session"
    && call.args.permissionMode === "auto" && call.args.expectedPermissionMode === "auto")));
  assert(await page.evaluate(() => window.workbenchCalls.some(call => call.command === "agent_send"
    && call.args.sessionId === "review-workspace-side-chat" && call.args.mode === "agent")));
  await side.getByRole("button", { name: "帮我批准", exact: true }).click();
  await page.getByRole("menuitemradio", { name: /^完全访问/ }).click();
  const confirmation = page.getByRole("alertdialog", { name: "开启完全访问权限？" });
  await confirmation.waitFor();
  assert.deepEqual(await permissionModeUpdates(), []);
  await confirmation.getByRole("button", { name: "开启完全访问", exact: true }).click();
  await side.getByRole("button", { name: "完全访问权限", exact: true }).waitFor();
  assert.deepEqual(await permissionModeUpdates(), [{ sessionId: "review-workspace-side-chat", mode: "always-approve", confirmedFullAccess: true }]);
  assert(await page.locator(".chatview__main").getByRole("button", { name: "请求批准", exact: true }).isVisible());
  await side.getByRole("button", { name: "上下文已使用 10%", exact: true }).waitFor();
  await sideInput.blur();
  await page.screenshot({ path: join(output, "independent-toolbar.png") });
  assert.deepEqual(errors, []);
  writeFileSync(join(output, "geometry.json"), JSON.stringify(evidence, null, 2));
  console.log(`Side chat passed independent tabs, direct close, reply selection actions, ${evidence.length} layouts, independent permissions/usage, permission confirmation, multiline drafts, recovery/retry, history following and deletion recovery. Evidence: ${output}`);
} finally { await browser?.close(); await server.close(); }
