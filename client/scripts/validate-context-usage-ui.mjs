import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium } from "./ui-review-runtime.mjs";

const output = mkdtempSync(join(tmpdir(), "echo-context-usage-"));
const server = await createUiReviewServer(0, { fixture: "/scripts/fixtures/context-usage-review.tsx" });
const evidence = [];
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  for (const width of [1280, 350]) for (const theme of ["light", "dark"]) for (const font of [16, 22]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?theme=${theme}&estimate=1`);
    await page.evaluate(font => { document.documentElement.style.fontSize = `${font}px`; }, font);
    const trigger = page.getByRole("button", { name: "上下文已使用 39%" });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "上下文详情" });
    await dialog.waitFor();
    assert.equal(await dialog.locator(".context-usage__percent").textContent(), "39.4%");
    assert.equal(await dialog.locator("details").count(), 0);
    assert.equal(await dialog.getByText(/统计说明|自动整理阈值|本次输入约|未分类/).count(), 0);
    await dialog.getByText("87.8%", { exact: true }).waitFor({ state: "visible" });
    const geometry = await dialog.evaluate(element => {
      const r = element.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, scroll: element.scrollWidth, client: element.clientWidth };
    });
    assert(geometry.left >= 0 && geometry.right <= width && geometry.top >= 0 && geometry.bottom <= 800 && geometry.scroll <= geometry.client + 1, JSON.stringify(geometry));
    assert(geometry.width <= 280 && geometry.height <= (font === 16 ? 280 : 340), `usage popover must stay compact: ${JSON.stringify(geometry)}`);
    const colors = await dialog.evaluate(element => Array.from(element.querySelectorAll(".context-usage__row"), row => ({
      label: row.querySelector(".context-usage__row-label").textContent.trim(),
      swatch: getComputedStyle(row.querySelector(".context-usage__swatch")).backgroundColor,
    })));
    assert.equal(new Set(colors.map(row => row.swatch)).size, 5);
    assert.deepEqual(colors.map(row => row.label), ["系统指令", "工具", "对话记录", "连接器", "技能"]);
    const occupiedWidth = await dialog.locator(".context-usage__bar-segment").evaluateAll(segments => segments.reduce((sum, segment) => sum + parseFloat(segment.style.width), 0));
    assert(Math.abs(occupiedWidth - 39.4) < 0.00001);
    await dialog.screenshot({ path: join(output, `context-${width}-${theme}-${font}.png`) });
    // The close control remains keyboard-accessible after removing disclosure.
    await dialog.focus();
    await page.keyboard.press("Tab");
    assert(await page.getByRole("button", { name: "关闭上下文用量" }).evaluate(element => element === document.activeElement));
    await page.keyboard.press("Escape");
    assert.equal(await dialog.count(), 0);
    assert(await trigger.evaluate(element => element === document.activeElement));
    await trigger.click();
    await page.getByRole("button", { name: "关闭上下文用量" }).click();
    assert.equal(await dialog.count(), 0);
    assert(await trigger.evaluate(element => element === document.activeElement));
    assert.deepEqual(errors, []);
    evidence.push({ width, theme, font, geometry, colors });
    await page.close();
  }
  const page = await browser.newPage({ viewport: { width: 600, height: 650 }, deviceScaleFactor: 2 });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?scenario=reference`);
  await page.getByRole("button", { name: "上下文已使用 10%" }).click();
  await page.getByRole("dialog").screenshot({ path: join(output, "context-reference.png") });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?scenario=empty`);
  await page.getByRole("button", { name: "上下文用量暂不可用" }).click();
  assert(await page.getByRole("dialog").getByText(/尚未获得此会话的上下文用量/).isVisible());
  assert.equal(await page.locator(".context-usage__percent").count(), 0);
  await page.close();
  writeFileSync(join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(`Context usage UI passed: ${evidence.length} theme/viewport/font layouts, simplified categories, cache rate, keyboard close, empty state. Screenshots: ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
