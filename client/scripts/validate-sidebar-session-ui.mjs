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
      await page.locator('[data-catalog-project="sidebar-project-0"] .sidebar__node-action--disclosure').click({ timeout: 90000 });
      const composer = page.locator(".echo-composer__input");
      for (const sessionId of ["sidebar-task-0", "sidebar-child-0"]) {
        const row = page.locator(`[data-session-id="${sessionId}"]`);
        const opener = row.locator(".sidebar__conv-action");
        const openSession = row.locator(".sidebar__conv-select");
        const menu = page.getByRole("menu", { name: /会话操作$/ });
        const rename = menu.getByRole("menuitem", { name: "重命名", exact: true });

        await row.hover();
        await opener.click();
        await menu.waitFor();
        assert.ok(await hasFocus(menu), `${sessionId}: pointer opening focuses the menu container`);
        assert.equal(await hasFocusOutline(menu), false);
        assert.equal(await hasFocusOutline(rename), false);
        await composer.click();
        await menu.waitFor({ state: "hidden" });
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
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "hidden" });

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
          if (!text) return 0;
          const range = document.createRange();
          range.selectNodeContents(text);
          return range.getClientRects().length;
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
      assert.deepEqual(placement, { placement: true, controls: true, labels: [1, 1, 1] }, `${theme}: narrow sidebar must keep all batch controls inside the panel with single-line labels`);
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
      await page.getByRole("alertdialog", { name: "永久删除 1 项任务？" }).getByRole("button", { name: "永久删除", exact: true }).click();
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

