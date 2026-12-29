import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium } from "./ui-review-runtime.mjs";

const output = mkdtempSync(join(tmpdir(), "echo-sidebar-session-"));
const server = await createUiReviewServer(0, { freezeMotion: false });
const base = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=sidebar-scroll&variant=short`;
/** Compact markers the sidebar shows for the states that wait on the user. */
const WAITING_MARKERS = { "等待审批": "待审批", "等待回答": "待回答", "方案待批准": "待批准" };
let browser;

async function openTaskFilter(page) {
  await page.getByRole("button", { name: "筛选任务", exact: true }).click();
  const menu = page.getByRole("menu", { name: "任务筛选" });
  await menu.waitFor();
  return menu;
}

async function verifySessionMenuFocus() {
  const url = new URL(base);
  url.search = "surface=home&sidebarCatalog=short&projectSessions=1";
  const hasFocus = locator => locator.evaluate(element => element === document.activeElement);
  const hasFocusOutline = locator => locator.evaluate(element => {
    const style = getComputedStyle(element);
    return style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0;
  });

  for (const [theme, width] of [["light", 1280], ["dark", 960]]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: theme });
    try {
      await page.goto(`${url}&theme=${theme}`, { waitUntil: "domcontentloaded", timeout: 90000 });
      await page.locator('[data-catalog-project="sidebar-project-0"] .sidebar__node-disclosure[aria-expanded="true"]').waitFor({ timeout: 90000 });
      const composer = page.locator(".echo-composer__input");
      for (const sessionId of ["sidebar-task-0", "sidebar-child-0"]) {
        const row = page.locator(`[data-session-id="${sessionId}"]`);
        const opener = row.locator(".sidebar__conv-action");
        const openSession = row.locator(".sidebar__conv-select");
        const menu = page.getByRole("menu", { name: /会话操作$/ });
        const rename = menu.getByRole("menuitem", { name: "重命名", exact: true });
        const standalone = sessionId === "sidebar-task-0";
        const organize = standalone
          ? ["移入项目…", "打开工作文件夹", "备份此对话…", "批量操作"]
          : ["移出项目", "打开工作文件夹", "备份此对话…"];

        const actionOpacity = () => opener.evaluate(button => getComputedStyle(button).opacity);
        await page.mouse.move(0, 0);
        assert.equal(await actionOpacity(), "0", `${sessionId}: the action must be hidden at rest`);
        await row.hover();
        assert.equal(await actionOpacity(), "1", `${sessionId}: hovering the row must reveal its action`);
        await opener.click();
        await menu.waitFor();
        await page.mouse.move(0, 0);
        assert.equal(await actionOpacity(), "1", `${sessionId}: the action must stay visible while the menu is open`);
        assert.deepEqual(await menu.locator(":scope > [role]").evaluateAll(items => items.map(item =>
          item.getAttribute("role") === "separator" ? "分隔线" : item.textContent.trim())),
        ["重命名", "置顶", "在微信继续", "分隔线", ...organize, "分隔线", "归档", "永久删除"]);
        await menu.screenshot({ path: join(output, `session-menu-${sessionId}-${theme}.png`) });
        assert.ok(await hasFocus(menu), `${sessionId}: pointer opening focuses the menu container`);
        assert.equal(await hasFocusOutline(menu), false);
        assert.equal(await hasFocusOutline(rename), false);
        await composer.click();
        await menu.waitFor({ state: "hidden" });
        assert.equal(await actionOpacity(), "0", `${sessionId}: closing the menu outside the row must hide its action`);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.ok(await hasFocus(composer), `${sessionId}: an outside click keeps focus in the composer`);
        await page.keyboard.type("focus check");
        assert.equal(await composer.inputValue(), "focus check");
        await composer.fill("");

        await openSession.click({ button: "right" });
        await menu.waitFor();
        assert.ok(await hasFocus(menu));
        assert.equal(await hasFocusOutline(rename), false);
        await page.keyboard.press("ArrowDown");
        assert.ok(await hasFocus(rename));
        assert.ok(await hasFocusOutline(rename), `${sessionId}: switching to keyboard reveals the focus outline`);
        await menu.getByRole("menuitem", { name: "在微信继续", exact: true }).press("ArrowDown");
        assert.ok(await hasFocus(menu.getByRole("menuitem", { name: organize[0], exact: true })));
        await menu.getByRole("menuitem", { name: organize.at(-1), exact: true }).press("ArrowDown");
        assert.ok(await hasFocus(menu.getByRole("menuitem", { name: "归档", exact: true })));
        await page.mouse.move(0, 0);
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "hidden" });
        await openSession.and(page.locator(":focus")).waitFor();
        assert.equal(await actionOpacity(), "1", `${sessionId}: keyboard focus on the title must reveal its action`);

        await opener.focus();
        await page.keyboard.press("Tab");
        const nextTabStop = await page.evaluateHandle(() => document.activeElement);
        await opener.focus();
        await page.keyboard.press("Enter");
        await rename.waitFor();
        assert.ok(await hasFocus(rename));
        assert.ok(await hasFocusOutline(rename), `${sessionId}: keyboard opening shows where Enter will act`);
        await page.keyboard.press("Tab");
        await menu.waitFor({ state: "hidden" });
        assert.ok(await page.evaluate(element => element === document.activeElement, nextTabStop));
        await nextTabStop.dispose();

        await opener.focus();
        await page.keyboard.press("Space");
        await rename.waitFor();
        await page.keyboard.press("Shift+Tab");
        await menu.waitFor({ state: "hidden" });
        assert.ok(await hasFocus(openSession), `${sessionId}: Shift+Tab continues before the opener`);

        await page.keyboard.press("Shift+F10");
        await rename.waitFor();
        assert.ok(await hasFocus(rename));
        await page.keyboard.press("Enter");
        const name = menu.getByRole("textbox", { name: "会话名称" });
        assert.ok(await hasFocus(name), `${sessionId}: the rename input receives keyboard focus`);
        await page.keyboard.press("Tab");
        assert.ok(await hasFocus(menu.getByRole("button", { name: "取消", exact: true })));
        await page.keyboard.press("Tab");
        assert.ok(await hasFocus(menu.getByRole("button", { name: "保存", exact: true })));
        await page.keyboard.press("Tab");
        await menu.waitFor({ state: "hidden" });
        assert.ok(await hasFocus(opener), `${sessionId}: leaving the rename form resumes at the next control`);

        await opener.click();
        await menu.getByRole("menuitem", { name: "打开工作文件夹", exact: true }).click();
        await menu.waitFor({ state: "hidden" });
        assert.equal(await page.evaluate(() => window.openedWorkspacePaths.at(-1)),
          standalone ? "/review/EchoAgent" : "/review/alternate-project-workspace");
      }
    } finally {
      await page.close();
    }
  }
  console.log("Session menu focus passed for standalone and project sessions in light and dark themes.");
}

async function verifyBatchTaskActions() {
  for (const [theme, width, fontSize] of [["light", 248, 13], ["dark", 220, 18]]) {
    const page = await browser.newPage({ viewport: { width: 1024, height: 640 }, colorScheme: theme });
    page.setDefaultNavigationTimeout(90000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.addInitScript(() => localStorage.setItem("echoAgent.groupTasksByWorkspace", "1"));
      await page.goto(`${base}&theme=${theme}`);
      const sidebar = page.locator(".sidebar");
      const filterTrigger = sidebar.getByRole("button", { name: "筛选任务", exact: true });
      await filterTrigger.waitFor();
      await sidebar.evaluate((element, size) => element.style.setProperty("--app-sidebar-width", `${size}px`), width);
      await page.evaluate(size => { document.documentElement.style.fontSize = `${16 * size / 13}px`; }, fontSize);
      await page.evaluate(async () => {
        const { useSessionsStore } = await import("/src/stores/sessions-store.ts");
        useSessionsStore.getState().setIndependent(Array.from({ length: 24 }, (_, index) => ({
          sessionId: `bulk-${index}`,
          title: `批量验收任务 ${String(index).padStart(2, "0")}`,
          cwd: index % 2 === 0 ? "/review/alpha" : "/review/beta",
          status: index === 0 ? "working" : "completed",
          updatedAt: new Date(Date.now() - index * 1000).toISOString(),
        })));
        useSessionsStore.setState({ currentSessionId: "bulk-0" });
        const ipc = window.__TAURI_INTERNALS__;
        const invoke = ipc.invoke.bind(ipc);
        window.batchTaskCalls = [];
        ipc.invoke = async (command, args) => {
          if (command === "agent_set_session_archived" || command === "agent_delete_session") {
            window.batchTaskCalls.push({ command, sessionId: args.sessionId });
          }
          if (command === "agent_delete_session") return { memorySummariesDeleted: 0 };
          return invoke(command, args);
        };
      });
      const taskRows = sidebar.locator('#sidebar-task-list .sidebar__catalog-rows > [data-session-id^="bulk-"]');
      await taskRows.first().waitFor({ state: "attached" });
      assert.equal(await taskRows.count(), 24, "a saved workspace grouping preference must leave the task list flat");
      assert.equal(await sidebar.getByRole("button", { name: "批量管理", exact: true }).count(), 0, "batch entry belongs in the task row menu");
      const filter = await openTaskFilter(page);
      assert.equal(await filter.getByText("按工作目录分组", { exact: true }).count(), 0, "task filters must omit workspace grouping");
      await filter.getByRole("menuitemradio", { name: "已完成" }).click();
      await page.keyboard.press("Escape");
      const bar = sidebar.getByRole("group", { name: "批量任务操作" });
      const rowActions = id => sidebar.locator(`[data-session-id="bulk-${id}"] .sidebar__conv-action`);
      const enterBatch = async id => {
        await rowActions(id).focus();
        await page.keyboard.press("Enter");
        await page.getByRole("menuitem", { name: "批量操作", exact: true }).press("Enter");
        await bar.waitFor();
      };
      await enterBatch(1);
      await bar.getByText("已选 1 项", { exact: true }).waitFor();
      const selectAll = bar.getByRole("checkbox");
      assert.ok(await selectAll.evaluate(input => input.indeterminate), "one preselected task must produce a mixed select-all state");
      const firstTask = sidebar.getByRole("checkbox", { name: "选择任务 批量验收任务 01" });
      assert.equal(await firstTask.isChecked(), true);
      await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "选择任务 批量验收任务 01");
      await selectAll.click();
      await bar.getByText("已选 23 项", { exact: true }).waitFor();
      const placement = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const sidebar = rect(".sidebar");
        const list = rect(".sidebar__content");
        const bar = rect(".sidebar__batch-bar");
        const footer = rect(".sidebar__footer");
        const controls = [...document.querySelectorAll(".sidebar__batch-bar button")];
        const labels = controls.filter(button => button.classList.contains("sidebar__batch-action")).map(button => {
          const content = button.querySelector(".echo-button__content");
          const text = Array.from(content.childNodes).find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
          if (!text) return { label: "", lines: 0, fits: false };
          const range = document.createRange();
          range.selectNodeContents(text);
          const lines = [...range.getClientRects()];
          const bounds = button.getBoundingClientRect();
          const fits = lines.length > 0 && lines.every(line =>
            line.left >= bounds.left - 1 && line.right <= bounds.right + 1 &&
            line.top >= bounds.top - 1 && line.bottom <= bounds.bottom + 1);
          return { label: text.textContent.trim(), lines: lines.length, fits };
        });
        return {
          placement: list.bottom <= bar.top + 1 && bar.bottom <= footer.top + 1 && footer.bottom <= sidebar.bottom + 1,
          controls: controls.every(button => {
            const item = button.getBoundingClientRect();
            return item.left >= bar.left - 1 && item.right <= bar.right + 1 && button.clientWidth >= button.scrollWidth;
          }),
          labels,
        };
      });
      const layout = `${theme}, ${width}px at ${fontSize}px font size`;
      assert.ok(placement.placement && placement.controls, `${layout}: batch controls must stay inside the panel`);
      assert.deepEqual(placement.labels.map(item => item.label), ["备份", "归档", "删除", "移入项目"]);
      for (const { label, lines, fits } of placement.labels) {
        const maxLines = width === 220 && label === "移入项目" ? 2 : 1;
        assert.ok(fits && lines <= maxLines, `${layout}: ${label} must fit in ${maxLines} line(s)`);
      }
      const beforeScroll = await bar.boundingBox();
      const taskList = sidebar.getByRole("region", { name: "任务列表" });
      await taskList.evaluate(list => { list.scrollTop = list.scrollHeight; });
      assert.ok(await taskList.evaluate(list => list.scrollTop > 0), "the task list must remain scrollable during selection");
      assert.deepEqual(await bar.boundingBox(), beforeScroll, "scrolling the list must keep batch controls in place");
      await sidebar.screenshot({ path: join(output, `batch-tasks-${theme}-${width}px.png`) });

      const remove = bar.getByRole("button", { name: "永久删除", exact: true });
      await remove.click();
      const confirmAll = page.getByRole("alertdialog", { name: "永久删除 23 项任务？" });
      await confirmAll.getByRole("button", { name: "取消", exact: true }).click();
      assert.deepEqual(await page.evaluate(() => window.batchTaskCalls), [], "cancelled deletion must leave every task intact");
      await bar.getByRole("button", { name: "退出批量操作", exact: true }).click();
      await bar.waitFor({ state: "hidden" });
      await rowActions(1).evaluate(element => element.scrollIntoView({ block: "nearest" }));

      await enterBatch(1);
      await bar.getByText("已选 1 项", { exact: true }).waitFor();
      await bar.getByRole("button", { name: "归档", exact: true }).click();
      await page.getByRole("dialog", { name: "归档 1 项任务？" }).getByRole("button", { name: "归档", exact: true }).click();
      await bar.waitFor({ state: "hidden" });
      await sidebar.locator('[data-session-id="bulk-1"]').waitFor({ state: "detached" });

      await enterBatch(2);
      await bar.getByRole("button", { name: "永久删除", exact: true }).click();
      await page.getByRole("alertdialog", { name: "永久删除 1 项任务？" }).getByRole("button", { name: "删除", exact: true }).click();
      await bar.waitFor({ state: "hidden" });
      await sidebar.locator('[data-session-id="bulk-2"]').waitFor({ state: "detached" });
      assert.deepEqual(await page.evaluate(() => window.batchTaskCalls), [
        { command: "agent_set_session_archived", sessionId: "bulk-1" },
        { command: "agent_delete_session", sessionId: "bulk-2" },
      ]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }
  console.log(`Sidebar batch actions passed in narrow light/dark layouts: row entry, selection, fixed controls, cancelled deletion, archive and delete. Screenshots: ${output}`);
}

async function verifyRowHitTargets() {
  const desktop = await browser.newPage({ viewport: { width: 1024, height: 800 } });
  try {
    await desktop.goto(`${base}&sessionTimes=1`);
    const waiting = desktop.locator('[data-session-id="sidebar-task-1"]');
    const completed = desktop.locator('[data-session-id="sidebar-task-0"]');
    const badge = waiting.getByRole("img", { name: "等待审批" });
    await badge.waitFor();
    const badgeBox = await badge.boundingBox();
    const badgePoint = { x: badgeBox.x + badgeBox.width - 3, y: badgeBox.y + badgeBox.height / 2 };
    await desktop.mouse.move(900, 0);
    await desktop.mouse.click(badgePoint.x, badgePoint.y);
    await waiting.locator('.sidebar__conv-select[aria-current="page"]').waitFor();
    assert.equal(await desktop.getByRole("menu").count(), 0, "a fast click on the badge must open the session");

    const action = completed.locator(".sidebar__conv-action");
    const opacity = button => button.evaluate(element => getComputedStyle(element).opacity);
    await desktop.mouse.move(900, 0);
    assert.equal(await opacity(action), "0", "the task action must be hidden at rest");
    await completed.hover();
    assert.equal(await opacity(action), "1", "hovering the row must reveal its action");
    assert.equal(await opacity(waiting.locator(".sidebar__conv-action")), "0", "a task selected with the pointer must hide its action when the pointer leaves");
    await desktop.mouse.move(900, 0);
    assert.equal(await opacity(action), "0", "leaving the row must hide its action");

    const taskButton = completed.locator(".sidebar__conv-select");
    await taskButton.focus();
    await desktop.keyboard.press("Tab");
    assert.ok(await action.evaluate(element => element === document.activeElement));
    assert.equal(await opacity(action), "1", "the action must be visible when keyboard-focused");
    await desktop.keyboard.press("Shift+Tab");
    assert.ok(await taskButton.evaluate(element => element === document.activeElement));
    assert.equal(await opacity(action), "1", "keyboard focus on the task title must also reveal its action");

    await completed.hover();
    await action.click();
    const batchItem = desktop.getByRole("menuitem", { name: "批量操作", exact: true });
    await batchItem.hover();
    assert.equal(await completed.evaluate(element => element.matches(":hover")), false);
    assert.equal(await opacity(action), "1", "the action must stay visible while the pointer is in the menu");
    await batchItem.click();
    const bar = desktop.getByRole("group", { name: "批量任务操作" });
    await bar.waitFor();
    const checkbox = completed.getByRole("checkbox");
    assert.ok(await checkbox.isChecked());
    const titleBox = await completed.locator(".sidebar__conv-title").boundingBox();
    await desktop.mouse.click(titleBox.x + titleBox.width / 2, titleBox.y + titleBox.height / 2);
    await bar.getByText("已选 0 项", { exact: true }).waitFor();
    assert.equal(await checkbox.isChecked(), false, "the full title area must belong to the checkbox's click area");
    await waiting.hover();
    assert.equal(await badge.evaluate(element => getComputedStyle(element).opacity), "1", "hover must preserve the reason a waiting task is unavailable");
    assert.ok(await waiting.getByRole("checkbox").isDisabled());
    assert.equal(await waiting.locator(".sidebar__conv-action").count(), 0);
  } finally {
    await desktop.close();
  }

  const touch = await browser.newPage({ viewport: { width: 1024, height: 800 }, hasTouch: true, isMobile: true });
  try {
    await touch.goto(`${base}&sessionTimes=1&theme=dark`);
    const taskAction = touch.locator('[data-session-id="sidebar-task-0"] .sidebar__conv-action');
    assert.equal(await taskAction.evaluate(button => getComputedStyle(button).opacity), "1", "touch users must see the task action without hovering");
    await touch.locator(".sidebar").evaluate(sidebar => sidebar.style.setProperty("--app-sidebar-width", "240px"));
    await touch.evaluate(() => { document.documentElement.style.fontSize = `${16 * 18 / 13}px`; });
    const disclosure = touch.getByRole("button", { name: /产品设计的任务列表/ });
    assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
    await disclosure.tap();
    assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
    await disclosure.tap();
    const row = touch.locator('[data-session-id="sidebar-project-session"]');
    assert.equal(await row.locator(".sidebar__conv-action").evaluate(button => getComputedStyle(button).opacity), "1",
      "touch users must see the project session action without hovering");
    await row.getByRole("img", { name: "等待回答" }).tap();
    const active = row.locator('.sidebar__conv-select[aria-current="page"]');
    await active.waitFor();
    await touch.evaluate(async () => {
      const { useSessionsStore } = await import("/src/stores/sessions-store.ts");
      useSessionsStore.getState().upsert({
        sessionId: "sidebar-project-session", status: "failed",
        updatedAt: new Date(Date.now() - (22 * 60 + 30) * 60_000).toISOString(),
      });
    });
    await active.and(touch.locator('[data-tip-meta="22小时前"]')).waitFor();
    await touch.evaluate(() => document.fonts.ready);
    assert.equal(await row.locator("time").count(), 0, "timestamps must remain out of the touch list");
    assert.ok(await row.locator(".sidebar__conv-heading").evaluate(element => {
      const action = element.closest(".sidebar__conv").querySelector(".sidebar__conv-action").getBoundingClientRect();
      return element.getBoundingClientRect().right < action.left;
    }), "touch titles and markers must remain clear of the menu");
    await row.locator(".sidebar__conv-action").tap();
    await touch.getByRole("menu").waitFor();
    assert.ok(await active.isVisible(), "opening the touch menu must leave the selected task in place");
  } finally {
    await touch.close();
  }
  console.log("Sidebar row hit targets passed for fast pointer clicks, batch selection, and narrow touch layouts.");
}

async function verifySessionLayout() {
  for (const theme of ["light", "dark"]) for (const width of [220, 240, 248, 264, 360, 400]) for (const fontSize of [11, 13, 18]) {
    const page = await browser.newPage({ viewport: { width: 1024, height: 1000 } });
    page.setDefaultNavigationTimeout(60000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${base}&sessionTimes=1&theme=${theme}`);
    await page.locator('[data-session-id="sidebar-task-0"] .sidebar__conv-select').waitFor();
    assert.equal(await page.locator(".sidebar__conv time").count(), 0, "timestamps must not take up title space in the list");
    const settleLayout = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const resizeSidebar = async (width) => {
      await page.locator(".sidebar").evaluate((element, width) => element.style.setProperty("--app-sidebar-width", `${width}px`), width);
      await page.waitForFunction(width => Math.abs(document.querySelector(".sidebar").getBoundingClientRect().width - width) < 0.1, width);
      // Check the painted layout after any width transition has completed.
      await settleLayout();
    };
    await resizeSidebar(width);
    await page.evaluate(size => { document.documentElement.style.fontSize = `${16 * size / 13}px`; }, fontSize);
    await settleLayout();
    await page.locator('.sidebar__node-open', { hasText: "产品设计" }).waitFor();
    await page.mouse.move(900, 0);
    const hierarchy = await page.evaluate(() => {
      const textStyle = selector => {
        const { fontSize, fontWeight, color } = getComputedStyle(document.querySelector(selector));
        return { size: parseFloat(fontSize), weight: Number(fontWeight), color };
      };
      return {
        navigation: textStyle(".sidebar__nav-item"),
        projectHeading: textStyle(".sidebar__list-section--projects .sidebar__section-label"),
        taskHeading: textStyle(".sidebar__list-section--tasks .sidebar__section-label"),
        project: textStyle(".sidebar__node-name"),
        projectTask: textStyle(".sidebar__children .sidebar__conv-title"),
        independentTask: textStyle(".sidebar__list-section--tasks .sidebar__conv--active .sidebar__conv-title"),
      };
    });
    assert.deepEqual(hierarchy.projectHeading, hierarchy.taskHeading, "project and task headings share their typography");
    assert.ok(hierarchy.navigation.size > hierarchy.projectHeading.size, "navigation text is larger than collection headings");
    assert.equal(hierarchy.projectHeading.size, hierarchy.project.size, "project headings and names use the same size");
    assert.equal(hierarchy.project.size, hierarchy.projectTask.size, "project and task text uses the same size");
    assert.equal(hierarchy.projectTask.size, hierarchy.independentTask.size, "project and independent tasks use the same size");
    for (const item of [hierarchy.projectHeading, hierarchy.taskHeading, hierarchy.project, hierarchy.projectTask]) {
      assert.equal(item.weight, 500, "section headings and unselected names use medium weight");
    }
    assert.notEqual(hierarchy.projectHeading.color, hierarchy.project.color);
    assert.equal(hierarchy.project.color, hierarchy.projectTask.color, "project and task names share their text color");
    assert.equal(hierarchy.projectTask.color, hierarchy.independentTask.color, "project and independent tasks share their text color");
    const geometry = () => page.locator(".sidebar__conv").evaluateAll(rows => rows.map(row => {
      const box = element => {
        if (!element) return null;
        const r = element.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const time = row.querySelector("time"), title = row.querySelector(".sidebar__conv-title"), heading = row.querySelector(".sidebar__conv-heading"), action = row.querySelector(".sidebar__conv-action"), status = row.querySelector(".sidebar__conv-status"), badge = row.querySelector(".sidebar__approval-status"), select = row.querySelector(".sidebar__conv-select"), pin = row.querySelector(".sidebar__conv-pin");
      const metadata = time ?? badge;
      return {
        id: row.dataset.sessionId, row: box(row), time: box(time), title: box(title), heading: box(heading), action: box(action), status: box(status), badge: box(badge), select: box(select), pin: box(pin),
        timeVisible: time && getComputedStyle(time).visibility, timeWeight: time && getComputedStyle(time).fontWeight,
        titleWeight: getComputedStyle(title).fontWeight, titleSize: Number.parseFloat(getComputedStyle(title).fontSize),
        statusVisible: status && getComputedStyle(status).visibility, statusText: status?.textContent,
        statusColor: status && getComputedStyle(status).color, statusName: status?.getAttribute("aria-label"),
        badgeText: badge?.textContent, badgeName: badge?.getAttribute("aria-label"),
        metadataFits: metadata ? metadata.scrollWidth <= metadata.clientWidth + 1 : true,
        truncated: title.scrollWidth > title.clientWidth,
      };
    }));
    const before = await geometry();
    assert.equal(before.length, 7);
    const center = box => (box.top + box.bottom) / 2;
    for (const item of before) {
      assert.ok(item.title.width >= 4 * item.titleSize, `${item.id}: title must retain room for at least three Chinese characters and an ellipsis (${item.title.width}px at ${item.titleSize}px)`);
      assert.ok(Math.abs(item.titleSize - fontSize) < 0.02, "titles use the 13px size and respect the font preference");
      assert.equal(item.titleWeight, item.id === "sidebar-task-0" ? "600" : "500");
      assert.ok(item.row.height >= 32 && item.row.height <= 64, "rows must retain the confirmed 32px minimum and adapt to enlarged text");
      assert.ok(item.heading.right <= item.action.left - 1, "the menu must not cover the title and its markers");
      const parts = [["title", item.title], ["pin", item.pin], ["status", item.status], ["badge", item.badge], ["time", item.time], ["action", item.action]].filter(([, part]) => part);
      for (const [name, part] of parts) {
        assert.ok(part.left >= item.row.left && part.right <= item.row.right && part.top >= item.row.top && part.bottom <= item.row.bottom,
          `content must stay inside the row (${item.id}/${name})`);
      }
      const headingParts = [item.title, item.pin, item.status].filter(Boolean);
      for (let index = 0; index < headingParts.length; index++) {
        assert.ok(Math.abs(center(headingParts[index]) - center(item.heading)) < 0.75, `${item.id}: title, marker and pin must stay on the same line`);
        if (index) assert.ok(headingParts[index].left >= headingParts[index - 1].right + 1, "title, marker and pin must not overlap");
      }
      assert.ok(Math.abs(center(item.action) - center(item.row)) < 0.75, "menu buttons must stay centered in the row");
      assert.ok(Math.abs(item.action.right - (item.row.right - 12)) < 0.5, "the action must sit on the content edge");
      assert.ok(item.select.right <= item.action.left, "the session and menu buttons must have separate hit targets");
      const meta = item.time ?? item.badge;
      if (meta) {
        assert.ok(Math.abs(meta.right - (item.select.right - 6)) < 0.5, "metadata must align with the edge of the session button");
        assert.ok(item.metadataFits, `all metadata must fit (${item.id} at ${width}px/${fontSize}px)`);
        if (meta.top < item.heading.bottom) {
          assert.ok(Math.abs(center(meta) - center(item.heading)) < 0.75 && meta.left >= item.heading.right + 1, "inline metadata must sit beside the title and markers");
        }
      }
      assert.equal(item.time, null, "relative time belongs in the hover card");
      if (item.badge) {
        assert.ok(WAITING_MARKERS[item.badgeName], "waiting badges must keep their full wording");
        assert.equal(item.badgeText, WAITING_MARKERS[item.badgeName], "waiting states must show their compact marker");
        assert.ok(item.badge.width > 20, "waiting markers must stay readable");
        assert.ok(item.time === null, "a waiting task must give its trailing slot to the badge");
      }
      if (item.status) {
        assert.equal(item.status.width, 6, "other statuses must consume only the dot width");
        assert.equal(item.statusText, "", "other statuses remain quiet");
        assert.ok(item.statusName, "status must have an accessible name");
        assert.equal(item.statusVisible, "visible");
      }
    }
    assert.ok(before.some(item => item.truncated), "fixture must exercise truncated titles");
    assert.equal(new Set(before.filter(item => item.status).map(item => item.statusColor)).size, 3, "running, failed and paused dots must remain distinguishable in both themes");
    assert.equal(before.find(item => item.id === "sidebar-task-0").status, null, "completed history must stay quiet");
    assert.equal(before.find(item => item.id === "sidebar-task-4").time, null, "missing dates must not create a placeholder");
    assert.equal(before.find(item => item.id === "sidebar-task-1").time, null, "a waiting task must give its trailing slot to the badge");
    const active = page.locator('[data-session-id="sidebar-task-0"]');
    const working = page.locator('[data-session-id="sidebar-task-2"]');
    const project = before.find(item => item.id === "sidebar-project-session");
    assert.ok(project.time === null, "a waiting project row keeps the trailing slot for the badge");
    assert.ok(project.badge.width > 20, "waiting project rows keep their compact marker");
    const suffix = `${width}-${theme}-${fontSize}`;
    await page.locator(".sidebar").screenshot({ path: join(output, `sidebar-${suffix}.png`) });

    await working.locator(".sidebar__conv-status").hover();
    const statusHint = await page.getByRole("tooltip").filter({ hasText: "运行中" }).textContent();
    assert.ok(statusHint.includes("北京今天天气怎么样"), "the row hint must name the task");
    await page.mouse.move(900, 0);
    await working.locator(".sidebar__conv-select").focus();
    const rowCard = page.getByRole("tooltip").filter({ hasText: "北京今天天气怎么样" });
    await rowCard.waitFor();
    assert.equal(await rowCard.getAttribute("data-placement"), "right");
    assert.equal(await rowCard.locator(".global-tooltip__meta").textContent(), await working.locator(".sidebar__conv-select").getAttribute("data-tip-meta"));
    assert.ok(!(await rowCard.textContent()).includes("最后更新："), "the card uses relative time without an absolute timestamp");
    const cardBounds = await rowCard.boundingBox();
    const sidebarBounds = await page.locator(".sidebar").boundingBox();
    assert.ok(cardBounds.x >= sidebarBounds.x + sidebarBounds.width + 7, "the card must sit outside the sidebar");
    await page.keyboard.press("Escape");
    await page.evaluate(() => document.activeElement?.blur());

    const longTask = page.locator('[data-session-id="sidebar-task-1"] .sidebar__conv-select');
    await longTask.hover();
    const longCard = page.getByRole("tooltip").filter({ hasText: "核对很长的会话标题" });
    await longCard.waitFor();
    assert.equal(await longCard.locator(".global-tooltip__text").textContent(), await longTask.getAttribute("data-tip"));
    assert.ok(await longCard.evaluate(element => element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1), "full titles must wrap without clipping");
    if (width === 248 && fontSize === 13) await page.screenshot({ path: join(output, `sidebar-card-${suffix}.png`) });
    await page.mouse.move(900, 0);

    await active.hover();
    const selectedBackground = await active.evaluate(element => getComputedStyle(element).backgroundColor);
    assert.deepEqual(await geometry(), before, "hover must keep titles, badges and menus in place");
    await page.mouse.move(900, 0);
    assert.equal(await active.evaluate(element => getComputedStyle(element).backgroundColor), selectedBackground, "selected background must stay consistent on hover");
    await working.locator(".sidebar__conv-select").focus();
    await page.keyboard.press("Tab");
    assert.equal(await working.locator(".sidebar__conv-action").evaluate(element => element === document.activeElement), true, "Tab must reach the adjacent menu button");
    await page.keyboard.press("Enter");
    await page.getByRole("menu").waitFor();
    assert.deepEqual(await geometry(), before, "opening the keyboard menu must preserve the row layout");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector('[data-session-id="sidebar-task-2"] .sidebar__conv-action') === document.activeElement);

    const pulse = working.locator(".sidebar__conv-status-dot");
    assert.notEqual(await pulse.evaluate(element => getComputedStyle(element).animationName), "none");
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await pulse.evaluate(element => getComputedStyle(element).animationName), "none", "reduced motion must disable the running pulse");
    await working.locator(".sidebar__conv-select").focus();
    assert.deepEqual(await geometry(), before, "reduced-motion focus must leave titles and markers in place");
    const delays = await working.locator("time, .sidebar__conv-status, .sidebar__conv-action").evaluateAll(elements =>
      elements.flatMap(element => getComputedStyle(element).transitionDelay.split(",").map(Number.parseFloat)));
    assert.ok(delays.every(delay => delay === 0), "reduced-motion focus must leave no pending transitions");
    await page.keyboard.press("Escape");
    await page.evaluate(() => document.activeElement?.blur());
    await page.evaluate(async () => {
      const { useSessionsStore } = await import("/src/stores/sessions-store.ts");
      useSessionsStore.getState().upsert({ sessionId: "sidebar-task-2", status: "failed" });
    });
    await working.getByRole("img", { name: "失败", exact: true }).waitFor({ state: "attached" });
    assert.equal(await working.locator(".sidebar__conv-select").getAttribute("title"), "北京今天天气怎么样 · 失败");
    assert.equal((await geometry()).find(item => item.id === "sidebar-task-2").row.height, before.find(item => item.id === "sidebar-task-2").row.height, "live status updates must not grow the row");
    // Reflow an existing sidebar in both directions; no remount or reload is
    // available during a user's drag or font preference change.
    await resizeSidebar(400);
    await resizeSidebar(240);
    const resized = (await geometry()).find(item => item.id === "sidebar-project-session");
    assert.ok(resized.title.width >= 4 * resized.titleSize, "resizing must immediately preserve project title readability");
    const resizedTask = (await geometry()).find(item => item.id === "sidebar-task-2");
    assert.ok(resizedTask.heading.right < resizedTask.action.left && resizedTask.metadataFits,
      "resizing must keep the title and markers clear of the menu");
    await resizeSidebar(width);
    assert.deepEqual((await geometry()).find(item => item.id === "sidebar-project-session"), project, "resizing back must restore the original layout");
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`Sidebar session UI passed: title-first rows, right-side hover cards with relative time, live updates, long titles, pinned project sessions, resizing, keyboard menus and reduced motion at 220/240/248/264/360/400px, 11/13/18px fonts in light/dark themes. Screenshots: ${output}`);
}

