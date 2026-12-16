import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium } from "./ui-review-runtime.mjs";

// Isolated native fixtures: no credentials, paid requests or settings writes.
const output = mkdtempSync(join(tmpdir(), "echo-model-connections-"));
const server = await createUiReviewServer(0);
const evidence = [];
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  for (const [width, height, font] of [[1280, 850, 16], [1024, 680, 22], [390, 844, 22]]) for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultNavigationTimeout(60000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(font => {
      localStorage.setItem("echoagent.fontSize", String(font));
      window.scrolledModelIds = [];
      const scrollIntoView = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (options) {
        if (this.dataset?.modelId) window.scrolledModelIds.push(this.dataset.modelId);
        return scrollIntoView.call(this, options);
      };
    }, font);
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=model&theme=${theme}&modelTesting=1&initialModelId=test-personal/b`);
    const detail = page.getByRole("region", { name: "我的网关" });
    await detail.waitFor();
    await page.evaluate(font => { document.documentElement.style.fontSize = `${font}px`; }, font);
    const row = detail.locator('[data-model-id="test-personal/b"]');
    assert.ok(await page.evaluate(() => window.scrolledModelIds.includes("test-personal/b")));
    assert.deepEqual(await row.evaluate(element => ({
      focused: document.activeElement === element,
      outline: getComputedStyle(element).outlineStyle,
      outlineWidth: getComputedStyle(element).outlineWidth,
    })), { focused: true, outline: "solid", outlineWidth: "2px" });
    const test = detail.getByRole("button", { name: "测试模型 备用模型", exact: true });
    // The model name opens the editor. The next stop tests the same model.
    await page.keyboard.press("Tab");
    const edit = row.getByRole("button", { name: "编辑模型 备用模型", exact: true });
    assert.equal(await edit.evaluate(element => element.matches(":focus-visible")), true);
    await page.keyboard.press("Tab");
    assert.equal(await test.evaluate(element => element.matches(":focus-visible")), true);
    await row.hover();
    await test.click();
    assert.equal(await test.isDisabled(), true);
    assert.equal(await detail.getByRole("button", { name: "测试模型 个人模型", exact: true }).isEnabled(), true);
    await row.getByRole("status").filter({ hasText: "失败" }).waitFor();
    assert.match(await row.getByRole("status").textContent(), /失败/);
    await row.getByRole("button", { name: "查看 备用模型 的测试错误", exact: true }).click();
    assert.match(await row.textContent(), /429/);
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, `failure-${width}-${theme}.png`) });
    await row.hover();
    await test.click();
    await row.getByRole("status").filter({ hasText: /[0-9]+\.[0-9] 秒/ }).waitFor();
    const success = await row.getByRole("status").textContent();
    assert.match(await test.innerText(), /\d+ ms/);
    assert.match(success, /([0-9]+\.[0-9]) 秒/);
    assert.ok(Number(success.match(/([0-9]+\.[0-9]) 秒/)[1]) >= 1.1);
    assert.doesNotMatch(await row.textContent(), /429/);
    for (const [connection, name, modelId] of [["研发团队", "团队模型", "test-org/a"]]) {
      const team = page.getByRole("region", { name: connection, exact: true });
      await team.locator(".provider-card__model").first().hover();
      await team.getByRole("button", { name: `测试模型 ${name}`, exact: true }).click();
      await team.getByRole("status").filter({ hasText: /[0-9]+\.[0-9] 秒/ }).waitFor();
      assert.equal(await team.getByRole("button", { name: `编辑模型 ${name}`, exact: true }).count(), 0);
      assert.equal(await team.getByRole("button", { name: `模型操作 ${name}`, exact: true }).count(), 0);
      assert.ok(await page.evaluate(id => window.modelTestCalls.includes(id), modelId));
    }
    assert.match(await row.getByRole("status").textContent(), /[0-9]+\.[0-9] 秒/);
    const layout = await page.locator(".model-connections").evaluate(root => ({
      fits: root.scrollWidth <= root.clientWidth + 1,
      pageFits: document.documentElement.scrollWidth <= innerWidth + 1,
      actionsFit: [...root.querySelectorAll("button")].every(el => el.scrollWidth <= el.clientWidth + 1),
    }));
    assert.ok(layout.fits && layout.pageFits && layout.actionsFit, JSON.stringify({ width, theme, layout }));
    assert.equal(await page.evaluate(() => window.modelTestCalls.filter(id => id === "test-personal/b").length), 2);
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, `success-${width}-${theme}.png`) });
    assert.deepEqual(errors, []);
    evidence.push({ width, height, theme, font, layout });
    await page.close();
  }
  writeFileSync(join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(`Model connection tests passed: ${evidence.length} layouts, exact per-model routing, pending, failure/retry, personal and organization sources and management targeting. Screenshots: ${output}`);
} finally { await browser?.close(); await server.close(); }
