import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-focus-")));
const server = await createUiReviewServer(0, { fixture: "/scripts/fixtures/focus-review.tsx" });
const evidence = [];
let browser;
const inspect = locator => locator.evaluate(element => {
  const style = getComputedStyle(element);
  return { focused: element === document.activeElement, width: style.outlineWidth, style: style.outlineStyle, color: style.outlineColor,
    shadow: style.boxShadow, background: style.backgroundColor, border: style.borderTopColor, borderWidth: style.borderTopWidth,
    policyWidth: style.getPropertyValue("--echo-focus-outline-width"), policyColor: style.getPropertyValue("--echo-focus-ring"),
    mode: document.documentElement.dataset.inputModality };
});
const neutral = color => {
  const channels = color.match(/[\d.]+/g)?.slice(0, 3).map(Number);
  return channels?.length === 3 && Math.max(...channels) - Math.min(...channels) <= 30;
};
async function checkField(locator) {
  const state = await inspect(locator);
  assert(state.focused);
  assert.equal(state.borderWidth, "1px");
  assert.equal(state.style, "none", "An outline doubles the focused field border at rounded corners");
  assert.equal(state.shadow, "none");
  return state;
}
async function checkFocus(locator, keyboard) {
  await locator.and(locator.page().locator(":focus")).waitFor({ state: "attached", timeout: 3000 });
  const state = await inspect(locator);
  assert(state.focused, "Control lost functional focus");
  assert.equal(state.mode, keyboard ? "keyboard" : "pointer");
  assert.equal(state.style !== "none" && parseFloat(state.width) > 0, keyboard, `Unexpected focus outline: ${JSON.stringify(state)}`);
  if (keyboard) assert.equal(state.width, "2px");
  if (keyboard) assert(neutral(state.color), `Focus uses a chromatic accent: ${state.color}`);
  return state;
}
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  for (const [width, height, font] of [[1280, 800, 13], [1024, 680, 18], [420, 800, 13]]) for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme });
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    page.setDefaultNavigationTimeout(60000);
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?theme=${theme}&font=${font}`);
    const trigger = page.getByRole("button", { name: "更多工具", exact: true });
    const menu = page.getByRole("menu", { name: "工作区工具", exact: true });
    await trigger.click();
    const first = menu.getByRole("menuitem", { name: "侧边聊天", exact: true });
    const pointer = await checkFocus(first, false);
    await menu.getByRole("menuitem", { name: "终端", exact: true }).hover();
    assert.equal(await first.evaluate(e => getComputedStyle(e.parentElement).backgroundColor), "rgba(0, 0, 0, 0)", "Automatic focus leaves a second highlighted row");
    assert.equal((await inspect(first)).background, "rgba(0, 0, 0, 0)", "Automatic focus leaves the first item highlighted");
    await menu.screenshot({ path: join(output, `pointer-menu-${width}-${theme}.png`) });
    await page.keyboard.press("ArrowDown");
    await checkFocus(menu.getByRole("menuitemcheckbox", { name: "取消固定侧边聊天", exact: true }), true);
    await page.keyboard.press("End");
    await checkFocus(menu.getByRole("menuitem", { name: "自定义", exact: true }), true);
    await page.keyboard.press("Home");
    const keyboard = await checkFocus(first, true);
    await menu.screenshot({ path: join(output, `keyboard-menu-${width}-${theme}.png`) });
    await page.keyboard.press("Escape");
    await checkFocus(trigger, true);
    await trigger.click();
    await checkFocus(first, false);
    await first.click();
    assert.equal(await page.getByRole("status").textContent(), "sideChat");
    await trigger.focus(); await page.keyboard.press("ArrowDown");
    await checkFocus(first, true);
    await page.keyboard.press("Escape");

    const openDialog = page.getByRole("button", { name: "打开确认框", exact: true });
    await openDialog.click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    const activeDialogButton = dialog.locator("button:focus");
    await checkFocus(activeDialogButton, false);
    await page.keyboard.press("Tab");
    await checkFocus(dialog.locator("button:focus"), true);
    await page.keyboard.press("Escape");
    await checkFocus(openDialog, true);
    await page.keyboard.press("Enter");
    await checkFocus(dialog.locator("button:focus"), true);
    await page.keyboard.press("Escape");

    const name = page.getByRole("textbox", { name: "名称", exact: true });
    const resting = await inspect(name);
    await name.click(); await name.fill("工作区名称");
    const input = await checkField(name);
    assert.notEqual(input.border, resting.border);
    assert(neutral(input.border));
    await name.press("Tab");
    const invalid = await checkField(page.getByRole("textbox", { name: "错误名称", exact: true }));
    assert(!neutral(invalid.border), "Error state lost its distinct color");
    await page.keyboard.press("Tab");
    assert.equal((await checkField(page.getByRole("textbox", { name: "说明", exact: true }))).border, input.border);
    const select = page.getByRole("combobox", { name: "选择范围", exact: true });
    await select.focus();
    assert.equal((await checkField(select)).border, input.border);
    await select.click(); await page.getByRole("listbox", { name: "选择范围", exact: true }).getByRole("option", { name: "所有工作区", exact: true }).click();
    assert.equal(await select.inputValue(), "second");
    await select.press("ArrowDown"); await select.press("Home"); await select.press("Enter");
    assert.equal(await select.inputValue(), "first");
    const check = page.getByRole("checkbox", { name: "显示快捷入口", exact: true });
    await check.click();
    const mark = check.locator("+ span");
    assert.equal(await mark.evaluate(e => { const s = getComputedStyle(e); return s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0; }), false);
    await check.press("Tab"); await page.keyboard.press("Shift+Tab");
    assert.equal(await mark.evaluate(e => getComputedStyle(e).outlineWidth), "2px");
    const notice = page.getByRole("button", { name: "关闭通知", exact: true });
    await notice.focus();
    const toast = await checkFocus(notice, true);
    assert(neutral(toast.color));
    await page.emulateMedia({ forcedColors: "active" });
    assert.equal((await inspect(notice)).width, "2px");
    const forcedResting = await inspect(name);
    await name.focus();
    assert.notEqual((await checkField(name)).border, forcedResting.border, "High contrast focus must remain visible");
    await notice.click(); await checkFocus(notice, false);
    await page.emulateMedia({ forcedColors: "none" });
    assert.deepEqual(errors, []);
    evidence.push({ width, height, font, theme, pointer, keyboard, input, invalid, toast });
    await page.close();
  }
  writeFileSync(join(output, "focus.json"), JSON.stringify(evidence, null, 2));
  console.log(`Focus UI passed: ${evidence.length} layouts; pointer/keyboard switching, menu navigation, modal focus/return, fields, selection, checkboxes, toast and forced colors. Evidence: ${output}`);
} finally { await browser?.close(); await server.close(); }