async function verifyNarrowCards() {
  for (const width of [320, 390]) for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width, height: 700 } });
    page.setDefaultNavigationTimeout(60000);
    await page.goto(`${base}&sessionTimes=1&theme=${theme}`);
    const task = page.locator('[data-session-id="sidebar-task-1"] .sidebar__conv-select');
    await task.focus();
    const card = page.getByRole("tooltip").filter({ hasText: "核对很长的会话标题" });
    await card.waitFor();
    await card.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {}))));
    const bounds = await card.boundingBox();
    assert.ok(bounds.x >= 7 && bounds.x + bounds.width <= width - 7 && bounds.y >= 7 && bounds.y + bounds.height <= 693, "narrow cards must stay inside the viewport");
    assert.notEqual(await card.getAttribute("data-placement"), "right", "cards must fall back when the sidebar has no room on its right");
    assert.ok(await card.evaluate(element => element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1), "narrow cards must show the full title");
    await page.screenshot({ path: join(output, `sidebar-card-${width}-${theme}.png`) });
    await page.keyboard.press("Escape");
    await card.waitFor({ state: "detached" });
    await task.press("Enter");
    await task.and(page.locator('[aria-current="page"]')).waitFor();
    const titleWeight = row => row.locator(".sidebar__conv-title").evaluate(title => getComputedStyle(title).fontWeight);
    assert.equal(await titleWeight(task), "600");
    assert.equal(await titleWeight(page.locator('[data-session-id="sidebar-task-0"]')), "500");
    await page.close();
  }
  console.log("Sidebar hover cards passed narrow light/dark layouts and keyboard dismissal/selection.");
}

try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  if (process.argv.includes("--cards-only")) {
    await verifyNarrowCards();
  } else {
    await verifyBatchTaskActions();
    if (!process.argv.includes("--batch-only")) {
      await verifySessionMenuFocus();
      await verifyRowHitTargets();
      await verifySessionLayout();
      await verifyNarrowCards();
    }
  }
} finally {
  // Close HTTP connections while Chromium exits; pending development requests
  // must not leave either side waiting for the other during teardown.
  await Promise.all([server.close(), browser?.close()]);
}
