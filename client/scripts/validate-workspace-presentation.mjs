import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { createUiReviewServer, reviewChromium } from "./ui-review-runtime.mjs";
import { workspaceFileAction } from "./session-review-navigation.mjs";

async function validateDockedResults(browser, base) {
  const wide = { width: 2300, height: 826 };
  const page = await browser.newPage({ viewport: wide });
  page.setDefaultTimeout(10000);
  const panel = page.getByRole("complementary", { name: "工作区面板" });
  const docked = page.getByRole("region", { name: "成果与进度", exact: true });
  const floating = page.getByRole("menu", { name: "成果与进度", exact: true });
  const trigger = page.locator(".session-header").getByRole("button", { name: "成果与进度", exact: true });
  const previewTrigger = panel.getByRole("button", { name: "成果与进度", exact: true });
  const file = name => docked.getByRole("button", { name, exact: true });
  const tab = name => panel.getByRole("tab", { name, exact: true, selected: true });
  const list = docked.locator(".session-artifacts-menu__body");
  try {
    await page.goto(base + "&state=artifact-links&workspaceAudit=1", { waitUntil: "domcontentloaded", timeout: 45_000 });
    await trigger.click();
    await file("使用 说明.md").click();
    await tab("使用 说明.md").waitFor();
    assert.equal(await file("使用 说明.md").getAttribute("aria-current"), "true");
    await file("build.log").click();
    await tab("build.log").waitFor();
    assert.equal(await file("build.log").getAttribute("aria-current"), "true");
    await panel.getByRole("tab", { name: "使用 说明.md", exact: true }).click();
    await page.locator(".chatview__main .echo-composer__input").focus();
    assert.equal(await file("使用 说明.md").getAttribute("aria-current"), "true");
    assert.equal(await file("build.log").getAttribute("aria-current"), null);
    assert.equal(await page.evaluate(async () =>
      (await import("/src/lib/keyboard-scope.ts")).isGlobalShortcutBlocked()), false);

    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const chat = useSessionStore.getState();
      chat.setPlan({ entries: [{ content: "核对交付件", status: "in_progress", priority: "high" }] });
      chat.setMessages([...chat.messages, { id: "summary-long-list", role: "assistant", complete: true, parts: [{
        kind: "tool_call", toolCall: {
          toolCallId: "summary-write-files", title: "生成工作文件", kind: "edit", status: "completed",
          content: Array.from({ length: 30 }, (_, index) => ({
            type: "diff", diff: { path: `src/Check${index}.java`, old: "", new: "示例" },
          })),
        },
      }] }]);
    });
    await file("Check29.java").waitFor();
    const scrolled = await list.evaluate(async node => {
      node.scrollTop = node.scrollHeight;
      await new Promise(requestAnimationFrame);
      return node.scrollTop;
    });
    assert.ok(scrolled > 0);
    await docked.getByRole("button", { name: "任务进度", exact: true }).click();
    await docked.getByRole("button", { name: "返回成果与进度", exact: true }).click();
    assert.equal(await list.evaluate(node => node.scrollTop), scrolled);

    await page.setViewportSize({ ...wide, width: 1130 });
    await docked.waitFor({ state: "hidden" });
    assert.ok(await floating.isHidden());
    await page.setViewportSize(wide);
    await docked.waitFor();
    assert.equal(await list.evaluate(node => node.scrollTop), scrolled);

    await panel.getByRole("button", { name: "铺满工作区", exact: true }).click();
    await previewTrigger.waitFor();
    assert.ok(await trigger.isHidden());
    assert.ok(await floating.isHidden());
    await previewTrigger.click();
    const selectedFile = floating.getByRole("menuitem", { name: "使用 说明.md", exact: true });
    assert.equal(await selectedFile.getAttribute("aria-current"), "true");
    await floating.getByRole("menuitem", { name: "internal.ts", exact: true }).click();
    await tab("internal.ts").waitFor();
    await floating.waitFor({ state: "hidden" });
    await previewTrigger.click();
    await floating.getByRole("menuitem", { name: "任务进度", exact: true }).click();
    await panel.getByRole("dialog", { name: "成果与进度", exact: true })
      .getByRole("button", { name: "返回成果与进度", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await panel.getByRole("dialog", { name: "成果与进度", exact: true }).waitFor({ state: "hidden" });
    await panel.getByRole("button", { name: "退出全屏视图", exact: true }).click();
    await docked.waitFor();
    await docked.getByRole("button", { name: "收起成果与进度", exact: true }).click();
    await docked.waitFor({ state: "hidden" });
    assert.ok(await trigger.evaluate(button => button === document.activeElement));
  } finally {
    await page.close();
  }
}

