import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createUiReviewServer,
  reviewChromium,
  reviewOutput,
} from "./ui-review-runtime.mjs";
import { assertPrimaryAction } from "./ui-primary-action-audit.mjs";

const output = reviewOutput(
  mkdtempSync(join(tmpdir(), "echo-management-pages-")),
);
const server = await createUiReviewServer(0);
const baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`;
const browser = await (
  await reviewChromium()
).launch({
  headless: true,
  executablePath: process.env.CHROME_BIN,
});
const errors = [];
const layouts = [];
const availableSurfaces = [
  "projects",
  "management-experts",
  "management-knowledge",
  "organization-shell",
  "management-schedules",
  "automation-templates",
  "management-meetings",
];
const surfaceArgument = process.argv.find(argument => argument.startsWith("--surfaces="));
const surfaces = surfaceArgument ? surfaceArgument.slice("--surfaces=".length).split(",") : availableSurfaces;
assert(surfaces.length > 0 && surfaces.every(surface => availableSurfaces.includes(surface)), "Unknown management page surface");

function useReviewPlatform() {
  const mac = new URLSearchParams(location.search).get("platform") === "mac";
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value: mac ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" : "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  });
}

async function assertProjectAlignment(page) {
  const elements = page.locator(".project-management .management-toolbar__title, .project-management__hint");
  const positions = await elements.evaluateAll(nodes => nodes.map(node => ({
    className: node.className,
    left: node.getBoundingClientRect().left,
  })));
  assert.equal(positions.length, 2, "The project heading and navigation hint must be visible");
  assert(positions.every(({ left }) => Math.abs(left - positions[0].left) < 1),
    `Project content edges must align: ${JSON.stringify(positions)}`);
}

const pageTitles = {
  projects: "项目",
  "organization-shell": "组织",
  "management-meetings": "会议纪要",
  "management-knowledge": "知识库",
  "management-schedules": "定时任务",
};

const headerActions = {
  "organization-shell": ".org-workspace__page-actions > button:last-child",
  "management-meetings": ".meeting-workbench__actions > button:last-child",
  "management-knowledge": ":scope > button",
  "management-schedules": ":scope > button",
  "management-experts": ".capability-page__actions > button:last-child",
};

const creationActions = {
  "management-meetings": "开始录音",
  "management-knowledge": "添加本地文件夹",
  "management-schedules": "新建定时任务",
  "management-experts": "创建专家",
};

async function checkPrimaryAction(action, theme, font, add) {
  const { background, color, fullRadius, ...geometry } = await action.evaluate(button => {
    const css = getComputedStyle(button);
    return {
      background: css.backgroundColor,
      color: css.color,
      height: button.getBoundingClientRect().height,
      radius: css.borderRadius,
      fullRadius: css.getPropertyValue("--echo-radius-full").trim(),
      weight: css.fontWeight,
      padding: css.paddingInline,
      icons: [...button.querySelectorAll("svg")].map(icon => icon.getAttribute("aria-hidden")),
    };
  });
  const label = await action.textContent();
  assertPrimaryAction({ background, color }, { theme, label, management: true });
  assert.deepEqual(geometry, {
    height: Math.max(36, font * 2.25),
    radius: fullRadius,
    weight: "550",
    padding: "12px",
    icons: add ? ["true"] : [],
  }, `Shared toolbar action style for ${label}`);
}

async function openProject(page, projectId) {
  await page.evaluate(async (id) => {
    const { useProjectsStore } = await import("/src/stores/projects-store.ts");
    useProjectsStore.getState().setActiveProjectId(id, false, "overview");
  }, projectId);
  await page.locator(".project-surface-heading").waitFor();
}

console.log(`Management page screenshots: ${output}`);
try {
  for (const [width, height, theme, collapsed, font, platform] of (process.argv.includes("--navigation-only") ? [] : [
    [1440, 900, "light", false, 16, "mac"],
    [1440, 900, "light", true, 16, "mac"],
    [1440, 900, "light", false, 16, "other"],
    [1440, 900, "light", true, 16, "other"],
    [1100, 760, "dark", false, 16, "mac"],
    [768, 720, "light", true, 22, "mac"],
    [390, 680, "dark", true, 16, "mac"],
    [768, 720, "light", true, 22, "other"],
  ])) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultNavigationTimeout(60_000);
    await page.addInitScript(useReviewPlatform);
    page.on("pageerror", (error) => errors.push(error.message));
    for (const surface of surfaces) {
      await page.goto(
        `${baseUrl}/__ui-review?surface=${surface}&platform=${platform}&windowChrome=1&theme=${theme}&collapsed=${collapsed ? 1 : 0}&extensionState=populated${surface === "projects" ? "&collectionAudit=1" : ""}`,
      );
      const toolbar = page.locator(".app__main .management-toolbar");
      await toolbar.waitFor();
      if (pageTitles[surface]) {
        await toolbar.getByRole("heading", { name: pageTitles[surface], exact: true, level: 1 }).waitFor();
      }
      if (!collapsed && ["management-knowledge", "management-schedules"].includes(surface)) {
        await page.getByRole("button", { name: "更多", exact: true }).getByText(pageTitles[surface], { exact: true }).waitFor();
      }
      if (headerActions[surface]) await toolbar.locator(headerActions[surface]).waitFor();
      await page.addStyleTag({
        content: `html { font-size: ${font}px !important; }`,
      });
      await page.waitForTimeout(250);
      if (creationActions[surface]) {
        await checkPrimaryAction(toolbar.getByRole("button", { name: creationActions[surface], exact: true }), theme, font, true);
      }
      const geometry = await toolbar.evaluate((heading, actionSelector) => {
        const bounds = (selector) => {
          const rect = document.querySelector(selector)?.getBoundingClientRect();
          return rect && { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
        };
        const main = document
          .querySelector(".app__main")
          .getBoundingClientRect();
        const header = heading.getBoundingClientRect();
        const style = getComputedStyle(heading);
        const title = heading.querySelector(".management-toolbar__title, .panel-navigation__links > button[aria-current='page']");
        const action = actionSelector && heading.querySelector(actionSelector)?.getBoundingClientRect();
        const navigation = [
          ...document.querySelectorAll(".window-sidebar-navigation"),
        ].filter((element) => element.getBoundingClientRect().width > 0);
        const overflow = [...document.querySelectorAll(".app__main *")]
          .filter((element) => {
            if (
              element.closest('[hidden], [aria-hidden="true"]') ||
              !element.checkVisibility() ||
              element.closest(".management-toolbar nav .panel-navigation__links")
            )
              return false;
            const rect = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              style.position !== "fixed" &&
              (rect.left < main.left - 2 || rect.right > main.right + 2)
            );
          })
          .map((element) => element.className)
          .slice(0, 6);
        return {
          header: { className: heading.className, padding: style.padding, minHeight: parseFloat(style.minHeight) },
          sidebar: bounds(".sidebar"),
          mainLeft: main.left,
          offset: header.top - main.top,
          headerTop: header.top,
          headerLeft: header.left,
          headerHeight: header.height,
          headerLeftGap: header.left - main.left,
          headerRightGap: main.right - header.right,
          gutter: parseFloat(style.getPropertyValue("--echo-page-gutter")),
          title: title ? {
            inset: title.getBoundingClientRect().left - header.left,
            font: parseFloat(getComputedStyle(title).fontSize),
            center: title.getBoundingClientRect().top + title.getBoundingClientRect().height / 2 - header.top,
          } : null,
          action: action ? { inset: header.right - action.right, center: action.top + action.height / 2 - header.top } : null,
          caption: bounds(".titlebar--windows"),
          headerSearch: heading.querySelectorAll("input").length,
          mainPadding: parseFloat(getComputedStyle(document.querySelector(".app__main")).paddingBlockStart),
          navigation: navigation.length,
          overflow,
          blankHeader: !!document.querySelector(".main-page-controls"),
          navigationLeft: navigation[0]?.getBoundingClientRect().left,
          navigationRight: navigation[0]?.getBoundingClientRect().right,
          scheduleTabs: bounds(".atm-tabs"),
          windowToggle: (() => {
            const { x, y, width, height } = document.querySelector(".window-sidebar-toggle").getBoundingClientRect();
            return { x, y, width, height };
          })(),
        };
      }, headerActions[surface]);
      assert(!geometry.blankHeader, `${surface}: empty window header remains`);
      assert.equal(geometry.mainPadding, 0, `${surface}: sidebar collapse changes the top inset`);
      assert.equal(geometry.offset, 0, `${surface}: toolbar follows the platform window chrome`);
      assert(Math.abs(geometry.headerLeftGap) <= 1 && Math.abs(geometry.headerRightGap) <= 1, `${surface}: toolbar must span the main column`);
      assert.equal(
        geometry.navigation,
        1,
        `${surface}: window controls must appear once`,
      );
      const toggleY = platform === "mac" ? 50 : 42;
      const compactWidth = platform === "mac" ? 88 : 56;
      const toggleX = collapsed ? (compactWidth - 32) / 2 : 12;
      assert.deepEqual(geometry.windowToggle, { x: toggleX, y: toggleY, width: 32, height: 32 }, `${surface}: window toggle position`);
      if (platform === "other") {
        assert.deepEqual(geometry.caption, { left: 0, top: 0, right: width, bottom: 32 }, `${surface}: separate full-width Windows title bar`);
        assert(geometry.headerTop >= geometry.caption.bottom, `${surface}: page content clears the Windows title bar`);
      }
      if (collapsed) {
        assert(Math.abs(geometry.sidebar.right - compactWidth) <= 1, `${surface}: sidebar uses the platform rail width`);
        assert(Math.abs(geometry.mainLeft - geometry.sidebar.right) <= 1, `${surface}: main pane must touch the rail edge`);
        assert(geometry.headerLeft >= geometry.navigationRight - 1, `${surface}: page content overlaps window controls`);
      }
      if (geometry.title) {
        assert.equal(geometry.title.inset, geometry.gutter, `${surface}: the title uses the shared left gutter`);
        assert.equal(geometry.title.font, 1.125 * font, `${surface}: the title uses the shared font size`);
        if (geometry.headerHeight === geometry.header.minHeight)
          assert(Math.abs(geometry.title.center - geometry.headerHeight / 2) <= 1, `${surface}: title aligns to the shared centerline`);
      }
      if (surface !== "management-experts" || width >= 1100)
        assert.equal(geometry.headerHeight, geometry.header.minHeight, `${surface}: one shared title row`);
      if (geometry.action) {
        assert(Math.abs(geometry.action.inset - geometry.gutter) <= 1, `${surface}: action uses the shared right gutter`);
        if (geometry.headerHeight === geometry.header.minHeight)
          assert(Math.abs(geometry.action.center - geometry.headerHeight / 2) <= 1, `${surface}: action aligns to the shared centerline`);
      }
      if (geometry.scheduleTabs)
        assert(geometry.scheduleTabs.top >= geometry.headerTop + geometry.headerHeight, "Schedule tabs belong with the list controls");
      assert.deepEqual(
        geometry.overflow,
        [],
        `${surface} ${width}: horizontal overflow`,
      );
      if (surface === "projects") {
        await page.locator(".project-management__hint").waitFor();
        await assertProjectAlignment(page);
      }
      layouts.push({ surface, width, theme, font, platform, collapsed, ...geometry });
      writeFileSync(join(output, "layouts.json"), JSON.stringify(layouts, null, 2));
      await page.screenshot({
        path: join(output, `${surface}-${width}-${theme}-${platform}-${collapsed ? "closed" : "open"}.png`),
      });
    }
    await page.close();
  }
  if (!process.argv.includes("--navigation-only")) {
    for (const theme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      page.on("pageerror", error => errors.push(error.message));
      try {
        if (surfaces.includes("management-experts")) {
          await page.goto(`${baseUrl}/__ui-review?surface=capabilities&theme=${theme}&extensionState=populated`);
          for (const [tab, name, add] of [["技能", "添加技能", true], ["连接器", "编辑配置", false]]) {
            await page.getByRole("button", { name: tab, exact: true }).click();
            await checkPrimaryAction(page.getByRole("button", { name, exact: true }), theme, 16, add);
          }
        }
        if (surfaces.includes("organization-shell")) {
          await page.goto(`${baseUrl}/__ui-review?surface=organization-shell&theme=${theme}&orgState=many&orgExperts=1`);
          const toolbar = page.locator(".org-workspace__page-header");
          const tabs = page.getByRole("navigation", { name: "组织功能" });
          for (const [tab, name] of [["Skill", "新增 Skill"]]) {
            await tabs.getByRole("button", { name: tab, exact: true }).click();
            await checkPrimaryAction(toolbar.getByRole("button", { name, exact: true }), theme, 16, true);
          }
          await tabs.getByRole("button", { name: "专家", exact: true }).click();
          await checkPrimaryAction(toolbar.getByRole("button", { name: "发布专家", exact: true }), theme, 16, false);
          await tabs.getByRole("button", { name: "文档", exact: true }).click();
          const upload = toolbar.getByRole("button", { name: "上传文档", exact: true });
          const more = toolbar.getByRole("button", { name: "更多上传方式", exact: true });
          const split = await toolbar.locator(".org-upload-button").evaluate(group => [...group.querySelectorAll("button")].map(button => {
            const style = getComputedStyle(button);
            const { x, y, right, height } = button.getBoundingClientRect();
            return { background: style.backgroundColor, color: style.color, radius: style.borderRadius, x, y, right, height };
          }));
          split.forEach((button, index) => assertPrimaryAction(button, {
            theme, label: index === 0 ? "上传文档" : "更多上传方式", management: true,
          }));
          assert.deepEqual(split.map(button => button.radius), ["8px 0px 0px 8px", "0px 8px 8px 0px"]);
          assert.deepEqual([split[0].right, split[0].y, split[0].height], [split[1].x, split[1].y, split[1].height]);
          await upload.hover();
          const hovered = await upload.evaluate(async button => {
            const style = getComputedStyle(button);
            await Promise.allSettled(button.getAnimations().map(animation => animation.finished));
            return { background: style.backgroundColor, color: style.color };
          });
          assertPrimaryAction(hovered, { theme, state: "hover", label: "上传文档", management: true });
          await more.press("ArrowDown");
          await page.getByRole("menuitem", { name: "上传文件夹", exact: true }).waitFor();
          await page.keyboard.press("Escape");
          assert.equal(await more.evaluate(button => button === document.activeElement), true);
        }
      } finally { await page.close(); }
    }
  }
  const navigationPage = await browser.newPage({ viewport: { width: 768, height: 760 } });
  await navigationPage.addInitScript(useReviewPlatform);
  navigationPage.setDefaultNavigationTimeout(60_000);
  navigationPage.on("pageerror", error => errors.push(error.message));
  for (const surface of surfaces) {
    await navigationPage.goto(`${baseUrl}/__ui-review?surface=${surface}&platform=mac&collapsed=1${surface === "projects" ? "&collectionAudit=1" : ""}`);
    await navigationPage.getByRole("button", { name: "展开侧边栏", exact: true }).waitFor();
    const toggle = navigationPage.locator(".window-sidebar-toggle");
    const before = await toggle.boundingBox();
    const rail = await navigationPage.locator(".sidebar").boundingBox();
    assert.equal(before.x + before.width / 2, rail.x + rail.width / 2, `${surface}: collapsed toggle must be centered`);
    const original = await toggle.elementHandle();
    await navigationPage.getByRole("button", { name: "展开侧边栏", exact: true }).click();
    await navigationPage.locator(".app__body:not(.app__body--collapsed)").waitFor();
    assert.equal(await navigationPage.locator(".page-toolbar__navigation").count(), 0, `${surface}: duplicate controls after expanding sidebar`);
    assert.deepEqual(await toggle.boundingBox(), { ...before, x: 12 }, `${surface}: expanding restores the original toggle inset`);
    assert.ok(await toggle.evaluate((element, original) => element === original, original), `${surface}: toggle replaced while expanding`);
    await original.dispose();
    if (surface === "projects") {
      await navigationPage.getByRole("heading", { name: "项目", exact: true }).waitFor();
      await assertProjectAlignment(navigationPage);
      assert.equal(await navigationPage.getByText(/^\d+\s*个模板$/).count(), 0);
      assert.equal(await navigationPage.locator(".template-grid > button").count(), 0);
      assert.equal(await navigationPage.getByRole("textbox", { name: "搜索项目", exact: true }).count(), 0);
      assert.equal(await navigationPage.getByRole("button", { name: /^(列表视图|卡片视图)$/ }).count(), 0);
      await openProject(navigationPage, "collection-project-0");
      await navigationPage.getByRole("heading", { name: "产品需求全流程", exact: true }).waitFor();
      const verifyLegacyParticipants = async () => {
        await navigationPage.locator(".project-surface-heading").getByRole("button", { name: /更多操作$/ }).click();
        await navigationPage.getByRole("menuitem", { name: "项目设置", exact: true }).click();
        const settings = navigationPage.getByRole("dialog", { name: "项目设置", exact: true });
        await settings.getByText("高级选项", { exact: true }).click();
        await settings.locator("summary").filter({ hasText: "历史记录" }).click();
        await settings.getByText("发布负责人 · 林", { exact: true }).waitFor();
        await settings.getByRole("button", { name: "关闭项目设置", exact: true }).click();
      };
      await verifyLegacyParticipants();
      const projectHeading = navigationPage.locator(".project-surface-heading");
      const expandedHeading = await projectHeading.boundingBox();
      await toggle.click();
      await navigationPage.locator(".app__body--collapsed").waitFor();
      const heading = await projectHeading.boundingBox();
      const composer = await navigationPage.locator(".project-home-content .echo-composer").boundingBox();
      const rail = await navigationPage.locator(".sidebar").boundingBox();
      assert.equal(await navigationPage.locator(".pd-page > .page-toolbar").count(), 0);
      assert.ok(Math.abs(heading.x - rail.width) <= 1, "Project details must sit next to the collapsed sidebar");
      assert.equal(heading.y, expandedHeading.y, "Project heading moves vertically while collapsing");
      assert(composer.y >= heading.y + heading.height, "The project composer must follow its heading");
      await verifyLegacyParticipants();
      await projectHeading.getByRole("button", { name: "返回项目列表", exact: true }).click();
      await navigationPage.getByRole("heading", { name: "项目", exact: true }).waitFor();
    }
  }
  for (const platform of ["mac", "other"]) for (const width of [1280, 768]) for (const surface of ["collapsed-project", "collapsed-capabilities"]) {
    await navigationPage.setViewportSize({ width, height: 760 });
    const isProject = surface === "collapsed-project";
    await navigationPage.goto(`${baseUrl}/__ui-review?surface=${surface}&platform=${platform}&windowChrome=1`);
    const navigation = navigationPage.locator(isProject ? ".window-sidebar-navigation" : ".page-toolbar__navigation");
    await navigation.waitFor();
    if (isProject) await navigationPage.locator(".app__body--collapsed").waitFor();
    assert.equal(await navigation.count(), 1);
    const bounds = await navigation.boundingBox();
    assert(bounds.x >= (platform === "mac" && !isProject ? 84 : 12), `${surface}: native window controls overlap navigation`);
    const title = await navigationPage.locator(isProject ? ".project-surface-heading__back" : ".panel-navigation__links").boundingBox();
    assert(title.x >= bounds.x + bounds.width - 1 || title.y >= bounds.y + bounds.height - 1, `${surface}: title overlaps navigation`);
  }
  await navigationPage.goto(`${baseUrl}/__ui-review?surface=organization-shell&orgError=1`);
  await navigationPage.getByRole("alert").waitFor();
  assert.match(await navigationPage.getByRole("alert").innerText(), /暂时无法连接组织服务/);
  assert.equal(await navigationPage.getByLabel("组织知识概况").count(), 0, "Load failure must not look like zero resources");
  await navigationPage.getByRole("button", { name: "重试", exact: true }).click();
  await navigationPage.locator(".org-resource-results").waitFor();
  assert.equal(await navigationPage.getByRole("alert").count(), 0);
  for (const [capability, label] of [
    ["unavailable", "组织知识暂不可用"],
    ["no-scope", "暂无团队或组织共享权限"],
  ]) {
    await navigationPage.setViewportSize({ width: 1024, height: 680 });
    await navigationPage.goto(`${baseUrl}/__ui-review?surface=organization-shell&platform=mac&orgCapability=${capability}`);
    await navigationPage.getByRole("navigation", { name: "组织功能" }).getByRole("button", { name: /^文档/ }).click();
    const account = navigationPage.getByRole("button", { name: /^组织账号：/ });
    assert(await account.getByRole("img", { name: label, exact: true }).isVisible());
    await account.click();
    const status = navigationPage.getByRole("menu", { name: "组织账号", exact: true }).getByText(label, { exact: true });
    assert.ok(await status.evaluate(element => {
      const box = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }), "Organization account menu must expose the capability status on resource tabs");
  }
  await navigationPage.goto(`${baseUrl}/__ui-review?surface=management-schedules&platform=mac&background=off`);
  const backgroundNotice = navigationPage.getByRole("status", { name: "定时任务后台运行", exact: true });
  await backgroundNotice.getByText(/关闭主窗口会停止本机定时任务/).waitFor();
  await navigationPage.getByRole("button", { name: "编辑定时任务「每日 AI 新闻推送」", exact: true }).click();
  const editor = navigationPage.getByRole("dialog", { name: "编辑定时任务", exact: true });
  const draftName = editor.getByRole("textbox", { name: "名称", exact: true });
  await draftName.fill("保留未保存的计划名称");
  await editor.getByRole("button", { name: "后台运行设置", exact: true }).click();
  const settings = navigationPage.getByRole("dialog", { name: "设置", exact: true });
  const toggleBackground = settings.getByRole("switch", { name: "关闭窗口后继续运行", exact: true });
  await settings.getByText(/关闭窗口会停止任务和调度/).waitFor();
  assert.equal(await toggleBackground.isChecked(), false);
  await toggleBackground.press("Space");
  await settings.getByText("已保存。关闭窗口后继续运行。", { exact: true }).waitFor();
  await backgroundNotice.waitFor({ state: "hidden" });
  await settings.getByRole("button", { name: "关闭设置", exact: true }).click();
  await settings.waitFor({ state: "hidden" });
  assert.equal(await draftName.inputValue(), "保留未保存的计划名称");
  assert.ok(await draftName.evaluate(element => element === document.activeElement), "Return to the draft after its background warning resolves");
  await navigationPage.close();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ output, layouts: layouts.length, navigationLayouts: 8, flows: ["expand-sidebar-on-management-pages", "collapse-sidebar-in-project-detail", "organization-load-failure/retry", "organization-capability-status", "background-settings-preserve-draft"] }));
} finally {
  await browser.close();
  await server.close();
}
