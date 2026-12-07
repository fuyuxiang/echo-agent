import assert from "node:assert/strict";
import { createUiReviewServer, reviewChromium } from "./ui-review-runtime.mjs";

const pages = [
  ["home", {}, [[".home__title", [32, 24]]]],
  ["conversation", {}, [[".main-topbar__title", 18], [".msg__bubble", 15], [".msg--assistant .markdown-body p", 15]]],
  ["projects", {}, [[".management-toolbar__title", 18], [".project-template-intro", 14], [".resource-template__title", 14],
    [".resource-template__description", 13], [".project-template-use", 12]]],
  ["project-detail", {}, [[".project-surface-heading h1", 18], [".project-surface-heading p", 12]]],
  ["management-schedules", {}, [[".management-toolbar__title", 18], [".atm-task-card__title", 14],
    [".atm-task-card__prompt", 13], [".atm-task-card__details", 12]]],
  ["management-knowledge", {}, [[".management-toolbar__title", 18]]],
  ["management-meetings", {}, [[".management-toolbar__title", 18], [".meeting-library__heading", 16]]],
  ["organization-shell", { orgState: "many" }, [[".management-toolbar__title", 18], [".org-workspace__welcome h3", 16], [".org-workspace__welcome p", 14]]],
  ["capabilities", { label: "技能" }, [[".resource-row__title", 14], [".resource-row__description", 13], [".resource-row__meta", 12]]],
  ["capabilities", { label: "插件" }, [[".resource-row__title", 14], [".resource-row__description", 13], [".resource-row__meta", 12]]],
  ["assistant", {}, [[".settings-section__title", 24], [".settings-section__desc", 14], [".settings-group__title", 16]]],
  ["help", {}, [[".settings-section__title", 24], [".help-settings__product h3", 16], [".help-settings__product > span", 12]]],
];

const settingsText = [[".settings-section__title", 24], [".settings-section__desc", 14],
  [".settings-group__title", 16], ['[data-setting-id="font-size"] .settings-row__description', 12]];
const server = await createUiReviewServer(0);
const origin = `http://127.0.0.1:${server.httpServer.address().port}`;

function fixtureUrl(surface, state, query = {}) {
  return `${origin}/__ui-review?${new URLSearchParams({ surface, ...state, ...query, typography: "1",
    platform: "mac", collectionAudit: "1", extensionState: "populated" })}`;
}

async function checkText(page, label, text, scale, compact) {
  for (const [selector, size] of text) {
    const element = page.locator(selector).filter({ visible: true }).first();
    await element.waitFor();
    const actual = await element.evaluate(node => parseFloat(getComputedStyle(node).fontSize));
    const expected = (Array.isArray(size) ? size[Number(compact)] : size) * scale / 13;
    assert(Math.abs(actual - expected) < 0.02, `${label} ${selector} at ${scale}: expected ${expected}px, got ${actual}px`);
  }
}

async function checkUsageTrend(page, state) {
  await page.evaluate(() => {
    const now = new Date();
    const records = Array.from({ length: 14 }, (_, index) => {
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - index, 12);
      const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
      return { date, modelId: "review/usage", promptTokens: 9_999_999_999, completionTokens: 1, ts: day.getTime() };
    });
    localStorage.setItem("echoagent.usage", JSON.stringify(records));
  });
  await page.goto(fixtureUrl("usage", state), { waitUntil: "domcontentloaded" });
  const trend = page.getByRole("region", { name: "近 14 天 Token 趋势", exact: true });
  await trend.getByText("10000M", { exact: true }).first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  const labels = trend.locator(".quota-panel__trend-value, .quota-panel__trend-label");
  assert.equal(await labels.count(), 28);
  const clipped = await labels.evaluateAll(elements => elements.flatMap(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect();
    const cell = element.closest(".quota-panel__trend-item").getBoundingClientRect();
    return text.left < cell.left - 0.5 || text.right > cell.right + 0.5 ? [element.textContent] : [];
  }));
  assert.deepEqual(clipped, [], "All trend counts and dates fit within their columns");
  assert.ok(await trend.evaluate(element => element.scrollWidth > element.clientWidth), "The chart scrolls within the settings page");
  assert.ok(await trend.evaluate(element => element.closest(".settings-modal__page").scrollLeft === 0));
  await trend.focus();
  assert.ok(await trend.evaluate(element => element === document.activeElement), "The trend can receive keyboard focus");
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.querySelector(".quota-panel__trend")?.scrollLeft > 0);
  assert.ok(await trend.evaluate(element => element.closest(".settings-modal__page").scrollLeft === 0), "Keyboard scrolling stays inside the chart");
}