export async function validateWorkspacePresentation(browser, base) {
  await validateDockedResults(browser, base);
  const page = await browser.newPage({
    viewport: { width: 1130, height: 826 },
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const url = base + "&platform=mac&windowChrome=1&state=artifact-links&workspaceAudit=1";
  const panel = page.getByRole("complementary", { name: "工作区面板" });
  const mainTabs = panel.getByRole("tablist", { name: "工作区文件和预览标签" });
  const composer = page.locator(".chatview__main .echo-composer__input");
  const chooseFile = async name => {
    const search = panel.getByRole("searchbox", { name: "查找工作区文件或输入网址" });
    await search.fill(name);
    await panel.getByRole("button", { name, exact: true }).click();
  };
  const chooseLauncher = () => panel.getByRole("button", { name: "新标签页", exact: true }).click();
  const openChanges = async () => {
    const entry = panel.getByRole("button", { name: "变更", exact: true });
    await entry.click();
  };
  const tab = name => panel.getByRole("tab", { name, exact: true });
  const allTabs = panel.getByRole("button", { name: "所有标签页", exact: true });
  const picker = page.getByRole("dialog", { name: "所有标签页", exact: true });
  const tabSearch = picker.getByRole("combobox", { name: "搜索标签页" });
  const pickTab = async name => {
    await allTabs.click();
    await picker.getByRole("option", { name, exact: true }).click();
    await mainTabs.getByRole("tab", { name, exact: true, selected: true }).waitFor();
  };
  const sidebarSession = id => page.locator(`.sidebar__conv[data-session-id="${id}"] .sidebar__conv-select`);
  const requestApproval = (id, owner = "review-conversation") => page.evaluate(async ({ requestId, sessionId }) => {
    const { usePermissionStore } = await import("/src/stores/permission-store.ts");
    usePermissionStore.getState().request({
      requestId, sessionId, toolCallId: requestId,
      toolKind: "edit", title: "批准修改交付物", rawInput: { path: "/review/交付记录.md", content: "正文" },
      options: [{ optionId: "allow", kind: "allow", title: "允许一次" }, { optionId: "deny", kind: "deny", title: "拒绝本次" }],
    });
  }, { requestId: id, sessionId: owner });
  const dismissApproval = (id, name, optionId) => page.getByRole("button", { name, exact: true }).click().then(() =>
    page.waitForFunction(({id, optionId}) => window.workbenchCalls.some(call => call.command === "agent_resolve_permission" && call.args.requestId === id && call.args.optionId === optionId), {id, optionId}));
  const header = page.locator(".session-header");
  const middle = header.getByRole("button", { name: "成果与进度", exact: true });
  const results = page.getByRole("menu", { name: "成果与进度", exact: true });
  const emptyResults = results.getByRole("menuitem", { name: "暂无成果和任务进度" });
  const openDirectory = results.getByRole("menuitem", { name: "打开工作目录", exact: true });
  const progress = results.getByRole("menuitem", { name: "任务进度", exact: true });
  const steps = results.getByRole("list", { name: "当前计划步骤" }).getByRole("listitem");
  const dockedResults = page.getByRole("region", { name: "成果与进度", exact: true });
  const deliverables = results.getByRole("group", { name: "最终成果", exact: true });
  const workFiles = results.getByRole("group", { name: "工作文件", exact: true });
  const headerActions = () => header.locator(".session-header__actions button").evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-label")));
  try {
    await page.goto(base + "&state=complete&workspace=missing", { waitUntil: "domcontentloaded", timeout: 45_000 });
    await middle.press("ArrowDown");
    await emptyResults.waitFor();
    assert.ok(await emptyResults.evaluate(item => item === document.activeElement));
    assert.equal(await openDirectory.count(), 0);
    await page.keyboard.press("Escape");
    assert.ok(await middle.evaluate(button => button === document.activeElement));
    assert.deepEqual(await headerActions(), ["任务操作", "成果与进度", "展开工作区"]);
    await page.goto(base + "&state=empty", { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.getByRole("button", { name: "展开工作区", exact: true }).waitFor();
    await page.waitForFunction(() => window.workbenchCalls.some(call => call.command === "tasks_list"));
    await middle.click();
    assert.equal(await emptyResults.getAttribute("aria-disabled"), "true");
    await openDirectory.click();
    await page.waitForFunction(() => window.workbenchCalls.some(call => call.command === "open_path"
      && call.args.path === call.args.cwd && call.args.path.endsWith("/desktop-client")));
    assert.ok(await results.isHidden());
    const expand = page.getByRole("button", { name: "展开工作区", exact: true });
    const expandBox = await expand.boundingBox();
    await expand.click();
    await tab("新标签页").waitFor();
    assert.equal(await header.getByRole("button", { name: "展开工作区", exact: true }).count(), 0, "Header expand entry yields to the workspace panel");
    const collapseBox = await panel.getByRole("button", { name: "收起工作区", exact: true }).boundingBox();
    assert.ok(expandBox && collapseBox
      && Math.abs(expandBox.x - collapseBox.x) < 1 && Math.abs(expandBox.y - collapseBox.y) < 1
      && Math.abs(expandBox.width - collapseBox.width) < 1 && Math.abs(expandBox.height - collapseBox.height) < 1,
      `Workspace collapse control takes over the expand entry position: ${JSON.stringify({ expandBox, collapseBox })}`);
    assert.equal(await mainTabs.getByRole("tab").count(), 1);
    assert.equal(await allTabs.count(), 0);
    assert.equal(await tab("新标签页").getAttribute("aria-selected"), "true");
    await panel.getByRole("button", { name: "关闭标签 新标签页", exact: true }).click();
    await panel.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.matches(".chatview__main .echo-composer__input"));
    await expand.click();
    await chooseLauncher();
    await tab("新标签页").waitFor();
    const launcherSearch = panel.getByRole("searchbox", { name: "查找工作区文件或输入网址" });
    assert.ok(await launcherSearch.evaluate(input => input === document.activeElement));
    const searchFocus = await launcherSearch.evaluate(input => {
      const field = getComputedStyle(input.closest("form"));
      const text = getComputedStyle(input);
      return { innerOutline: text.outlineStyle, outerOutline: field.outlineStyle,
        outerWidth: field.outlineWidth, outerOffset: field.outlineOffset, matchesBorder: field.outlineColor === field.borderTopColor,
        neutral: new Set(field.outlineColor.match(/\d+/g)?.slice(0, 3)).size === 1 };
    });
    assert.deepEqual(searchFocus, { innerOutline: "none", outerOutline: "solid", outerWidth: "1px", outerOffset: "-1px", matchesBorder: true, neutral: true },
      "Search focus uses a single neutral inset indicator instead of blue and inner rectangular outlines");
    assert.equal(await panel.getByRole("button", { name: "终端", exact: true }).count(), 1);
    assert.equal(await panel.getByRole("button", { name: "成果", exact: true }).count(), 0);
    assert.equal(await panel.getByRole("button", { name: "任务", exact: true }).count(), 0);
    const launcherMenu = page.getByRole("menu", { name: "工作区工具", exact: true });
    const homeEntries = panel.getByRole("group", { name: "常用入口", exact: true });
    await panel.getByRole("button", { name: "更多工具", exact: true }).click();
    await launcherMenu.getByRole("menuitemcheckbox", { name: "取消固定变更", exact: true }).click();
    assert.ok(await launcherMenu.isVisible(), "Pinning stays in the menu");
    assert.equal(await homeEntries.getByRole("button", { name: "变更", exact: true }).count(), 0);
    await launcherMenu.getByRole("menuitem", { name: "变更", exact: true }).click();
    await panel.getByRole("region", { name: "文件变更", exact: true }).waitFor();
    await chooseLauncher();
    assert.equal(await homeEntries.getByRole("button", { name: "变更", exact: true }).count(), 0, "Unpinned tools stay hidden after reopening the launcher");
    await panel.getByRole("button", { name: "更多工具", exact: true }).click();
    await launcherMenu.getByRole("menuitem", { name: "自定义", exact: true }).click();
    const customizer = panel.getByRole("region", { name: "自定义快捷入口", exact: true });
    assert.equal(await page.getByRole("dialog", { name: "自定义快捷入口", exact: true }).count(), 0);
    assert.equal(await customizer.getByRole("checkbox", { name: "在首页显示变更", exact: true }).isChecked(), false);
    await customizer.getByRole("checkbox", { name: "在首页显示变更", exact: true }).check();
    await customizer.getByRole("button", { name: "调整任务文件顺序", exact: true }).press("ArrowLeft");
    await customizer.getByRole("button", { name: "完成", exact: true }).click();
    assert.deepEqual(await homeEntries.getByRole("button").allTextContents(), ["侧边聊天", "变更", "任务文件", "终端"]);
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "更多工具");
    await panel.getByRole("button", { name: "更多工具", exact: true }).click();
    await launcherMenu.getByRole("menuitem", { name: "自定义", exact: true }).click();
    await customizer.getByRole("button", { name: "自定义选项", exact: true }).click();
    await page.getByRole("menuitem", { name: "恢复默认", exact: true }).click();
    await customizer.getByRole("button", { name: "完成", exact: true }).click();
    assert.deepEqual(await homeEntries.getByRole("button").allTextContents(), ["侧边聊天", "变更", "终端", "任务文件"]);
    await panel.getByRole("button", { name: "收起工作区", exact: true }).click();
    await page.goto(base + "&state=empty&tasksInitialFailure=1", { waitUntil: "domcontentloaded", timeout: 45_000 });
    await middle.click();
    await page.getByRole("menuitem", { name: "任务进度", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "后台任务暂不可读" }).waitFor();
    await page.getByRole("button", { name: "重试加载运行中任务", exact: true }).click();
    await page.getByText("恢复的后台任务", { exact: true }).waitFor();
    await page.goto(base + "&state=plan", { waitUntil: "domcontentloaded", timeout: 45_000 });
    const compactViewport = page.viewportSize();
    const wideViewport = { ...compactViewport, width: 1680 };
    const history = page.locator(".chatview__scroll");
    const closedHistory = await history.boundingBox();
    const closedComposer = await composer.boundingBox();
    await middle.click();
    await steps.first().waitFor();
    assert.deepEqual(await steps.allTextContents(), ["进行中：验证工作台交互与交付"]);
    assert.equal(await results.getByRole("group").count(), 0);
    assert.equal(await progress.getAttribute("aria-description"), "计划");
    assert.deepEqual(await history.boundingBox(), closedHistory, "The compact summary overlays the history");
    assert.deepEqual(await composer.boundingBox(), closedComposer, "The compact summary leaves the composer in place");
    const compactSummary = await results.boundingBox();
    assert.ok(Math.abs(compactViewport.width - compactSummary.x - compactSummary.width - 8) < 1, "The compact summary is 8px from the right edge");

    await page.setViewportSize(wideViewport);
    await dockedResults.waitFor();
    const dockedHistory = await history.boundingBox();
    const dockedComposer = await composer.boundingBox();
    const dockedSummary = await dockedResults.boundingBox();
    assert.ok(dockedSummary.x >= dockedHistory.x + dockedHistory.width - 1, "The wide summary sits alongside the history");
    assert.ok(Math.abs(wideViewport.width - dockedSummary.x - dockedSummary.width - 8) < 1, "The docked summary keeps the same right inset");
    await middle.click();
    await dockedResults.waitFor({ state: "hidden" });
    assert.ok((await history.boundingBox()).width > dockedHistory.width + dockedSummary.width - 1, "Closing the summary restores reading space");
    assert.ok((await composer.boundingBox()).x > dockedComposer.x + 100, "The composer recenters when the summary closes");
    await middle.click();
    await dockedResults.waitFor();
    await page.setViewportSize(compactViewport);
    await dockedResults.waitFor({ state: "hidden" });
    assert.ok(await results.isHidden(), "A docked summary clears the conversation when space runs out");
    assert.deepEqual(await history.boundingBox(), closedHistory);
    await page.setViewportSize(wideViewport);
    await dockedResults.waitFor();
    await page.setViewportSize(compactViewport);
    await middle.click();
    await steps.first().waitFor();

    await progress.click();
    await page.getByRole("region", { name: "任务进度", exact: true }).getByRole("tab", { name: "计划", exact: true }).waitFor();
    await page.getByRole("button", { name: "展开工作区", exact: true }).click();
    await openChanges();
    await panel.getByRole("region", { name: "文件变更" }).waitFor();
    assert.equal(await panel.getByRole("button", { name: "Git 工作区", exact: true }).count(), 0);
    await panel.getByRole("button", { name: "关闭标签 变更", exact: true }).click();
    await panel.waitFor({ state: "hidden" });

    await page.goto(base + "&state=empty", { waitUntil: "domcontentloaded", timeout: 45_000 });
    await middle.click();
    await emptyResults.waitFor();
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const chat = useSessionStore.getState();
      chat.startStreaming(chat.sessionId, "live-summary");
      const { messages } = useSessionStore.getState();
      chat.setMessages(messages.map(message => ({ ...message, parts: [
        { kind: "tool_call", toolCall: {
          toolCallId: "write-cover", title: "准备封面", kind: "edit", status: "completed",
          content: ["cover.png", "C:\\Users\\Taurus\\AppData\\Local\\Temp\\haotian-browser-test\\logic.mjs", "/tmp/check/smoke.mjs"]
            .map(path => ({ type: "diff", diff: { path, old: "", new: "示例内容" } })),
        } },
        { kind: "tool_call", toolCall: {
          toolCallId: "declare-slides", title: "声明交付文件", kind: "plan", toolName: "todo_write", status: "completed",
          rawInput: { expectedOutputs: ["slides.pptx"] }, content: [],
        } },
      ] })));
    });
    await workFiles.getByRole("menuitem", { name: "cover.png" }).waitFor();
    assert.deepEqual(await workFiles.getByRole("menuitem").allTextContents(), ["cover.png"],
      "Temporary scripts stay out of live work files even when the fixture allows all reads");
    assert.equal(await deliverables.count(), 0, "Intermediate images and unwritten declarations do not create a final results section");
    assert.equal(await steps.count(), 0);
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const chat = useSessionStore.getState();
      chat.setPlan({ entries: [{ content: "编排演示文稿", status: "in_progress", priority: "high" }] });
    });
    await progress.waitFor();
    assert.equal(await steps.count(), 0, "Files take priority over inline plan steps");
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const chat = useSessionStore.getState();
      chat.setMessages(chat.messages.map(message => ({ ...message, parts: [...message.parts, {
        kind: "tool_call", toolCall: {
          toolCallId: "write-slides", title: "生成演示文稿", kind: "edit", status: "completed",
          content: [{ type: "diff", diff: { path: "slides.pptx", old: "", new: "示例文稿" } }],
        },
      }] })));
      chat.setPlan({ entries: [{ content: "编排演示文稿", status: "completed", priority: "high" }] });
    });
    await deliverables.getByRole("menuitem", { name: "slides.pptx" }).waitFor();
    assert.equal(await steps.count(), 0);
    assert.deepEqual(await workFiles.getByRole("menuitem").allTextContents(), ["cover.png"]);
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const chat = useSessionStore.getState();
      chat.setPlan(null);
      chat.setMessages(chat.messages.map(message => ({ ...message, parts: [...message.parts, {
        kind: "tool_call", toolCall: {
          toolCallId: "remove-cover", title: "删除临时封面", kind: "delete", status: "completed",
          rawInput: { path: "cover.png" }, content: [],
        },
      }] })));
    });
    await workFiles.waitFor({ state: "detached" });
    await steps.first().waitFor({ state: "detached" });
    assert.ok(await deliverables.isVisible(), "The open summary updates independently of the plan and work files");

    const longName = "android-acceptance-journey-and-screenshot-regression-test-results.json";
    const project = "C:\\Users\\Taurus\\Documents\\EchoAgent\\Tasks\\bdff0081-1d42-439a-98ac-1234567890ab";
    await page.evaluate(async paths => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      const chat = useSessionStore.getState();
      chat.setMessages([...chat.messages, { id: "long-paths", role: "assistant", complete: true, parts: [{
        kind: "tool_call", toolCall: {
          toolCallId: "write-project", title: "生成工程文件", kind: "edit", status: "completed",
          content: paths.map(path => ({ type: "diff", diff: { path, old: "", new: "示例内容" } })),
        },
      }] }]);
    }, [longName, project + "\\app\\build.gradle", project + "\\core\\build.gradle",
      ...Array.from({ length: 20 }, (_, index) => "app/src/Result" + index + ".java")]);
    const longLabel = results.getByText(longName, { exact: true });
    await longLabel.waitFor();
    assert.ok(await results.locator(".session-artifacts-menu__body")
      .evaluate(list => list.scrollWidth === list.clientWidth && list.scrollHeight > list.clientHeight),
      "Long file lists should scroll only vertically");
    assert.ok(await longLabel.evaluate(label => label.scrollWidth > label.clientWidth && getComputedStyle(label).textOverflow === "ellipsis"));
    await longLabel.hover();
    await page.getByRole("tooltip").filter({ hasText: longName }).waitFor();
    const appBuild = results.getByRole("menuitem", { name: project + "\\app\\build.gradle", exact: true });
    assert.equal(await appBuild.textContent(), "build.gradle · app");
    await appBuild.hover();
    await page.getByRole("tooltip").filter({ hasText: project + "\\app\\build.gradle" }).waitFor();

    await longLabel.click();
    const fileTab = mainTabs.getByRole("tab", { name: longName, exact: true, selected: true });
    const tabName = fileTab.locator(".artifact-tab__name");
    await tabName.hover();
    assert.ok(await tabName.evaluate(label => {
      const style = getComputedStyle(label);
      return label.scrollWidth > label.clientWidth && style.textOverflow === "ellipsis" && style.whiteSpace === "nowrap";
    }), "Long file names should truncate on a single line inside the tab");
    await page.getByRole("tooltip", { name: longName, exact: true }).waitFor();
    assert.ok(await mainTabs.evaluate(list => list.scrollWidth === list.clientWidth));
    await fileTab.getByRole("button", { name: "关闭标签 " + longName, exact: true }).click();
    await panel.waitFor({ state: "hidden" });

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await middle.waitFor();
    assert.deepEqual(await headerActions(), ["任务操作", "成果与进度", "展开工作区"]);
    const expandBoxAtRest = await page.getByRole("button", { name: "展开工作区", exact: true }).boundingBox();
    await middle.press("ArrowDown");
    await deliverables.getByRole("menuitem", { name: "使用 说明.md", exact: true }).waitFor();
    assert.deepEqual((await deliverables.getByRole("menuitem").allTextContents()).sort(), ["index.html", "使用 说明.md"]);
    assert.deepEqual((await workFiles.getByRole("menuitem").allTextContents()).sort(), ["build.log", "internal.ts"]);
    await page.keyboard.press("End");
    assert.ok(await workFiles.getByRole("menuitem", { name: "build.log", exact: true }).evaluate(item => item === document.activeElement));
    assert.ok(await panel.isHidden());
    await results.getByRole("menuitem", { name: "使用 说明.md", exact: true }).click();
    await panel.waitFor();
    await results.waitFor({ state: "hidden" });
    assert.ok(await panel.evaluate(node => !node.classList.contains("tool-side-panel--maximized")));
    await tab("使用 说明.md").waitFor();
    await chooseLauncher();
    await panel.getByRole("button", { name: "关闭标签 新标签页", exact: true }).click();
    await tab("新标签页").waitFor({ state: "detached" });
    await mainTabs.getByRole("tab", { name: "使用 说明.md", exact: true, selected: true }).waitFor();
    assert.ok(await panel.isVisible());
    assert.deepEqual(await mainTabs.getByRole("tab").allTextContents(), ["使用 说明.md"]);
    await panel.getByRole("button", { name: "关闭标签 使用 说明.md", exact: true }).click();
    await panel.waitFor({ state: "hidden" });
    await middle.click();
    assert.ok(await panel.isHidden());
    await results.getByRole("menuitem", { name: "index.html", exact: true }).click();
    await tab("交付网页").press("Delete");
    await panel.waitFor({ state: "hidden" });
    await expand.click();
    await tab("新标签页").waitFor();
    assert.equal(await tab("成果").count(), 0);
    await composer.fill("右侧开启时可以输入");
    await composer.press("Enter");
    await page.waitForFunction(() => window.workbenchCalls.some(call => call.command === "review_send" && call.args.text === "右侧开启时可以输入"));
    await composer.fill("审批前的草稿");
    await requestApproval("workspace-split-approval");
    await dismissApproval("workspace-split-approval", "允许一次", "allow");
    assert.equal(await composer.inputValue(), "审批前的草稿");
    assert.ok(await panel.isVisible());
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      useSessionStore.getState().startStreaming("review-conversation", "workspace-main-stop");
    });
    const mainStop = page.locator(".chatview__main").getByRole("button", { name: "停止任务", exact: true });
    assert.equal(await mainStop.count(), 1);
    await page.locator(".chatview__main").getByRole("button", { name: "加入队列", exact: true }).waitFor();
    await header.getByRole("button", { name: "任务操作", exact: true }).click();
    assert.equal(await page.getByRole("menuitem", { name: /停止/ }).count(), 0);
    await page.keyboard.press("Escape");
    await mainStop.click();
    await page.waitForFunction(() => window.workbenchCalls.some(call => call.command === "review_cancel"
      && call.args.sessionId === "review-conversation" && call.args.action === "stop" && call.args.promptId === "workspace-main-stop"));
    assert.equal(await composer.inputValue(), "审批前的草稿");
    assert.ok(await panel.isVisible());

    await chooseLauncher();
    const workspaceSearch = panel.getByRole("searchbox", { name: "查找工作区文件或输入网址" });
    await page.evaluate(() => { window.workspaceAuditUnreadable = true; });
    await workspaceSearch.fill("说明.md");
    await panel.getByRole("alert").filter({ hasText: "读取目录失败：权限不足（目录 401）" }).waitFor();
    assert.equal(await panel.getByText("没有找到匹配的文件。", { exact: true }).count(), 0);
    await page.evaluate(() => {
      window.workspaceAuditUnreadable = false;
      window.workspaceAuditUnreadableChild = true;
    });
    const retrySearch = panel.getByRole("button", { name: "重试查找", exact: true });
    await retrySearch.press("Enter");
    assert.ok(await workspaceSearch.evaluate(element => document.activeElement === element));
    assert.equal(await workspaceSearch.inputValue(), "说明.md");
    await panel.getByRole("status").filter({ hasText: "部分目录或文件无法读取" }).waitFor();
    assert.ok(await panel.getByRole("button", { name: "说明.md", exact: true }).isVisible());
    await workspaceSearch.fill("补充.md");
    await panel.getByRole("status").filter({ hasText: "已搜索范围内无匹配" }).waitFor();
    assert.equal(await panel.getByText("没有找到匹配的文件。", { exact: true }).count(), 0);
    await page.evaluate(() => { window.workspaceAuditUnreadableChild = false; });
    await retrySearch.press("Enter");
    await panel.getByRole("button", { name: "nested/补充.md", exact: true }).waitFor();
    assert.ok(await workspaceSearch.evaluate(element => document.activeElement === element));
    await page.keyboard.press("Enter");
    await tab("补充.md").waitFor();
    await chooseLauncher();
    await chooseFile("说明.md");
    await chooseLauncher();
    await chooseFile("接口.md");
    await tab("接口.md").waitFor();
    assert.ok(await mainTabs.evaluate(list => list.scrollWidth === list.clientWidth
      && list.scrollHeight === list.clientHeight), "The narrow workspace shows whole tabs without scrollbars");
    await allTabs.click();
    await tabSearch.waitFor();
    assert.ok(await tabSearch.evaluate(input => input === document.activeElement));
    assert.deepEqual(await picker.getByRole("option").allTextContents(), ["补充.md", "说明.md", "接口.md"]);
    assert.equal(await picker.getByRole("option", { selected: true }).textContent(), "接口.md");
    await tabSearch.fill("说明");
    await tabSearch.press("Enter");
    await mainTabs.getByRole("tab", { name: "说明.md", exact: true, selected: true }).waitFor();
    await workspaceFileAction(page, "引用到主会话");
    await page.waitForFunction(() => document.querySelector(".chatview__main .echo-composer__input")?.value.includes("说明.md"));
    assert.match(await composer.inputValue(), /审批前的草稿[\s\S]*说明\.md/);
    await chooseLauncher();
    await panel.getByRole("searchbox", { name: "查找工作区文件或输入网址" }).fill("https://example.org");
    const openUrl = panel.getByRole("button", { name: "打开网址", exact: true });
    assert.equal(await openUrl.count(), 1);
    await openUrl.click();
    await tab("网页验收样例").waitFor();
    await chooseLauncher();
    await panel.getByRole("searchbox", { name: "查找工作区文件或输入网址" }).fill("example.com");
    await panel.getByRole("searchbox", { name: "查找工作区文件或输入网址" }).press("Enter");
    await tab("example.com").waitFor();
    const browserVisible = visible => page.waitForFunction(expected => {
      const layout = window.workbenchCalls.filter(call => call.command === "browser_panel" && call.args.action.kind === "layout").at(-1);
      return layout && Boolean(layout.args.action.bounds) === expected;
    }, visible);
    await browserVisible(true);
    await allTabs.click();
    await browserVisible(false);
    assert.equal(await tabSearch.inputValue(), "");
    assert.equal(await picker.getByRole("option").count(), 5);
    await tabSearch.press("Escape");
    await browserVisible(true);
    await pickTab("接口.md");
    await sidebarSession("review-other").click();
    assert.ok(await panel.isHidden());
    await sidebarSession("review-conversation").click();
    await tab("接口.md").waitFor();
    assert.equal(await tab("接口.md").getAttribute("aria-selected"), "true");
    await allTabs.click();
    await picker.getByRole("option", { name: "说明.md", exact: true }).waitFor();
    await picker.getByRole("option", { name: "网页验收样例", exact: true }).click();
    await page.waitForFunction(() => document.querySelector('input[aria-label="预览网址"]')?.value.includes("example.org"));
    assert.match(await panel.getByRole("textbox", { name: "预览网址" }).inputValue(), /example\.org/);

    await pickTab("接口.md");
    const sessionTitle = await header.locator(".main-topbar__title").innerText();
    const fillWorkspace = panel.getByRole("button", { name: "铺满工作区", exact: true });
    const restoreSplit = panel.getByRole("button", { name: "恢复分屏视图", exact: true });
    const exitFullView = panel.getByRole("button", { name: "退出全屏视图", exact: true });
    const returnToChat = panel.getByRole("button", { name: `${sessionTitle}，返回主会话`, exact: true });
    await fillWorkspace.click();
    await exitFullView.waitFor();
    assert.equal(await header.isVisible(), false, "Maximized workspace owns the top row");
    assert.equal(await returnToChat.innerText(), sessionTitle);
    const [chatBox, splitBox, stripBox, exitBox] = await Promise.all(
      [returnToChat, restoreSplit, mainTabs, exitFullView].map(control => control.boundingBox()),
    );
    assert.ok(chatBox && splitBox && stripBox && exitBox && expandBoxAtRest
      && chatBox.x + chatBox.width <= splitBox.x && splitBox.x + splitBox.width <= stripBox.x
      && Math.abs(exitBox.x + exitBox.width - expandBoxAtRest.x - expandBoxAtRest.width) < 1
      && Math.abs(exitBox.y - expandBoxAtRest.y) < 1,
      `The full-width header keeps the conversation and restore control before the tabs and the exit on the right: ${JSON.stringify({ chatBox, splitBox, stripBox, exitBox })}`);
    const viewport = page.viewportSize();
    await page.setViewportSize({ ...viewport, width: 1700 });
    await allTabs.waitFor({ state: "hidden" });
    const tabWidths = await mainTabs.getByRole("tab").evaluateAll(elements =>
      elements.map(element => element.getBoundingClientRect().width));
    assert.equal(tabWidths.length, 5);
    assert.ok(Math.max(...tabWidths) - Math.min(...tabWidths) < 1, "Workspace tabs keep the same width regardless of title");
    await page.setViewportSize(viewport);
    await restoreSplit.hover();
    await page.getByRole("tooltip").filter({ hasText: /^恢复分屏视图$/ }).waitFor();
    await restoreSplit.press("Enter");
    await header.waitFor();
    assert.ok(await fillWorkspace.evaluate(button => button === document.activeElement));
    assert.equal(await tab("接口.md").getAttribute("aria-selected"), "true");
    await fillWorkspace.click();
    await exitFullView.click();
    await header.waitFor();
    assert.equal(await tab("接口.md").getAttribute("aria-selected"), "true");
    await fillWorkspace.click();
    await returnToChat.click();
    await panel.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.matches(".chatview__main .echo-composer__input"));
    await header.getByRole("button", { name: "展开工作区", exact: true }).press("Enter");
    await page.waitForFunction(() => document.activeElement?.matches(".tool-side-panel__exit--expanded"));
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/session-store.ts");
      useSessionStore.getState().startStreaming("review-conversation", "workspace-maximized-stop");
    });
    await panel.getByRole("button", { name: "停止主任务", exact: true }).click();
    await page.waitForFunction(() => window.workbenchCalls.some(call => call.command === "review_cancel"
      && call.args.promptId === "workspace-maximized-stop"));
    await exitFullView.waitFor();
    await requestApproval("workspace-full-approval");
    await dismissApproval("workspace-full-approval", "拒绝本次", "deny");
    await composer.waitFor();
    assert.ok(await panel.evaluate(node => !node.classList.contains("tool-side-panel--maximized")));
    await panel.getByRole("button", { name: "收起工作区", exact: true }).click();
    await page.getByRole("button", { name: "展开工作区", exact: true }).click();
    assert.equal(await tab("接口.md").getAttribute("aria-selected"), "true");
    await page.reload();
    await tab("接口.md").waitFor();
    assert.equal(await tab("接口.md").getAttribute("aria-selected"), "true");
    await allTabs.click();
    await picker.getByRole("option", { name: "网页验收样例", exact: true }).waitFor();
    await picker.getByRole("option", { name: "example.com", exact: true }).click();
    await page.waitForFunction(() => document.querySelector('input[aria-label="预览网址"]')?.value.includes("example.com"));
    await allTabs.click();
    await picker.getByRole("option", { name: "网页验收样例", exact: true }).waitFor();
    await tabSearch.press("Escape");
    await tab("example.com").press("Delete");
    await tab("example.com").waitFor({ state: "detached" });
    await page.waitForFunction(() => window.workbenchCalls.some(call => call.command === "browser_panel" && call.args.action.kind === "close"));
    await chooseLauncher();
    await chooseFile("工作区网页.html");
    await tab("交付网页").waitFor();
    await page.waitForFunction(() => localStorage.getItem("echoagent.workspace-presentation.v1")?.includes("工作区网页.html"));
    await page.reload();
    await tab("交付网页").waitFor();
    await panel.getByRole("button", { name: "重新打开网页", exact: true }).click();
    await page.waitForFunction(() => window.workbenchCalls.some(call => call.command === "browser_panel"
      && call.args.action.kind === "artifact" && call.args.action.path.endsWith("工作区网页.html")));

    await chooseLauncher();
    await openChanges();
    await panel.getByRole("button", { name: "Git 工作区", exact: true }).click();
    assert.equal(await tab("变更").count(), 1);
    assert.equal(await tab("Git 工作区").count(), 0);
    await panel.getByRole("button", { name: "说明.md", exact: true }).first().click();
    await panel.getByText("+新内容", { exact: false }).waitFor();
    await page.evaluate(() => { window.workspaceAuditHoldGit = true; });
    await panel.getByRole("button", { name: "刷新", exact: true }).click();
    await panel.getByRole("button", { name: "取消查询", exact: true }).click();
    await panel.getByRole("alert").filter({ hasText: "已取消 Git 查询" }).waitFor();
    await page.evaluate(() => { window.workspaceAuditHoldGit = false; });
    await panel.getByRole("button", { name: "刷新", exact: true }).click();
    await panel.getByText("+新内容", { exact: false }).waitFor();
    await panel.getByRole("button", { name: "本任务", exact: true }).click();
    await panel.getByRole("region", { name: "文件变更" }).waitFor();
    await chooseLauncher();
    await panel.getByRole("button", { name: "终端", exact: true }).click();
    const terminal = panel.getByRole("textbox", { name: "终端输入", exact: true });
    await terminal.waitFor();
    await panel.getByRole("tab", { name: "desktop-client", exact: true }).waitFor();
    assert.ok(await terminal.evaluate(element => element === document.activeElement));
    const terminalInputs = () => page.evaluate(() => window.workbenchCalls
      .filter(call => call.command === "workspace_terminal" && call.args.action.kind === "input")
      .map(call => call.args.action.text));
    await terminal.dispatchEvent("keydown", { key: "Enter", keyCode: 229, isComposing: false });
    await terminal.fill("中文 空格");
    await terminal.fill("pwd");
    await terminal.press("Enter");
    await page.waitForFunction(() => window.workbenchCalls.some(call => call.command === "workspace_terminal" && call.args.action.text === "\r"));
    assert.deepEqual(await terminalInputs(), ["中文 空格", "pwd", "\r"], "The IME confirmation key must never be sent to the shell");
    await page.evaluate(() => { window.workspaceAuditRejectTerminalClose = true; });
    await panel.getByRole("button", { name: "终端操作", exact: true }).click();
    await page.getByRole("menuitem", { name: "结束终端", exact: true }).click();
    const closeTerminal = page.getByRole("alertdialog", { name: "结束终端会话？" });
    await closeTerminal.getByRole("button", { name: "结束", exact: true }).click();
    await closeTerminal.getByText("终端尚未退出，请重试").waitFor();
    await closeTerminal.getByRole("button", { name: "结束", exact: true }).click();
    await panel.getByRole("button", { name: "启动新终端", exact: true }).waitFor();
    await chooseLauncher();
    await panel.getByRole("button", { name: "侧边聊天", exact: true }).click();
    await panel.getByRole("heading", { name: "侧边聊天", exact: true }).waitFor();
    await panel.getByText("这里继续提问，不会打断主聊天", { exact: true }).waitFor();
    const sideInput = panel.getByRole("textbox", { name: "侧边聊天输入", exact: true });
    const mainHeader = await header.boundingBox();
    const workspaceHeader = await panel.locator(".tool-side-panel__header").boundingBox();
    assert.equal(workspaceHeader.y, mainHeader.y);
    assert.equal(workspaceHeader.height, mainHeader.height);
    await panel.getByRole("button", { name: "语音输入", exact: true }).waitFor();
    const sideModel = panel.locator(".model-selector__trigger");
    await sideModel.click();
    await page.getByRole("option", { name: "侧边评审模型" }).click();
    assert.match(await sideModel.textContent(), /侧边评审模型/);
    assert.match(await page.locator(".chatview__main .model-selector__trigger").textContent(), /主会话评审模型/);
    await page.evaluate(async () => {
      const { saveQuotaConfig, todayKey } = await import("/src/lib/usage-quota.ts");
      localStorage.setItem("echoagent.usage", JSON.stringify([{ date: todayKey(), modelId: "review", promptTokens: 1, completionTokens: 1, ts: Date.now() }]));
      saveQuotaConfig({ period: "daily", tokenLimit: 1, enforcement: "block" });
    });
    await sideInput.fill("配额达到时保留侧边草稿");
    await sideInput.press("Enter");
    await panel.getByRole("alert").filter({ hasText: "用量已达到" }).waitFor();
    assert.equal(await sideInput.inputValue(), "配额达到时保留侧边草稿");
    assert.equal(await page.evaluate(() => window.workbenchCalls.filter(call => call.command === "agent_new_session").length), 0);
    await page.evaluate(() => { localStorage.removeItem("echoagent.usage"); localStorage.removeItem("echoagent.quota"); });
    const quote = await page.locator(".chatview__main .msg__bubble").last().evaluate(bubble => {
      const range = document.createRange();
      range.selectNodeContents(bubble);
      const selection = document.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      return selection.toString().trim();
    });
    await panel.getByRole("button", { name: "引用主会话选区", exact: true }).click();
    await panel.getByRole("button", { name: "1 条引用", exact: true }).click();
    assert.equal(await page.getByRole("dialog", { name: "引用内容", exact: true }).locator("blockquote").textContent(), quote);
    await page.keyboard.press("Escape");
    await panel.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByRole("menuitem", { name: "添加文件", exact: true }).click();
    await panel.getByText("侧边附件.txt", { exact: true }).waitFor();
    await panel.getByRole("textbox", { name: "侧边聊天输入", exact: true }).fill("请简要解释这项工作");
    await panel.getByRole("textbox", { name: "侧边聊天输入", exact: true }).press("Enter");
    await page.waitForFunction(reference => window.workbenchCalls.some(call => call.command === "agent_send"
      && call.args.sessionId === "review-workspace-side-chat" && call.args.mode === "agent"
      && call.args.attachments?.includes("/review/EchoAgent/侧边附件.txt")
      && call.args.text.includes(reference) && !call.args.displayText.includes(reference)), quote);
    assert.ok(await page.evaluate(() => window.workbenchCalls.some(call => call.command === "agent_new_session" && call.args.modelId === "review/side")));
    await panel.getByText("侧边聊天回复", { exact: true }).waitFor();
    assert.ok(await panel.locator(".workspace-side-chat .msg--user .msg__bubble").isVisible());
    assert.ok(await panel.locator(".workspace-side-chat .msg--assistant .msg__body").isVisible());
    await sideModel.click();
    await page.getByRole("option", { name: "主会话评审模型" }).click();
    await page.waitForFunction(() => window.workbenchCalls.some(call => call.command === "agent_set_model"
      && call.args.sessionId === "review-workspace-side-chat" && call.args.modelId === "review/main"));
    assert.equal(await sidebarSession("review-workspace-side-chat").count(), 0);
    await composer.fill("主会话独立草稿");
    await requestApproval("workspace-side-approval", "review-workspace-side-chat");
    await panel.getByRole("button", { name: "允许一次", exact: true }).waitFor();
    assert.ok(await panel.getByRole("textbox", { name: "侧边聊天输入", exact: true }).isDisabled());
    assert.ok(await composer.isEnabled());
    assert.equal(await composer.inputValue(), "主会话独立草稿");
    await dismissApproval("workspace-side-approval", "允许一次", "allow");
    const mainComposer = page.locator(".chatview__main .echo-composer");
    const mainQuote = mainComposer.getByRole("button", { name: "1 条引用", exact: true });
    await panel.getByRole("button", { name: "铺满工作区", exact: true }).click();
    await panel.getByRole("button", { name: "引用到主会话", exact: true }).click();
    await mainQuote.waitFor();
    await page.waitForFunction(() => document.activeElement === document.querySelector(".chatview__main .echo-composer__input"));
    assert.equal(await composer.inputValue(), "主会话独立草稿");
    assert.ok(await panel.isVisible(), "A maximized workspace should return to split view");
    await sideInput.fill("侧边独立草稿");
    await sidebarSession("review-other").click();
    await panel.waitFor({ state: "hidden" });
    assert.equal(await mainQuote.count(), 0);
    await sidebarSession("review-conversation").click();
    await panel.getByText("侧边聊天回复", { exact: true }).waitFor();
    assert.equal(await tab("侧边聊天").getAttribute("aria-selected"), "true");
    assert.equal(await sideInput.inputValue(), "侧边独立草稿");
    await mainQuote.waitFor();
    await mainComposer.getByRole("button", { name: "移除引用" }).click();
    await page.setViewportSize({ width: 900, height: 826 });
    await page.locator(".tool-side-panel--maximized:not([hidden])").waitFor();
    await requestApproval("workspace-narrow-approval");
    await dismissApproval("workspace-narrow-approval", "允许一次", "allow");
    await panel.waitFor({ state: "hidden" });
    await composer.waitFor();
    const narrowExpandBox = await page.getByRole("button", { name: "展开工作区", exact: true }).boundingBox();
    await page.getByRole("button", { name: "展开工作区", exact: true }).click();
    await panel.getByText("侧边聊天回复", { exact: true }).waitFor();
    assert.equal(await header.isVisible(), false, "Narrow full-view workspace owns the top row");
    const narrowCloseBox = await panel.getByRole("button", { name: "收起工作区", exact: true }).boundingBox();
    assert.ok(narrowExpandBox && narrowCloseBox
      && Math.abs(narrowExpandBox.x - narrowCloseBox.x) < 1 && Math.abs(narrowExpandBox.y - narrowCloseBox.y) < 1
      && Math.abs(narrowExpandBox.width - narrowCloseBox.width) < 1 && Math.abs(narrowExpandBox.height - narrowCloseBox.height) < 1,
      `Narrow full-view collapse control takes over the expand entry position: ${JSON.stringify({ narrowExpandBox, narrowCloseBox })}`);
    await panel.getByRole("button", { name: "引用到主会话", exact: true }).click();
    await panel.waitFor({ state: "hidden" });
    await mainQuote.waitFor();
    await page.waitForFunction(() => document.activeElement === document.querySelector(".chatview__main .echo-composer__input"));
    assert.equal(await composer.inputValue(), "主会话独立草稿");
    await page.getByRole("button", { name: "展开工作区", exact: true }).click();
    assert.equal(await sideInput.inputValue(), "侧边独立草稿");
    await page.evaluate(() => { window.workspaceAuditHoldSideTurn = true; });
    await sideInput.press("Enter");
    await page.waitForFunction(() => typeof window.workspaceAuditReleaseSideTurn === "function");
    const stop = panel.getByRole("button", { name: "停止任务", exact: true });
    assert.ok(await stop.isEnabled());
    await stop.click();
    await page.waitForFunction(() => {
      const sent = window.workbenchCalls.find(call => call.command === "agent_send" && call.args.displayText === "侧边独立草稿");
      return sent && window.workbenchCalls.some(call => call.command === "agent_cancel" && call.args.cancelAction === "stop"
        && call.args.sessionId === sent.args.sessionId && call.args.promptId === sent.args.promptId);
    });
    await stop.waitFor({ state: "detached" });
    await sideInput.fill("工作区缓存淘汰之后的侧边草稿");
    const selectedSideChat = () => page.evaluate(async () => {
      const { getOpenSideChatThread, useSessionsStore } = await import("/src/stores/sessions-store.ts");
      const chat = useSessionsStore.getState().sideChats["review-conversation"];
      const thread = getOpenSideChatThread(chat);
      return { threadId: thread?.id, childId: thread?.childId, threadCount: chat?.threads.length };
    });
    const originalSideChat = await selectedSideChat();
    assert.equal(originalSideChat.childId, "review-workspace-side-chat");
    assert.equal(originalSideChat.threadCount, 1);
    await page.evaluate(async () => {
      const { saveWorkspacePresentation, workspacePresentationKey } = await import("/src/lib/workspace-presentation.ts");
      for (let index = 0; index < 55; index++) saveWorkspacePresentation(workspacePresentationKey(`other-workspace-${index}`), "view", "start");
      const stored = JSON.parse(localStorage.getItem("echoagent.workspace-presentation.v1"));
      if (Object.keys(stored).some(key => key.includes("review-conversation"))) throw new Error("原工作区未被淘汰");
    });
    await page.reload();
    await page.setViewportSize({ width: 390, height: 826 });
    await mainQuote.click();
    const restoredPreview = page.getByRole("dialog", { name: "引用内容", exact: true });
    await restoredPreview.getByText("来自侧边聊天", { exact: true }).waitFor();
    assert.equal(await restoredPreview.locator("blockquote").textContent(), "侧边聊天回复");
    assert.ok(await mainComposer.locator(".reply-quotes").evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    assert.ok(await restoredPreview.evaluate(node => node.getBoundingClientRect().right <= innerWidth));
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 900, height: 826 });
    await page.getByRole("button", { name: "展开工作区", exact: true }).click();
    await tab("侧边聊天").click();
    assert.equal(await tab("侧边聊天").getAttribute("aria-selected"), "true");
    assert.equal(await sideInput.inputValue(), "工作区缓存淘汰之后的侧边草稿");
    assert.deepEqual(await selectedSideChat(), originalSideChat);
    assert.deepEqual(errors, []);
    console.log("Workspace: contextual header, results preview, split input/stop/approval, full and narrow approval, session tab restoration, merged changes, terminal and side chat passed.");
  } finally {
    await page.close();
  }
  const narrowContext = await browser.newContext({ viewport: { width: 320, height: 700 }, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" });
  const narrow = await narrowContext.newPage();
  narrow.setDefaultTimeout(15000);
  try {
    await narrow.goto(base + "&platform=mac&windowChrome=1&state=running&theme=light", { waitUntil: "domcontentloaded", timeout: 45_000 });
    await narrow.locator(".session-header").waitFor();
    if (await narrow.getByRole("button", { name: "收起侧边栏", exact: true }).isVisible()) await narrow.getByRole("button", { name: "收起侧边栏", exact: true }).click();
    await narrow.getByRole("button", { name: "展开工作区", exact: true }).click();
    const narrowPanel = narrow.getByRole("complementary", { name: "工作区面板" });
    await narrowPanel.getByRole("button", { name: "终端", exact: true }).click();
    await narrowPanel.getByRole("textbox", { name: "终端输入", exact: true }).waitFor();
    const crowded = await narrowPanel.evaluate(node => {
      const header = node.querySelector(".tool-side-panel__header");
      const close = header.querySelector('button[aria-label="收起工作区"]');
      const rect = element => { const box = element.getBoundingClientRect(); return { left: box.left, right: box.right }; };
      return {
        overflow: header.scrollWidth - header.clientWidth,
        header: rect(header),
        close: rect(close),
        stop: Boolean(header.querySelector('button[aria-label="停止主任务"]')),
        terminalMenu: Boolean(header.querySelector(".workspace-terminal__header-actions button")),
      };
    });
    assert.ok(crowded.stop && crowded.terminalMenu, "Narrow terminal header exposes task stop and terminal menu");
    assert.ok(crowded.overflow <= 1, `Crowded terminal header must not overflow: ${JSON.stringify(crowded)}`);
    assert.ok(crowded.close.right <= crowded.header.right + 1 && crowded.close.left >= crowded.header.left,
      `Crowded terminal header must keep the collapse control reachable: ${JSON.stringify(crowded)}`);
    await narrowPanel.getByRole("button", { name: "关闭标签 desktop-client", exact: true }).click();
    const closeTerminalTab = narrow.getByRole("alertdialog", { name: "关闭终端标签？" });
    await closeTerminalTab.getByRole("button", { name: "关闭", exact: true }).click();
    await narrowPanel.waitFor({ state: "hidden" });
    await narrow.getByRole("button", { name: "展开工作区", exact: true }).waitFor();
  } finally {
    await narrowContext.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await createUiReviewServer(0);
  let browser;
  try {
    browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
    await validateWorkspacePresentation(browser, `http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=workbench`);
  } finally {
    await browser?.close();
    await server.close();
  }
}
