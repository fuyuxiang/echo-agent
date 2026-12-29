import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";
import { validateExtensionLayouts } from "./validate-extension-layout.mjs";
import { validateConnectorViews } from "./validate-connector-views.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-resource-collections-")));
const server = await createUiReviewServer(0);
const base = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review`;
const evidence = [];
const errors = [];
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  const page = await browser.newPage();
  // Repeated fixture reloads can stall on cached Vite modules. Keep persisted view preferences intact.
  const network = await page.context().newCDPSession(page);
  await network.send("Network.enable");
  await network.send("Network.setCacheDisabled", { cacheDisabled: true });
  page.setDefaultNavigationTimeout(60000);
  page.on("pageerror", error => errors.push(error.message));
  // Only clipped descriptions need an expander; it must work with a keyboard
  // and keep both the full text and controls usable as the available width changes.
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${base}?surface=capabilities&label=${encodeURIComponent("插件")}&extensionState=populated&pluginDescriptions=1&theme=${theme}`);
    await page.getByRole("button", { name: "列表视图", exact: true }).click();
    const rows = page.locator(".resource-list > .resource-row");
    const long = rows.nth(0), short = rows.nth(1), responsive = rows.nth(2);
    const expand = long.getByRole("button", { name: "展开插件「需求评审 01」的说明", exact: true });
    await expand.waitFor();
    assert.equal(await short.locator(".resource-description__toggle").count(), 0, "short descriptions need no extra control");
    assert.equal(await responsive.locator(".resource-description__toggle").count(), 0, "wide preview fits without an expander");
    const text = long.locator(".resource-description__text");
    const collapsedHeight = await text.evaluate(element => element.clientHeight);
    assert(await text.evaluate(element => element.scrollHeight > element.clientHeight + 1), "long preview is initially compact");
    assert.equal(await expand.getAttribute("aria-controls"), await text.getAttribute("id"));
    await expand.focus();
    await page.keyboard.press("Space");
    const collapse = long.getByRole("button", { name: "收起插件「需求评审 01」的说明", exact: true });
    assert.equal(await collapse.getAttribute("aria-expanded"), "true");
    assert(await text.evaluate(element => element.clientHeight >= element.scrollHeight - 1), "expanded description exposes every line");
    assert((await text.evaluate(element => element.clientHeight)) > collapsedHeight);
    assert(await long.evaluate(row => {
      const top = row.getBoundingClientRect().top;
      return row.querySelector(".resource-icon").getBoundingClientRect().top < top + 40
        && row.querySelector(".resource-row__actions").getBoundingClientRect().top < top + 40;
    }), "long descriptions keep the icon and actions beside the heading");
    await page.screenshot({ path: join(output, `plugin-description-expanded-wide-${theme}.png`) });
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    assert.equal(await collapse.getAttribute("aria-expanded"), "true", "refreshing unchanged text preserves reading position");
    await collapse.focus();
    await page.keyboard.press("Enter");
    assert.equal(await expand.getAttribute("aria-expanded"), "false");
    assert(await expand.evaluate(element => element === document.activeElement), "collapse retains keyboard focus");

    await page.setViewportSize({ width: 350, height: 900 });
    await page.evaluate(() => { document.documentElement.style.fontSize = "22px"; });
    const responsiveToggle = responsive.locator(".resource-description__toggle");
    await responsiveToggle.waitFor();
    assert.equal(await short.locator(".resource-description__toggle").count(), 0);
    await expand.click();
    assert(await text.evaluate(element => element.clientHeight >= element.scrollHeight - 1), "narrow large-text description is fully readable");
    assert(await long.evaluate(element => element.scrollWidth <= element.clientWidth + 1), "expanded text does not overflow its row");
    assert(await page.evaluate(() => document.querySelector(".capability-page").scrollWidth <= document.querySelector(".capability-page").clientWidth + 1), "expanded description stays inside the page");
    await page.screenshot({ path: join(output, `plugin-description-expanded-${theme}.png`) });
    await responsiveToggle.click();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(() => { document.documentElement.style.fontSize = "16px"; });
    // Let ResizeObserver process the new line height and available width.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await responsiveToggle.focus();
    await page.keyboard.press("Enter");
    assert.equal(await responsiveToggle.count(), 0, "expander becomes unnecessary when the entire description fits");
    assert(await responsive.locator(".resource-description__text").evaluate(element => element === document.activeElement), "removing an unnecessary toggle keeps focus at its text");
  }
  const extensionLayouts = await validateExtensionLayouts(page, base, output);
  const connectorViews = await validateConnectorViews(browser, base, output);
  const surfaces = [
    ["capabilities", "专家·技能·连接器", "grid"],
    ["capabilities", "技能", "grid"],
    ["capabilities", "连接器", "grid"], ["capabilities", "插件", "grid"],
    ["management-schedules", "定时任务", "grid"],
  ];
  for (const [width, font, theme, collapsed] of [[1280, 16, "light", 1], [1280, 16, "dark", 0], [1024, 22, "dark", 1], [768, 22, "light", 1], [390, 16, "light", 1], [350, 22, "dark", 1]]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [surface, label, layout] of surfaces) {
      const url = `${base}?surface=${surface}&label=${encodeURIComponent(label)}&collapsed=${collapsed}&collectionAudit=1&extensionState=populated&theme=${theme}`;
      await page.goto(url);
      await page.locator(".resource-list .resource-row").first().waitFor();
      await page.evaluate(font => { document.documentElement.style.fontSize = `${font}px`; }, font);
      const fixedView = label === "连接器" ? "list" : ["专家·技能·连接器", "技能"].includes(label) ? "cards" : undefined;
      for (const view of fixedView ? [fixedView] : ["cards", "list"]) {
        const toggle = page.getByRole("button", { name: view === "cards" ? "卡片视图" : "列表视图", exact: true });
        if (fixedView) assert.equal(await page.locator('.resource-view').count(), 0, "Approved directories do not expose a view switch");
        else {
          await toggle.focus();
          await page.keyboard.press("Enter");
          assert(await toggle.evaluate(el => el === document.activeElement), "changing views retains keyboard focus");
        }
        const geometry = await page.locator(".resource-list").first().evaluate(list => {
          const bounds = list.getBoundingClientRect();
          const rows = [...list.querySelectorAll(":scope > .resource-row")].map(row => {
            const box = row.getBoundingClientRect();
            const actions = row.querySelector(".resource-row__actions");
            const actionBox = actions?.getBoundingClientRect();
            const mainBox = row.querySelector(".resource-row__main,.plugins-panel__item-content,.mcp-item-main,.atm-task-card__body")?.getBoundingClientRect();
            return {
              left: box.left, right: box.right, top: box.top, bottom: box.bottom,
              overflow: row.scrollWidth > row.clientWidth + 1,
              actionsFit: !actionBox || actionBox.left >= box.left && actionBox.right <= box.right + 1,
              actionsOverlap: !!(actionBox && mainBox && actionBox.width && mainBox.right > actionBox.left + 1 && mainBox.bottom > actionBox.top + 1 && mainBox.top < actionBox.bottom - 1),
            };
          });
          return { left: bounds.left, right: bounds.right, columns: getComputedStyle(list).gridTemplateColumns.split(" ").length,
            width: bounds.width, overflow: document.documentElement.scrollWidth > innerWidth + 1 || list.scrollWidth > list.clientWidth + 1, rows };
        });
        const context = `${label}/${view}/${width}/${font}/${theme}`;
        assert(!geometry.overflow, `${context}: collection overflow`);
        assert.equal(geometry.rows.length, 3, `${context}: preserve every resource`);
        for (const [index, row] of geometry.rows.entries()) {
          assert(!row.overflow && row.actionsFit && !row.actionsOverlap, `${context}: controls overlap or overflow: ${JSON.stringify(row)}`);
          assert(row.left >= geometry.left - 1 && row.right <= geometry.right + 1, `${context}: card stays inside collection`);
          for (const other of geometry.rows.slice(0, index)) assert(row.left >= other.right - 1 || row.right <= other.left + 1 || row.top >= other.bottom - 1, `${context}: cards overlap`);
          if (view === "list" || layout === "compact") assert(Math.abs(row.left - geometry.left) <= 1 && Math.abs(row.right - geometry.right) <= 1, `${context}: operational rows fill width`);
        }
        if (view === "cards" && layout === "grid" && geometry.width >= 40 * font) assert(geometry.columns >= 2, `${context}: available space produces a grid`);
        evidence.push({ surface, label, view, width, font, theme, ...geometry });
        await page.screenshot({ path: join(output, `resources-${label}-${view}-${width}-${font}-${theme}.png`) });
      }
      await page.reload();
      await page.locator(`.resource-list[data-view="${fixedView ?? "list"}"]`).waitFor();
      if (!fixedView) {
        await page.getByRole("button", { name: "卡片视图", exact: true }).click();
        await page.reload();
        await page.locator('.resource-list[data-view="cards"]').waitFor();
      }
      if (label === "专家·技能·连接器") assert.equal(await page.locator(".colleague-avatar-dot,.colleague-card-status-pill").count(), 0, "expert definitions have no invented live status");
      if (label === "连接器") assert.equal(await page.locator(".mcp-item-wrap").filter({ hasText: "0 个工具" }).count(), 0, "unloaded connectors do not imply tool discovery failure");
      if (label === "定时任务") assert.equal(await page.getByRole("listitem", { name: "定时任务 每周交付报告", exact: true }).locator(".atm-task-card__next").count(), 0, "paused tasks have no next execution promise");
    }
  }
  // The expert directory uses profile cards. Only automation uses TemplateCard.
  const templates = [];
  for (const surface of ["management-experts", "automation-templates"]) {
    const experts = surface === "management-experts";
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${base}?surface=${surface}&collapsed=1${experts ? "&extensionState=populated" : ""}`);
    const cards = page.locator(experts ? ".capability-expert-results > .resource-row" : ".resource-template");
    await cards.first().waitFor();
    if (experts) {
      assert.equal(await cards.count(), 3);
      assert.equal(await cards.locator('[aria-haspopup="menu"]').count(), 0);
      assert.equal(await cards.getByRole("button", { name: /编辑|删除|创建副本|卸载/ }).count(), 0);
    } else {
      const styles = await cards.evaluateAll(items => items.map(card => {
        const s = getComputedStyle(card);
        return { padding: s.padding, radius: s.borderRadius, shadow: s.boxShadow, title: getComputedStyle(card.querySelector(".resource-template__title")).fontSize, icon: card.querySelector(".resource-icon").getBoundingClientRect().width };
      }));
      for (const style of styles.slice(1)) assert.deepEqual(style, styles[0], "Automation templates share a presentation");
      templates.push({ surface, ...styles[0] });
    }
    await page.screenshot({ path: join(output, `templates-${surface}.png`) });
    for (const width of [390, 768]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => { document.documentElement.style.fontSize = "22px"; });
      assert(await cards.evaluateAll(items => items.every(card => card.scrollWidth <= card.clientWidth + 1)), `${surface}/${width}: card overflow with large text`);
    }
    if (experts) {
      await cards.first().getByRole("button", { name: /查看专家.*详情/ }).click();
      const detail = page.getByRole("dialog");
      await detail.getByRole("button", { name: "编辑", exact: true }).waitFor();
      await detail.getByRole("button", { name: "删除专家", exact: true }).waitFor();
    }
  }
  assert.deepEqual(errors, []);
  writeFileSync(join(output, "layouts.json"), JSON.stringify({ extensionLayouts, connectorViews, resources: evidence, templates }, null, 2));
  console.log(JSON.stringify({ output, extensionLayouts, connectorLayouts: connectorViews.length, collectionLayouts: evidence.length, templateTypes: templates.length, errors }));
} finally {
  await browser?.close();
  await server.close();
}