let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  for (const [width, theme, compact] of [[1440, "light", false], [768, "dark", true]]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    try {
      const state = { theme, collapsed: compact ? "1" : "0" };
      const settings = await context.newPage();
      settings.setDefaultTimeout(20000);
      settings.setDefaultNavigationTimeout(60000);
      await settings.goto(fixtureUrl("general", state), { waitUntil: "domcontentloaded" });
      const slider = settings.getByRole("slider", { name: "字体大小" });
      await slider.waitFor();
      const page = await context.newPage();
      page.setDefaultTimeout(20000);
      page.setDefaultNavigationTimeout(60000);
      for (const [size, key] of [[13, null], [11, "Home"], [18, "End"]]) {
        if (key) await slider.press(key);
        await settings.waitForFunction(size => localStorage.getItem("echoagent.fontSize") === String(size), size);
        await checkText(settings, "settings", settingsText, size, compact);
      }
      for (const [surface, query, text] of pages) {
        await page.goto(fixtureUrl(surface === "project-detail" ? "projects" : surface, state, query), { waitUntil: "domcontentloaded" });
        if (surface === "project-detail") {
          await page.locator(".management-toolbar__title").waitFor();
          await page.evaluate(async () => {
            const { useProjectsStore } = await import("/src/stores/projects-store.ts");
            useProjectsStore.getState().setActiveProjectId("collection-project-0", false, "conversation");
          });
        }
        if (surface === "organization-shell") {
          await page.getByRole("button", { name: "概览", exact: true }).click();
        }
        const label = query.label ?? surface;
        await checkText(page, label, text, 18, compact);
        for (const size of [11, 13]) {
          await page.evaluate(async size => {
            const { applyFontSize } = await import("/src/lib/font-size.ts");
            applyFontSize(size);
          }, size);
          await checkText(page, label, text, size, compact);
        }
      }
      if (compact) await checkUsageTrend(page, state);
      await settings.getByRole("button", { name: "重置", exact: true }).click();
      await settings.waitForFunction(() => localStorage.getItem("echoagent.fontSize") === "13");
      await settings.reload({ waitUntil: "domcontentloaded" });
      assert.equal(await slider.inputValue(), "13");
      await checkText(settings, "settings after reload", settingsText, 13, compact);
      console.log(`Typography passed: ${width}px, ${theme}, reading sizes 11/13/18, ${pages.length + 1} views`);
    } finally {
      await context.close();
    }
  }

  const context = await browser.newContext({ viewport: { width: 1024, height: 680 } });
  try {
    await context.addInitScript(() => localStorage.setItem("echoagent.fontSize", "18"));
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.setDefaultNavigationTimeout(60000);
    const state = { theme: "dark", collapsed: "0" };
    await page.goto(fixtureUrl("management-schedules", state), { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "收起侧边栏", exact: true }).waitFor();
    await page.locator(".sidebar__content").waitFor();
    await checkText(page, "minimum window", [[".management-toolbar__title", 18]], 18, false);
    const create = page.getByRole("button", { name: "新建定时任务", exact: true });
    await create.click({ trial: true });
    await create.focus();
    assert.ok(await create.evaluate(element => element === document.activeElement));
    await page.keyboard.press("Enter");
    const editor = page.getByRole("dialog", { name: "新建定时任务", exact: true });
    const name = editor.getByRole("textbox", { name: "名称", exact: true });
    await name.fill("最小窗口排版验收");
    assert.equal(await name.inputValue(), "最小窗口排版验收");
    await checkUsageTrend(page, state);
    console.log("Typography passed: 1024×680, dark, size 18, expanded sidebar, keyboard task creation and scrollable trend");
  } finally {
    await context.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