async function verifySessionLayout() {
  for (const theme of ["light", "dark"]) for (const width of [220, 240, 248, 264, 360, 400]) for (const fontSize of [11, 13, 18]) {
    const page = await browser.newPage({ viewport: { width: 1024, height: 1000 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${base}&sessionTimes=1&theme=${theme}`);
    await page.locator(".sidebar__conv-time").first().waitFor();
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
    await page.getByRole("button", { name: "展开产品设计对话" }).click();
    await page.mouse.move(900, 0);
    const geometry = () => page.locator(".sidebar__conv").evaluateAll(rows => rows.map(row => {
      const box = element => {
        if (!element) return null;
        const r = element.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const time = row.querySelector("time"), title = row.querySelector(".sidebar__conv-title"), heading = row.querySelector(".sidebar__conv-heading"), action = row.querySelector(".sidebar__conv-action"), status = row.querySelector(".sidebar__conv-status"), badge = row.querySelector(".sidebar__approval-status"), trailing = row.querySelector(".sidebar__conv-trailing"), pin = row.querySelector(".sidebar__conv-pin");
      return {
        id: row.dataset.sessionId, row: box(row), time: box(time), title: box(title), heading: box(heading), action: box(action), status: box(status), badge: box(badge), trailing: box(trailing), pin: box(pin),
        timeVisible: time && getComputedStyle(time).visibility, timeWeight: time && getComputedStyle(time).fontWeight,
        titleWeight: getComputedStyle(title).fontWeight, titleSize: Number.parseFloat(getComputedStyle(title).fontSize),
        statusVisible: status && getComputedStyle(status).visibility, statusText: status?.textContent,
        statusColor: status && getComputedStyle(status).color, statusName: status?.getAttribute("aria-label"),
        badgeText: badge?.textContent, badgeName: badge?.getAttribute("aria-label"),
        truncated: title.scrollWidth > title.clientWidth,
      };
    }));
    const before = await geometry();
    assert.equal(before.length, 7);
    const center = box => (box.top + box.bottom) / 2;
    for (const item of before) {
      assert.ok(item.title.width >= 4 * item.titleSize, `${item.id}: title must retain room for at least three Chinese characters and an ellipsis (${item.title.width}px at ${item.titleSize}px)`);
      assert.ok(Math.abs(item.titleSize - fontSize) < 0.01, "titles must use the 13px base and respect the font preference");
      assert.equal(item.titleWeight, item.id === "sidebar-task-0" ? "500" : "400");
      assert.ok(item.row.height >= 32 && item.row.height <= 64, "rows must retain the confirmed 32px minimum and adapt to enlarged text");
      assert.ok(item.heading.right <= item.action.left - 1, "the menu must not cover the title and its markers");
      const parts = [["title", item.title], ["pin", item.pin], ["status", item.status], ["badge", item.badge], ["time", item.time], ["action", item.action]].filter(([, part]) => part);
      for (const [name, part] of parts) {
        assert.ok(part.left >= item.row.left && part.right <= item.row.right && part.top >= item.row.top && part.bottom <= item.row.bottom,
          `content must stay inside the row (${item.id}/${name})`);
      }
      const headingParts = [item.title, item.status, item.pin].filter(Boolean);
      for (let index = 0; index < headingParts.length; index++) {
        assert.ok(Math.abs(center(headingParts[index]) - center(item.heading)) < 0.75, `${item.id}: title, marker and pin must stay on the same line`);
        if (index) assert.ok(headingParts[index].left >= headingParts[index - 1].right + 1, "title, marker and pin must not overlap");
      }
      assert.ok(Math.abs(center(item.action) - center(item.row)) < 0.75, "menu buttons must stay centered in the row");
      // The trailing slot owns the right edge of the row in every state.
      assert.ok(Math.abs(item.trailing.right - (item.row.right - 12)) < 0.5, "the trailing slot must sit on the content edge");
      assert.ok(Math.abs(item.action.right - item.trailing.right) < 0.5, "the action must own the trailing slot");
      const meta = item.time ?? item.badge;
      if (meta) {
        assert.ok(Math.abs(meta.right - item.trailing.right) < 0.5, "the trailing content must align with the content edge");
      }
      if (item.time) {
        assert.equal(item.timeVisible, "visible");
        assert.equal(item.timeWeight, "400");
        assert.ok(item.time.top < item.heading.bottom, `${item.id} at ${width}px/${fontSize}px: timestamps must stay on the title line`);
        assert.ok(Math.abs(center(item.time) - center(item.heading)) < 0.75 && item.time.left >= item.heading.right + 1, "single-line timestamps must sit beside the title metadata");
      }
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
    if (width >= 360) assert.ok(before.find(item => item.id === "sidebar-task-2").time.left >= before.find(item => item.id === "sidebar-task-2").heading.right, "roomy rows must stay on one line");
    const suffix = `${width}-${theme}-${fontSize}`;
    await page.locator(".sidebar").screenshot({ path: join(output, `sidebar-${suffix}.png`) });

    await working.locator(".sidebar__conv-status").hover();
    // The status marker steps aside for the title, so its wording arrives
    // through the row hint instead of a second bubble.
    const statusHint = await page.getByRole("tooltip").filter({ hasText: "运行中" }).textContent();
    assert.ok(statusHint.includes("北京今天天气怎么样"), "the row hint must name the task");
    await page.mouse.move(900, 0);
    await working.locator(".sidebar__conv-select").focus();
    const rowHint = await page.getByRole("tooltip").filter({ hasText: "北京今天天气怎么样" }).textContent();
    assert.ok(rowHint.includes("最后更新："), "the row hint must carry the absolute update time");
    await page.keyboard.press("Escape");
    await page.evaluate(() => document.activeElement?.blur());

    await active.hover();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-session-id="sidebar-task-0"] .sidebar__conv-action')).opacity === "1");
    const selectedBackground = await active.evaluate(element => getComputedStyle(element).backgroundColor);
    // Hovering hands the timestamp slot and the marker column to the title,
    // while the row height and the action keep their place.
    const hovered = (await geometry()).find(item => item.id === "sidebar-task-0");
    const resting = before.find(item => item.id === "sidebar-task-0");
    assert.ok(hovered.title.width > resting.title.width, "hover must give the timestamp slot to the title");
    assert.equal(hovered.title.left, resting.title.left, "hover must keep the title anchored");
    assert.equal(hovered.action.right, resting.action.right, "hover must keep the action in place");
    assert.equal(hovered.row.height, resting.row.height, "hover must not change the row height");
    await page.mouse.move(900, 0);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-session-id="sidebar-task-0"] .sidebar__conv-action')).opacity === "0");
    await page.waitForTimeout(250);
    assert.equal(await active.evaluate(element => getComputedStyle(element).backgroundColor), selectedBackground, "selected background must stay consistent on hover");
    assert.deepEqual(await geometry(), before, "leaving the row must restore the resting layout");
    await working.locator(".sidebar__conv-select").focus();
    await page.keyboard.press("Tab");
    assert.equal(await working.locator(".sidebar__conv-action").evaluate(element => element === document.activeElement), true, "Tab must reach the adjacent menu button");
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-session-id="sidebar-task-2"] .sidebar__conv-action')).opacity === "1");
    await page.keyboard.press("Enter");
    await page.getByRole("menu").waitFor();
    assert.equal(await working.locator("time").evaluate(element => element.getBoundingClientRect().width), 0,
      "the focused row must hand its timestamp slot to the title");
    assert.equal(await working.locator(".sidebar__conv-status").evaluate(element => element.getBoundingClientRect().width), 0,
      "the focused row must let the status marker step aside");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector('[data-session-id="sidebar-task-2"] .sidebar__conv-action') === document.activeElement);

    const pulse = working.locator(".sidebar__conv-status-dot");
    assert.notEqual(await pulse.evaluate(element => getComputedStyle(element).animationName), "none");
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await pulse.evaluate(element => getComputedStyle(element).animationName), "none", "reduced motion must disable the running pulse");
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
    assert.ok(resizedTask.time && Math.abs(resizedTask.time.right - resizedTask.action.right) < 0.5,
      "resizing must keep the action in the timestamp slot");
    await resizeSidebar(width);
    assert.deepEqual((await geometry()).find(item => item.id === "sidebar-project-session"), project, "resizing back must restore the original layout");
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`Sidebar session UI passed: single-line adaptive rows, waiting badges in the trailing slot, quiet status dots, accessible tooltips, live updates, timestamps, long titles, pinned project sessions, resizing, keyboard menus and reduced motion at 220/240/248/264/360/400px, 11/13/18px fonts in light/dark themes. Screenshots: ${output}`);
}

try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  await verifyBatchTaskActions();
  if (!process.argv.includes("--batch-only")) {
    await verifySessionMenuFocus();
    await verifySessionLayout();
  }
} finally {
  // Close HTTP connections while Chromium exits; pending development requests
  // must not leave either side waiting for the other during teardown.
  await Promise.all([server.close(), browser?.close()]);
}
