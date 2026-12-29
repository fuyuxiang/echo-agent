import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";
import { inspectRenderedColors } from "./ui-color-audit.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-sidebar-toolbar-")));
console.log(`Sidebar toolbar evidence: ${output}`);
const server = await createUiReviewServer(0);
const base = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review`;
const evidence = [];
const catalogEvidence = [];
const hierarchyEvidence = [];
const macWindow = JSON.parse(readFileSync(new URL("../src-tauri/tauri.macos.conf.json", import.meta.url), "utf8")).app.windows[0];
let browser;

async function emulatePlatform(page) {
  await page.addInitScript(() => {
    const mac = new URLSearchParams(location.search).get("platform") === "mac";
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: mac ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" : "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    });
  });
}

async function assertSidebarDivider(page, sidebar) {
  const { x, y, width } = await sidebar.boundingBox();
  const strip = await page.screenshot({ clip: { x: Math.round(x + width) - 2, y, width: 2, height: 104 }, scale: "css" });
  const pixels = await page.evaluate(async base64 => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const pixel = (column, row) => [...context.getImageData(column, row, 1, 1).data];
    return { titleRow: pixel(1, 16), body: pixel(1, 100), sidebar: pixel(0, 16) };
  }, strip.toString("base64"));
  assert.deepEqual(pixels.titleRow, pixels.body, "the sidebar divider continues through the window drag region");
  assert.notDeepEqual(pixels.titleRow, pixels.sidebar, "the divider is visible against the sidebar");
}

async function inspectNavigationPaint(control, background, foreground) {
  const result = await control.evaluate((element, { background, foreground }) => {
    const style = getComputedStyle(element);
    const probe = document.createElement("span");
    probe.style.backgroundColor = background ? `var(${background})` : "transparent";
    probe.style.color = `var(${foreground})`;
    (element.closest(".sidebar") || document.body).append(probe);
    const expected = getComputedStyle(probe);
    const result = { background: style.backgroundColor, color: style.color,
      expectedBackground: expected.backgroundColor, expectedColor: expected.color };
    probe.remove();
    return result;
  }, { background, foreground });
  assert.equal(result.background, result.expectedBackground, "Navigation background must reflect its action or current-location role");
  assert.equal(result.color, result.expectedColor, "Navigation foreground must retain its paired semantic color");
  return result;
}

async function checkNavigationHierarchy(browser) {
  for (const [width, height, font] of [[1280, 800, 13], [1024, 680, 18]]) for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme });
    page.setDefaultNavigationTimeout(60000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      if (theme === "dark") await page.addInitScript(() => localStorage.setItem("echoagent.sidebar-menu.v1", JSON.stringify({
        primary: ["organization", "meetings", "capabilities"], more: ["knowledge", "automation"],
      })));
      await page.goto(`${base}?surface=expert-entry&extensionState=populated&theme=${theme}`, { waitUntil: "networkidle" });
      const nav = page.getByRole("navigation", { name: "主导航", exact: true });
      const newTask = nav.getByRole("button", { name: "新建任务", exact: true });
      await newTask.waitFor();
      assert.deepEqual(await nav.getByRole("button").evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-label"))),
        ["新建任务", "专家·技能·连接器", "会议纪要", "更多"]);
      await page.evaluate(font => { document.documentElement.style.fontSize = `${16 * font / 13}px`; }, font);
      await page.mouse.move(width - 8, height - 8);
      assert.equal(await nav.locator(".sidebar__nav-item--active").count(), 0, "Task creation is an action, including on the home page");
      assert.equal(await newTask.getAttribute("aria-current"), null);
      const neutral = await inspectNavigationPaint(newTask, null, "--sidebar-text");
      await newTask.hover();
      await inspectNavigationPaint(newTask, "--echo-bg-hover", "--echo-text-strong");
      await page.mouse.down();
      await inspectNavigationPaint(newTask, "--echo-bg-active", "--echo-text-strong");
      await page.mouse.move(width - 8, height - 8); await page.mouse.up();
      await newTask.focus();
      await page.keyboard.press("Tab"); await page.keyboard.press("Shift+Tab");
      const focus = await newTask.evaluate(element => ({ focused: element === document.activeElement,
        visible: element.matches(":focus-visible"), outline: getComputedStyle(element).outlineStyle,
        width: parseFloat(getComputedStyle(element).outlineWidth) }));
      assert(focus.focused && focus.visible && focus.outline === "solid" && focus.width >= 2, "Neutral creation must retain visible keyboard focus");

      const capabilities = nav.getByRole("button", { name: "专家·技能·连接器", exact: true });
      await capabilities.click();
      await page.getByRole("region", { name: "我的专家", exact: true }).waitFor();
      await page.locator(".colleague-card-profile-main").first().waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.mouse.move(width - 8, height - 8);
      assert.equal(await nav.locator(".sidebar__nav-item--active").count(), 1);
      assert.equal(await capabilities.getAttribute("aria-current"), "page");
      const selected = await inspectNavigationPaint(capabilities, "--echo-control-selected-bg", "--echo-control-selected-fg");
      await inspectNavigationPaint(newTask, null, "--sidebar-text");
      await capabilities.hover();
      await inspectNavigationPaint(capabilities, "--echo-control-selected-bg-hover", "--echo-control-selected-fg");
      await page.mouse.down();
      await inspectNavigationPaint(capabilities, "--echo-control-selected-bg-active", "--echo-control-selected-fg");
      await page.mouse.move(width - 8, height - 8); await page.mouse.up();

      const createExpert = page.getByRole("button", { name: "创建专家", exact: true });
      const primary = () => createExpert.evaluate(element => ({ background: getComputedStyle(element).backgroundColor, color: getComputedStyle(element).color }));
      for (const state of ["default", "hover", "pressed"]) {
        if (state === "hover") await createExpert.hover();
        if (state === "pressed") await page.mouse.down();
        const paint = await primary();
        const channels = value => value.match(/[\d.]+/g).slice(0, 3).map(channel => Math.round(Number(channel) * (value.startsWith("color(srgb") ? 255 : 1)));
        const neutral = theme === "light" ? { default: 36, hover: 62, pressed: 84, foreground: 255 }
          : { default: 255, hover: 228, pressed: 206, foreground: 32 };
        assert.deepEqual(channels(paint.background), Array(3).fill(neutral[state]), `创建专家 uses the approved neutral ${state} action`);
        assert.deepEqual(channels(paint.color), Array(3).fill(neutral.foreground));
      }
      await page.mouse.move(width - 8, height - 8); await page.mouse.up();
      const colors = await page.evaluate(inspectRenderedColors);
      assert.deepEqual([...colors.failures, ...colors.controlFailures], [], "Sidebar hierarchy and expert actions must stay readable");
      await page.screenshot({ path: join(output, `hierarchy-experts-${width}-${font}-${theme}.png`) });
      await createExpert.click();
      const dialog = page.getByRole("dialog", { name: "创建专家", exact: true });
      await dialog.waitFor(); await page.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" });

      const more = nav.getByRole("button", { name: /更多/ });
      await more.focus(); await page.keyboard.press("ArrowDown");
      const menu = page.getByRole("menu", { name: "更多功能", exact: true });
      await menu.waitFor();
      assert.equal(await nav.locator(".sidebar__nav-item--active").count(), 1, "Opening More must not introduce a second selected module");
      await inspectNavigationPaint(more, "--echo-bg-hover", "--echo-text-strong");
      await inspectNavigationPaint(capabilities, "--echo-control-selected-bg", "--echo-control-selected-fg");
      await menu.getByRole("menuitem", { name: "知识库", exact: true }).click();
      await nav.locator(".sidebar__nav-item--active").filter({ hasText: "更多" }).waitFor();
      assert.equal(await nav.locator(".sidebar__nav-item--active").count(), 1);
      assert.equal(await capabilities.getAttribute("aria-current"), null);
      await page.mouse.move(width - 8, height - 8);
      await inspectNavigationPaint(more, "--echo-control-selected-bg", "--echo-control-selected-fg");
      await inspectNavigationPaint(newTask, null, "--sidebar-text");
      assert.equal(await nav.getByRole("button", { name: "项目", exact: true }).count(), 0);
      await more.press("ArrowDown");
      await menu.getByRole("menuitem", { name: "组织", exact: true }).press("Enter");
      await page.getByRole("heading", { name: "组织", exact: true }).waitFor();
      assert.equal(await nav.locator(".sidebar__nav-item--active").count(), 1);
      assert.equal(await more.getAttribute("aria-description"), "组织");
      await newTask.focus(); await page.keyboard.press("Enter");
      await page.getByText("今天想完成什么？", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.workbenchNewTask), true, "Neutral new-task action must remain keyboard-operable");
      assert.equal(await nav.locator(".sidebar__nav-item--active").count(), 0);
      await inspectNavigationPaint(newTask, null, "--sidebar-text");
      assert.deepEqual(errors, []);
      hierarchyEvidence.push({ width, height, font, theme, neutral, selected, focus, primary: "default/hover/pressed", flows: ["create expert dialog", "More stays neutral until navigation", "keyboard new task"] });
    } finally { await page.close(); }
  }
}

try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  const page = await browser.newPage();
  await emulatePlatform(page);
  page.setDefaultNavigationTimeout(60000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  if (!process.argv.includes("--navigation-only")) {
    for (const [theme, width] of [["light", 1280], ["dark", 960]]) {
      const projects = await browser.newPage({ viewport: { width, height: 720 }, colorScheme: theme });
      projects.setDefaultNavigationTimeout(60000);
      projects.on("pageerror", error => errors.push(error.message));
      await projects.goto(`${base}?surface=home&sidebarCatalog=short&projectSessions=1&projectActions=1&theme=${theme}`);
      const sidebar = projects.locator("#app-sidebar");
      const heading = sidebar.getByRole("button", { name: "项目列表", exact: true });
      const disclosure = heading.locator(".sidebar__chevron");
      const create = sidebar.getByRole("button", { name: "新建项目", exact: true });
      const filter = sidebar.getByRole("button", { name: "筛选项目", exact: true });
      const row = sidebar.locator('[data-catalog-project="sidebar-project-0"]');
      const more = row.getByRole("button", { name: /项目操作$/ });
      const opacity = target => target.evaluate(element => getComputedStyle(element).opacity);
      await heading.waitFor();
      assert.equal(await heading.innerText(), "项目 (2)");
      assert.equal(await opacity(disclosure), "0");
      assert.equal(await opacity(create), "0");
      assert.equal(await opacity(more), "0");
      await heading.hover();
      assert.equal(await opacity(disclosure), "1");
      assert.equal(await opacity(filter), "1");
      assert.equal(await opacity(create), "1");
      await filter.press("ArrowDown");
      const scope = projects.getByRole("menu", { name: "项目筛选" });
      await scope.getByRole("menuitemradio", { name: "共享项目" }).click();
      await sidebar.getByText("没有匹配的项目").waitFor();
      assert.equal(await row.count(), 0);
      assert.equal(await heading.innerText(), "项目 (2)");
      await filter.press("ArrowDown");
      await scope.getByRole("menuitemradio", { name: "全部项目" }).click();
      const projectName = row.locator(".sidebar__node-open");
      const projectWeight = () => projectName.locator(".sidebar__node-name").evaluate(title => getComputedStyle(title).fontWeight);
      const projectDisclosure = row.locator(".sidebar__node-disclosure");
      assert.equal(await projectDisclosure.getAttribute("aria-expanded"), "true");
      assert.ok(await projectDisclosure.locator(".lucide-folder-open").isVisible());
      await projectDisclosure.press("Enter");
      assert.equal(await projectDisclosure.getAttribute("aria-expanded"), "false");
      assert.ok(await projectDisclosure.locator(".lucide-folder-closed").isVisible());
      await projectName.dblclick();
      assert.equal(await projectDisclosure.getAttribute("aria-expanded"), "true");
      await projectName.dblclick();
      assert.equal(await projectDisclosure.getAttribute("aria-expanded"), "false");
      assert.equal(await projects.locator(".project-surface-heading").count(), 0);
      await projectName.click();
      await projects.locator(".project-surface-heading").waitFor();
      assert.equal(await projectName.getAttribute("aria-current"), "page");
      assert.equal(await projectWeight(), "600");
      assert.equal(await projectDisclosure.getAttribute("aria-expanded"), "false");
      assert.equal(await row.getByRole("button", { name: "项目主页" }).count(), 0);
      await projectDisclosure.click();
      assert.equal(await projectDisclosure.getAttribute("aria-expanded"), "true");
      assert.equal(await projectName.getAttribute("aria-current"), "page");
      await projects.evaluate(async () => {
        const { useProjectsStore } = await import("/src/stores/projects-store.ts");
        useProjectsStore.getState().addTask("sidebar-project-0", "准备验收材料");
      });
      const todo = row.getByRole("button", { name: "准备验收材料 · 待开始" });
      const taskWeight = () => todo.locator(".sidebar__conv-title").evaluate(title => getComputedStyle(title).fontWeight);
      assert.equal(await taskWeight(), "500");
      await todo.click();
      await projects.getByRole("region", { name: "任务：准备验收材料" }).waitFor();
      await projects.waitForFunction(() => document.querySelector("[data-task-id] button[aria-current='page']"));
      assert.equal(await projectWeight(), "500");
      assert.equal(await taskWeight(), "600");
      await projects.screenshot({ path: join(output, `sidebar-project-task-${theme}.png`) });
      await projects.getByRole("button", { name: "关闭任务详情" }).click();
      await projectName.and(projects.locator('[aria-current="page"]')).waitFor();
      assert.equal(await projectWeight(), "600");
      assert.equal(await taskWeight(), "500");
      await row.locator('[data-session-id="sidebar-child-0"]').hover();
      await row.getByRole("button", { name: "项目会话 1的会话操作", exact: true }).click();
      await projects.getByRole("menuitem", { name: "任务详情", exact: true }).click();
      await projects.getByRole("region", { name: "任务：项目会话 1", exact: true }).waitFor();
      await projects.getByRole("button", { name: "关闭任务详情" }).click();
      await projects.mouse.move(width - 8, 8);
      assert.equal(await opacity(more), "0", "clicking the project name must not keep its action visible after the pointer leaves");
      await projectName.hover();
      assert.equal(await opacity(more), "1");
      assert.equal(await opacity(row.getByRole("button", { name: /中新建任务$/ })), "1");
      await projects.mouse.move(width - 8, 8);
      await projectName.press("Shift+Tab");
      assert.ok(await projectDisclosure.evaluate(button => button === document.activeElement));
      await projectDisclosure.press("Tab");
      assert.ok(await projectName.evaluate(button => button === document.activeElement));
      await projectName.press("Tab");
      assert.ok(await more.evaluate(button => button === document.activeElement));
      assert.equal(await opacity(more), "1", "keyboard focus must reveal the action without hovering");
      await more.press("ArrowDown");
      const menu = projects.getByRole("menu", { name: /项目菜单$/ });
      await menu.waitFor();
      assert.equal(await opacity(more), "1", "the open menu must keep its action visible without hovering");
      await menu.getByRole("menuitem", { name: "打开工作文件夹" }).click();
      assert.equal(await projects.evaluate(() => window.openedWorkspacePaths.at(-1)), "/review/project-0");
      await more.press("ArrowDown");
      await menu.getByRole("menuitem", { name: "重命名" }).click();
      const rename = projects.getByRole("dialog", { name: /重命名项目/ });
      await rename.getByRole("textbox", { name: "项目名称" }).fill("已重命名的项目");
      await rename.getByRole("button", { name: "保存", exact: true }).click();
      await row.getByRole("button", { name: "已重命名的项目", exact: true }).waitFor();
      await projectName.hover();
      await more.click();
      await menu.getByRole("menuitem", { name: "删除项目" }).click();
      const removal = projects.getByRole("alertdialog", { name: /删除项目/ });
      await removal.getByRole("button", { name: "取消" }).click();
      await row.getByRole("button", { name: "已重命名的项目", exact: true }).waitFor();
      await create.click();
      const creation = projects.getByRole("dialog", { name: "新建项目", exact: true });
      await creation.getByText("留空时自动创建项目目录", { exact: true }).waitFor();
      await creation.getByRole("textbox", { name: "项目名称" }).fill("独立目录验收项目");
      await creation.getByRole("button", { name: "创建项目", exact: true }).click();
      await creation.waitFor({ state: "hidden" });
      const created = sidebar.locator("[data-catalog-project]").filter({ has: projects.getByRole("button", { name: "独立目录验收项目", exact: true }) });
      const createdId = await created.getAttribute("data-catalog-project");
      assert.match(createdId, /^proj_[\w-]+$/);
      await created.getByRole("button", { name: /项目操作$/ }).press("ArrowDown");
      await menu.getByRole("menuitem", { name: "打开工作文件夹" }).click();
      assert.equal(await projects.evaluate(() => window.openedWorkspacePaths.at(-1)), `/review/EchoAgent/Projects/${createdId}`);
      await projects.getByRole("button", { name: "收起侧边栏", exact: true }).click();
      const moreNavigation = sidebar.getByRole("button", { name: "更多", exact: true });
      await moreNavigation.press("ArrowDown");
      await sidebar.getByRole("menuitem", { name: "新建项目", exact: true }).click();
      const name = creation.getByRole("textbox", { name: "项目名称" });
      await name.waitFor();
      assert.equal(await name.evaluate(element => document.activeElement === element), true);
      assert.equal(await creation.getByRole("combobox", { name: /项目指令模板/ }).count(), 0);
      await projects.keyboard.press("Escape");
      await creation.waitFor({ state: "hidden" });
      await projects.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "更多");
      await projects.close();
    }
  }
  for (const [width, height, sidebarWidth, font] of (process.argv.includes("--navigation-only") ? [] : [[1280, 800, 248, 16], [1024, 680, 240, 22], [900, 680, 400, 16]])) {
    for (const theme of ["light", "dark"]) for (const platform of ["mac", "other"]) {
      await page.setViewportSize({ width, height });
      await page.goto(`${base}?surface=home&theme=${theme}&platform=${platform}&windowChrome=1`);
      await page.getByRole("group", { name: "侧边栏工具" }).waitFor();
      await page.locator(".echo-composer").waitFor();
      await page.locator(".app__body").evaluate((element, width) => element.style.setProperty("--app-sidebar-width", `${width}px`), sidebarWidth);
      await page.evaluate(font => { document.documentElement.style.fontSize = `${font}px`; }, font);
      const name = `${width}-${sidebarWidth}-${font}-${theme}-${platform}`;
      const geometry = await page.evaluate(() => {
        const rect = element => {
          const { x, y, right, bottom, width, height } = element.getBoundingClientRect();
          return { x, y, right, bottom, width, height };
        };
        const caption = document.querySelector(".titlebar--windows");
        return {
          sidebar: rect(document.querySelector(".sidebar")),
          main: rect(document.querySelector(".app__main")),
          toolbar: rect(document.querySelector(".window-sidebar-navigation")),
          brand: rect(document.querySelector(".sidebar__logo")),
          brandRow: document.querySelector(".sidebar__logo-row") ? rect(document.querySelector(".sidebar__logo-row")) : null,
          brandCount: document.querySelectorAll(".sidebar__logo").length,
          brandOverflow: document.querySelector(".sidebar__logo").scrollWidth > document.querySelector(".sidebar__logo").clientWidth,
          nav: rect(document.querySelector(".sidebar__nav")),
          search: rect(document.querySelector(".sidebar__task-search")),
          filter: rect(document.querySelector(".sidebar__list-section--tasks .task-filter-trigger")),
          taskHeading: rect(document.querySelector(".sidebar__list-section--tasks .sidebar__section-head")),
          caption: caption ? rect(caption) : null,
          toggle: rect(document.querySelector(".window-sidebar-toggle")),
          duplicateCollapse: document.querySelectorAll('button[aria-label="收起侧边栏"]').length,
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
        };
      });
      assert.equal(geometry.overflow, false, `${name}: page overflow`);
      assert.equal(geometry.main.y, platform === "mac" ? 0 : 32, `${name}: main column starts below standalone window chrome`);
      assert.equal(geometry.main.bottom, height, `${name}: main column fills the window`);
      assert.equal(geometry.toolbar.height, platform === "mac" ? 36 : 52, `${name}: sidebar controls row height`);
      assert.equal(geometry.duplicateCollapse, 1, `${name}: one collapse control`);
      assert.equal(geometry.brandCount, 1, `${name}: one brand wordmark`);
      assert.equal(geometry.brandOverflow, false, `${name}: keep the full brand wordmark readable`);
      assert.equal(geometry.toggle.width, 32, `${name}: toggle width`);
      assert.equal(geometry.toggle.height, 32, `${name}: toggle height`);
      assert.equal(geometry.brandRow, null, `${name}: no duplicate wordmark row`);
      assert.ok(geometry.brand.y >= geometry.toolbar.y && geometry.brand.bottom <= geometry.toolbar.bottom, `${name}: branding stays inside the toolbar`);
      assert.equal(geometry.brand.x, geometry.toggle.right + 8, `${name}: wordmark follows the toggle`);
      assert.ok(Math.abs(geometry.brand.y + geometry.brand.height / 2 - geometry.toggle.y - geometry.toggle.height / 2) <= 1, `${name}: wordmark aligns with the toggle`);
      assert.ok(geometry.search.y >= geometry.toolbar.bottom && geometry.search.bottom <= geometry.nav.y, `${name}: task search belongs above the navigation`);
      assert.ok(geometry.filter.y >= geometry.taskHeading.y && geometry.filter.bottom <= geometry.taskHeading.bottom, `${name}: filter belongs in the task heading`);
      if (platform === "mac") {
        assert.equal(geometry.toolbar.y, 48, `${name}: sidebar controls start on the second window row`);
        assert.equal(geometry.toggle.x, 12, `${name}: sidebar controls start at the leading inset`);
        assert.equal(geometry.toggle.y, 50, `${name}: toggle sits below the native controls`);
        assert.ok(geometry.toolbar.y > macWindow.trafficLightPosition.y + 6, `${name}: toolbar overlaps native window controls`);
      } else {
        assert.equal(geometry.toggle.y, 42, `${name}: toggle centered in the row below the title bar`);
        assert.deepEqual(geometry.caption, { x: 0, y: 0, right: width, bottom: 32, width, height: 32 }, `${name}: independent Windows title bar spans the window`);
        assert.equal(geometry.caption.bottom, geometry.toolbar.y, `${name}: sidebar controls clear the Windows title bar`);
      }
      await page.mouse.move(width - 10, height - 10);
      const filter = page.getByRole("button", { name: "筛选任务", exact: true });
      const emptyTaskSection = page.getByRole("button", { name: "任务列表", exact: true });
      const taskDisclosure = emptyTaskSection.locator(".sidebar__chevron");
      const disclosureOpacity = () => taskDisclosure.evaluate(element => getComputedStyle(element).opacity);
      const filterOpacity = () => filter.evaluate(element => getComputedStyle(element).opacity);
      const filterSlot = await filter.boundingBox();
      assert.equal(await emptyTaskSection.innerText(), "任务 (0)", `${name}: empty task heading shows zero`);
      assert.equal(await disclosureOpacity(), "0", `${name}: arrow is hidden away from the task heading`);
      assert.equal(await filterOpacity(), "0", `${name}: filter is hidden away from the task heading`);
      if (width === 1280) await assertSidebarDivider(page, page.locator("#app-sidebar"));
      await page.screenshot({ path: join(output, `expanded-${name}.png`) });
      await emptyTaskSection.hover();
      assert.equal(await disclosureOpacity(), "1", `${name}: hovering reveals the task arrow`);
      assert.equal(await filterOpacity(), "1", `${name}: hovering the task heading reveals the filter`);
      assert.deepEqual(await filter.boundingBox(), filterSlot, `${name}: revealing the icon keeps the row geometry`);
      await page.mouse.move(width - 10, height - 10);
      assert.equal(await filterOpacity(), "0", `${name}: leaving the task heading hides the filter`);
      assert.equal(await disclosureOpacity(), "0", `${name}: leaving the task heading hides the arrow`);

      // The relocated search opens the same real dialog and restores its trigger.
      const search = page.getByRole("button", { name: "搜索全部任务", exact: true });
      assert.equal(await search.innerText(), "搜索", `${name}: no persistent shortcut badge`);
      assert.ok((await search.getAttribute("data-tip")).includes(platform === "mac" ? "⌘K" : "Ctrl+K"), `${name}: shortcut remains discoverable`);
      await search.click();
      await page.getByRole("dialog", { name: "搜索会话", exact: true }).waitFor();
      await page.getByRole("textbox", { name: "搜索会话标题或内容", exact: true }).fill("设计");
      await page.keyboard.press("Escape");
      await page.getByRole("dialog", { name: "搜索会话", exact: true }).waitFor({ state: "hidden" });
      assert.ok(await search.evaluate(element => element === document.activeElement), `${name}: search focus return`);

      await emptyTaskSection.click();
      assert.equal(await emptyTaskSection.getAttribute("aria-expanded"), "false");
      assert.equal(await page.getByText("暂无任务", { exact: true }).isVisible(), false);
      await emptyTaskSection.click();
      assert.equal(await page.getByText("暂无任务", { exact: true }).isVisible(), true);
      await page.mouse.move(width - 10, height - 10);
      await filter.focus();
      await page.keyboard.press("Shift+Tab");
      assert.ok(await emptyTaskSection.evaluate(element => element === document.activeElement), `${name}: heading stays in the keyboard tab order`);
      assert.equal(await disclosureOpacity(), "1", `${name}: keyboard focus reveals the task arrow`);
      await page.keyboard.press("Tab");
      assert.ok(await filter.evaluate(element => element === document.activeElement), `${name}: filter remains in the keyboard tab order`);
      assert.equal(await filterOpacity(), "1", `${name}: keyboard focus reveals the filter`);
      await filter.press("ArrowDown");
      const menu = page.getByRole("menu", { name: "任务筛选", exact: true });
      await menu.waitFor();
      assert.equal(await filterOpacity(), "1", `${name}: an open menu keeps its trigger visible`);
      const bounds = await menu.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.y >= 32 && bounds.x + bounds.width <= width && bounds.y + bounds.height <= height, `${name}: filter menu clipped`);
      const overlap = geometry.sidebar.right - bounds.x;
      assert.ok(overlap >= 40 && overlap <= 48, `${name}: filter menu should overlap only the sidebar edge`);
      const triggerBounds = await filter.boundingBox();
      const belowTrigger = triggerBounds.y + triggerBounds.height + 4;
      if (belowTrigger + bounds.height <= height - 8) {
        assert.ok(Math.abs(bounds.y - belowTrigger) <= 1, `${name}: filter menu should sit below its trigger when it fits`);
      } else {
        assert.ok(Math.abs(bounds.y + bounds.height - (height - 8)) <= 1,
          `${name}: a tall side menu should move up only far enough to clear the bottom viewport margin`);
      }
      assert.ok(await menu.getByRole("menuitemradio").first().evaluate(element => element === document.activeElement), `${name}: filter keyboard entry`);
      if (width === 1280 && theme === "light" && platform === "mac") {
        await filter.click({ trial: true });
        await page.setViewportSize({ width: 420, height });
        await page.waitForFunction(() => {
          const trigger = document.querySelector(".task-filter-trigger").getBoundingClientRect();
          const menu = document.getElementById("sidebar-task-filter-menu")?.getBoundingClientRect();
          // The macOS brand row reduces the room below this trigger at narrow widths.
          return menu && (menu.top > trigger.bottom || menu.bottom < trigger.top)
            && Math.abs(menu.left - Math.max(8, trigger.right - menu.width)) <= 1;
        });
        await page.setViewportSize({ width, height });
        await page.waitForFunction(() => {
          const sidebar = document.getElementById("app-sidebar").getBoundingClientRect();
          const menu = document.getElementById("sidebar-task-filter-menu")?.getBoundingClientRect();
          return menu && Math.abs(sidebar.right - menu.left - 44) <= 1;
        });
      }
      await menu.getByRole("menuitemradio", { name: "今天", exact: true }).click();
      assert.equal(await filter.locator(".task-filter-trigger__dot").count(), 1, `${name}: active filter indicator`);
      await page.keyboard.press("Escape");
      assert.ok(await filter.evaluate(element => element === document.activeElement), `${name}: filter focus return`);
      for (const key of ["Tab", "Shift+Tab"]) {
        await filter.focus();
        await page.keyboard.press(key);
        const adjacent = await page.evaluateHandle(() => document.activeElement);
        await filter.focus();
        await page.keyboard.press("ArrowDown");
        await menu.waitFor();
        await page.keyboard.press(key);
        await menu.waitFor({ state: "hidden" });
        assert.ok(await adjacent.evaluate(element => element === document.activeElement), `${name}: ${key} should continue from the sidebar trigger`);
        await adjacent.dispose();
      }

      const collapse = page.getByRole("button", { name: "收起侧边栏", exact: true });
      const persistentToggle = await collapse.elementHandle();
      const brand = page.locator(".window-sidebar-brand");
      await collapse.focus();
      await collapse.press("Enter");
      const expand = page.getByRole("button", { name: "展开侧边栏", exact: true });
      await expand.waitFor();
      assert.ok(await expand.evaluate(element => element === document.activeElement), `${name}: collapse focus transfer`);
      const compactSidebar = await page.locator("#app-sidebar").boundingBox();
      const compactMain = await page.locator(".app__main").boundingBox();
      const compactHandle = await page.getByRole("separator", { name: "调整侧边栏宽度", exact: true }).boundingBox();
      const expectedRail = platform === "mac" ? 88 : 56;
      assert.equal(compactSidebar?.width, expectedRail, `${name}: collapsed sidebar remains a compact rail`);
      assert.equal(compactMain.x, expectedRail, `${name}: the main pane sits immediately beside the rail`);
      assert.equal(compactMain.y, geometry.main.y, `${name}: collapse must not shift the main pane vertically`);
      assert.equal(compactHandle.x + compactHandle.width / 2, expectedRail, `${name}: resize handle follows the rail edge`);
      assert.equal(await page.locator(".sidebar__content").isVisible(), false, `${name}: compact rail hides project and task lists`);
      assert.deepEqual(await page.locator(".window-sidebar-navigation button:visible").evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-label"))), ["展开侧边栏"]);
      assert.equal(await page.locator(".main-page-controls button").count(), 0, `${name}: page must not duplicate window controls`);
      assert.ok(await expand.evaluate((element, original) => element === original, persistentToggle), `${name}: toggle must remain mounted`);
      assert.equal(await brand.isVisible(), false, `${name}: collapsed sidebar still shows the brand`);
      const expandBox = await expand.boundingBox();
      assert.deepEqual(expandBox, { x: compactSidebar.x + (compactSidebar.width - geometry.toggle.width) / 2,
        y: geometry.toggle.y, width: geometry.toggle.width, height: geometry.toggle.height }, `${name}: the restore button is centered in the rail`);
      const collapsedSearch = page.locator("#app-sidebar").getByRole("button", { name: "搜索全部任务", exact: true });
      const searchBox = await collapsedSearch.boundingBox();
      assert.ok(searchBox.x + searchBox.width <= expectedRail, `${name}: search stays inside the rail`);
      assert.equal(expandBox.x + expandBox.width / 2, searchBox.x + searchBox.width / 2,
        `${name}: the restore button aligns with the icons below`);
      await collapsedSearch.click();
      await page.getByRole("dialog", { name: "搜索会话", exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("dialog", { name: "搜索会话", exact: true }).waitFor({ state: "hidden" });
      assert.ok(await collapsedSearch.evaluate(element => element === document.activeElement), `${name}: collapsed search focus return`);
      const newTask = page.getByRole("button", { name: "新建任务", exact: true });
      const newTaskBox = await newTask.boundingBox();
      assert.ok(newTaskBox.x + newTaskBox.width <= expectedRail, `${name}: creation stays inside the rail`);
      for (const name of ["通知", "设置"]) assert.ok(await page.locator("#app-sidebar").getByRole("button", { name, exact: true }).isVisible());
      await newTask.click();
      assert.ok(await page.evaluate(() => window.workbenchNewTask), `${name}: new task callback`);
      assert.ok(await page.locator(".echo-composer").isVisible(), `${name}: collapsed page content`);
      await page.mouse.move(width - 10, height - 10);
      if (width === 1280) await assertSidebarDivider(page, page.locator("#app-sidebar"));
      await page.screenshot({ path: join(output, `collapsed-${name}.png`) });
      await expand.click();
      assert.ok(await collapse.evaluate(element => element === document.activeElement), `${name}: expand focus return`);
      assert.equal(await menu.count(), 0, `${name}: stale filter menu after collapse`);
      for (const [control, prior] of [[search, geometry.search], [filter, geometry.filter]]) {
        assert.deepEqual(await control.boundingBox(), { x: prior.x, y: prior.y, width: prior.width, height: prior.height }, `${name}: restoring moved a toolbar control`);
      }
      // Collapse and restore remain reachable; the expanded sidebar stays fixed.
      for (let turn = 0; turn < 4; turn++) {
        const target = await page.locator(".window-sidebar-toggle").boundingBox();
        await page.mouse.click(target.x + 16, target.y + 16);
        assert.equal(await page.locator(".window-sidebar-toggle").getAttribute("aria-expanded"), turn % 2 ? "true" : "false", `${name}: repeated click missed the control`);
      }
      assert.deepEqual(await collapse.boundingBox(), { x:geometry.toggle.x, y:geometry.toggle.y, width:geometry.toggle.width, height:geometry.toggle.height }, `${name}: restoring changed the sidebar toolbar position`);
      await persistentToggle.dispose();
      evidence.push({ name, ...geometry, menu: bounds });
    }
  }

  // Exercise the largest supported navigation configuration, all three
  // catalogs and the real font preference maximum, including the 32px
  // Windows/Linux title bar that reduces the available sidebar height.
  const catalogPage = await browser.newPage();
  await emulatePlatform(catalogPage);
  catalogPage.setDefaultNavigationTimeout(60000);
  catalogPage.on("pageerror", error => errors.push(error.message));
  await catalogPage.addInitScript(() => localStorage.setItem("echoagent.sidebar-menu.v1", JSON.stringify({
    primary: ["projects", "organization", "coding", "capabilities", "knowledge", "automation"], more: [],
  })));
  for (const height of (process.argv.includes("--navigation-only") ? [] : [600, 680, 760, 800])) for (const font of [16, 16 * 18 / 13]) {
    for (const theme of ["light", "dark"]) for (const platform of ["mac", "other"]) {
      await catalogPage.setViewportSize({ width: 1024, height });
      await catalogPage.goto(`${base}?surface=home&sidebarCatalog=both&groups=12&windowChrome=1&theme=${theme}&platform=${platform}`);
      await catalogPage.locator(".sidebar__content[data-catalog-ready]").waitFor();
      await catalogPage.evaluate(font => { document.documentElement.style.fontSize = `${font}px`; }, font);
      await catalogPage.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const name = `catalog-${height}-${font.toFixed(2)}-${theme}-${platform}`;
      const geometry = await catalogPage.evaluate(() => {
        const rect = element => {
          const { x, y, right, bottom, width, height } = element.getBoundingClientRect();
          return { x, y, right, bottom, width, height };
        };
        const content = document.querySelector(".sidebar__content");
        return {
          content: { ...rect(content), clientHeight: content.clientHeight, scrollHeight: content.scrollHeight },
          footer: rect(document.querySelector(".sidebar__footer")),
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
          lists: [...content.querySelectorAll(".sidebar__group")].map(list => ({
            id: list.id, ...rect(list), clientHeight: list.clientHeight, scrollHeight: list.scrollHeight,
            overflowY: getComputedStyle(list).overflowY,
            firstRow: rect(list.querySelector(".sidebar__conv, .sidebar__node")),
          })),
        };
      });
      const context = `${name}: ${JSON.stringify(geometry)}`;
      assert.equal(geometry.overflow, false, `catalog horizontal overflow: ${context}`);
      assert.deepEqual(geometry.lists.map(list => list.id), ["sidebar-project-list", "sidebar-task-list"]);
      assert.ok(geometry.lists[0].y < geometry.lists[1].y, `projects precede tasks visually: ${context}`);
      assert.ok(geometry.lists.every(list => !["auto", "scroll"].includes(list.overflowY)),
        `catalog previews have no independent scrollbars: ${context}`);
      assert.equal(await catalogPage.locator("#sidebar-group-list").count(), 0);
      assert.ok(geometry.content.bottom <= geometry.footer.y + 1, `catalog overlaps account controls: ${context}`);
      assert.ok(geometry.footer.y >= 0 && geometry.footer.bottom <= height, `account controls stay inside the window: ${context}`);
      const catalogFits = geometry.content.scrollHeight <= geometry.content.clientHeight + 1;
      for (const list of geometry.lists) {
        assert.ok(list.height >= list.firstRow.height - 1, `catalog must retain a complete first row: ${context}`);
        if (catalogFits) {
          assert.ok(list.firstRow.y >= geometry.content.y && list.firstRow.bottom <= geometry.content.bottom + 1, `every first row must be visible at supported heights: ${context}`);
        } else {
          // Generous navigation spacing leaves less room when every optional
          // destination is pinned. Focus must reveal each full catalog row.
          const firstControl = catalogPage.locator(`#${list.id}`).locator(".sidebar__conv-select, .sidebar__node-open").first();
          await firstControl.focus();
          const reachability = await firstControl.evaluate(control => {
            const row = control.closest(".sidebar__conv, .sidebar__node").getBoundingClientRect();
            const content = control.closest(".sidebar__content").getBoundingClientRect();
            const box = control.getBoundingClientRect();
            return { focused: control === document.activeElement,
              row: { top: row.top, bottom: row.bottom }, content: { top: content.top, bottom: content.bottom },
              hit: control.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) };
          });
          assert.ok(reachability.focused && reachability.hit && reachability.row.top >= reachability.content.top - 1
            && reachability.row.bottom <= reachability.content.bottom + 1,
          `keyboard focus must reveal the complete first row of ${list.id}: ${JSON.stringify(reachability)}; initial layout: ${context}`);
        }
      }
      const settings = catalogPage.getByRole("button", { name: "设置", exact: true });
      await settings.focus();
      assert.ok(await settings.evaluate(button => {
        const box = button.getBoundingClientRect();
        return button === document.activeElement && box.top >= 0 && box.bottom <= innerHeight
          && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }), `account settings must remain reachable after catalog scrolling: ${context}`);
      await catalogPage.locator(".sidebar__content").evaluate(element => { element.scrollTop = 0; });
      await catalogPage.getByRole("button", { name: "筛选任务", exact: true }).click();
      const menu = catalogPage.getByRole("menu", { name: "任务筛选", exact: true });
      assert.ok(await menu.evaluate(element => {
        const box = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + 12));
      }), `catalog scrolling must not clip the toolbar filter: ${context}`);
      await catalogPage.keyboard.press("Escape");
      // When all sections and their footer controls exceed the available space,
      // focusing the last disclosure must scroll it fully into view.
      const projectsMore = catalogPage.locator('.sidebar__catalog-more[aria-controls="sidebar-project-list"]');
      const projectsMoreVisible = () => projectsMore.evaluate(button => {
        const box = button.getBoundingClientRect();
        const content = button.closest(".sidebar__content").getBoundingClientRect();
        return box.top >= content.top && box.bottom <= content.bottom + 1
          && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      });
      if (catalogFits) {
        assert.ok(await projectsMoreVisible(), `More projects must be fully visible at supported heights: ${context}`);
      }
      const firstHidden = await catalogPage.locator("#sidebar-project-list [inert] .sidebar__node-open .sidebar__node-name").first().innerText();
      await projectsMore.focus();
      assert.ok(await projectsMoreVisible(), `Focusing More projects must reveal the full control: ${context}`);
      await catalogPage.keyboard.press("Enter");
      await catalogPage.locator("#sidebar-project-list:not([data-catalog-preview])").waitFor();
      assert.equal(await catalogPage.locator("#sidebar-project-list .sidebar__node-open:focus .sidebar__node-name").innerText(), firstHidden);
      await catalogPage.locator("#sidebar-project-list .sidebar__node-open").last().focus();
      assert.ok(await catalogPage.locator("#sidebar-project-list .sidebar__node-open").last().evaluate(element => {
        const box = element.getBoundingClientRect();
        const content = element.closest(".sidebar__content").getBoundingClientRect();
        return box.y >= content.y - 1 && box.bottom <= content.bottom + 1;
      }), `final catalog item must be reachable by keyboard: ${context}`);
      await catalogPage.keyboard.press("Escape");
      assert.ok(await projectsMore.evaluate(button => button === document.activeElement));
      await catalogPage.locator(".sidebar__content").evaluate(element => { element.scrollTop = 0; });
      await catalogPage.screenshot({ path: join(output, `${name}.png`) });
      catalogEvidence.push({ name, ...geometry });
    }
  }
  if (!process.argv.includes("--navigation-only")) {
    // Resizing preserves focus on the disclosure below the project list.
    await catalogPage.setViewportSize({ width: 1024, height: 1000 });
    await catalogPage.goto(`${base}?surface=home&sidebarCatalog=both&groups=12&windowChrome=1&theme=light&platform=mac`);
    const disclosure = catalogPage.locator('.sidebar__catalog-more[aria-controls="sidebar-project-list"]');
    await disclosure.waitFor();
    await disclosure.focus();
    for (const height of [680, 1000]) {
      await catalogPage.setViewportSize({ width: 1024, height });
      await catalogPage.waitForFunction(() => {
        const button = document.querySelector('.sidebar__catalog-more[aria-controls="sidebar-project-list"]');
        return button && document.activeElement === button;
      }, undefined, { timeout: 5000 });
    }
  }
  await checkNavigationHierarchy(browser);
  const resizePage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await emulatePlatform(resizePage);
  resizePage.on("pageerror", error => errors.push(error.message));
  await resizePage.goto(`${base}?surface=home&windowChrome=1&platform=mac`);
  const toggle = resizePage.locator(".window-sidebar-toggle");
  await toggle.waitFor();
  const original = await toggle.elementHandle();
  const initialToggle = await toggle.boundingBox();
  const sidebar = resizePage.locator(".sidebar");
  const initialSidebar = await sidebar.boundingBox();
  await assertSidebarDivider(resizePage, sidebar);
  const divider = await resizePage.getByRole("separator", { name: "调整侧边栏宽度", exact: true }).boundingBox();
  await resizePage.mouse.move(divider.x + divider.width / 2, 250);
  await resizePage.mouse.down();
  await resizePage.mouse.move(360, 250, { steps: 8 });
  await resizePage.mouse.up();
  const anchor = await toggle.boundingBox();
  const resizedSidebar = await sidebar.boundingBox();
  assert.ok(resizedSidebar.width > initialSidebar.width, "sidebar did not resize");
  assert.deepEqual(anchor, initialToggle, "resizing the sidebar moved the window toolbar");
  await resizePage.mouse.click(anchor.x + 16, anchor.y + 16);
  await resizePage.getByRole("button", { name: "展开侧边栏", exact: true }).waitFor();
  assert.equal(await resizePage.getByRole("button", { name: "展开侧边栏", exact: true }).count(), 1, "home page duplicated sidebar restoration");
  const collapsedAnchor = await toggle.boundingBox();
  const collapsedSidebar = await sidebar.boundingBox();
  assert.equal(collapsedAnchor.x + collapsedAnchor.width / 2, collapsedSidebar.x + collapsedSidebar.width / 2,
    "the restore button is centered in the collapsed macOS rail");
  await assertSidebarDivider(resizePage, sidebar);
  await resizePage.getByRole("button", { name: "新建任务", exact: true }).first().click();
  await resizePage.waitForFunction(() => window.workbenchNewTask === true);
  assert.ok(await toggle.evaluate((element, original) => element === original, original), "new task replaced window navigation");
  assert.deepEqual(await toggle.boundingBox(), collapsedAnchor, "new task moved window navigation");
  const compactMore = sidebar.getByRole("button", { name: "更多", exact: true });
  await compactMore.press("ArrowDown");
  const compactMenu = resizePage.getByRole("menu", { name: "更多功能" });
  await compactMenu.getByRole("menuitem", { name: "知识库", exact: true }).waitFor();
  assert.ok((await compactMenu.boundingBox()).x >= 88, "More opens beside the collapsed rail");
  await resizePage.keyboard.press("Escape");
  assert.ok(await compactMore.evaluate(button => button === document.activeElement));
  assert.deepEqual(await sidebar.locator(".sidebar__footer button").evaluateAll(
    buttons => buttons.map(button => button.getAttribute("aria-label")),
  ), ["通知", "设置", "连接组织"], "collapsed footer tab order matches the visible stack");
  const railDivider = await resizePage.getByRole("separator", { name: "调整侧边栏宽度", exact: true }).boundingBox();
  const dividerX = railDivider.x + railDivider.width / 2;
  await resizePage.mouse.move(dividerX, 250);
  await resizePage.mouse.down();
  await resizePage.mouse.move(dividerX - 24, 250, { steps: 4 });
  await resizePage.mouse.up();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false", "dragging toward the rail keeps it collapsed");
  await resizePage.mouse.move(dividerX, 250);
  await resizePage.mouse.down();
  await resizePage.mouse.move(dividerX + 64, 250, { steps: 4 });
  await resizePage.mouse.up();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true", "dragging away from the rail restores the sidebar");
  assert.equal((await sidebar.boundingBox()).width, resizedSidebar.width, "a short restore drag keeps the saved expanded width");
  await resizePage.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: /更多/ }).click();
  assert.equal(await resizePage.getByRole("menuitem", { name: "代码开发", exact: true }).count(), 0);
  assert.deepEqual(await toggle.boundingBox(), anchor, "reopening the sidebar moved window navigation");
  await original.dispose();
  await resizePage.close();
  assert.deepEqual(errors, [], "sidebar toolbar page errors");
  writeFileSync(join(output, "report.json"), JSON.stringify({ passed: true, evidence, catalogEvidence, hierarchyEvidence }, null, 2));
  console.log(`Sidebar toolbar passed: ${evidence.length * 2 + catalogEvidence.length} layouts, ${hierarchyEvidence.length} navigation hierarchy scenarios, search, filters, new task, catalog scrolling and keyboard focus; toolbar alignment across resizing and page changes.`);
} finally {
  await browser?.close();
  await server.close();
}
