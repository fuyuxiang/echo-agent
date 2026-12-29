import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";
import { assertSettingsActionsSeparated } from "./ui-settings-audit.mjs";

assert.equal(process.argv.length, 2, "Run the complete settings action review");
assert.notEqual(process.env.UI_REVIEW_BASELINE, "1", "Validate the working tree, not the baseline");
const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-settings-actions-")));
const server = await createUiReviewServer(0);
const address = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review`;
// The first navigation compiles the shared fixture's module graph on a cold Vite server.
const navigation = { waitUntil: "domcontentloaded", timeout: 90_000 };
const results = [];
writeFileSync(join(output, "settings-actions.json"), "[]\n");
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true,
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
  for (const populated of [false, true]) {
    for (const [width, height, theme, font] of [
      [1280, 800, "light", 13], [1280, 800, "dark", 13],
      [1024, 680, "light", 11], [1024, 680, "dark", 18],
      [1920, 1080, "light", 18], [1920, 1080, "dark", 11],
    ]) {
      const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.addInitScript(size => {
        localStorage.setItem("echoagent.fontSize", String(size));
        const apply = () => {
          if (!document.documentElement) return false;
          document.documentElement.style.fontSize = `${16 * size / 13}px`;
          return true;
        };
        if (!apply()) {
          const observer = new MutationObserver(() => { if (apply()) observer.disconnect(); });
          observer.observe(document, { childList: true, subtree: true });
        }
      }, font);
      // The general UI fixture includes an organization session. Use the
      // existing model fixture to make empty/personal account state explicit.
      const parameters = new URLSearchParams({ surface: "model", theme,
        modelSettingsReview: "1", modelAccount: populated ? "personal" : "none" });
      await page.goto(`${address}?${parameters}`, navigation);
      const geometry = await assertSettingsActionsSeparated(page);
      const rootFontSize = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
      assert(Math.abs(rootFontSize - 16 * font / 13) < 0.001, "Requested settings font size must actually be applied");
      assert.deepEqual(errors, [], "Settings browser runtime errors");
      await page.screenshot({ path: join(output, `settings-actions-${populated ? "populated" : "empty"}-${width}-${theme}-${font}.png`) });
      results.push({ populated, width, height, theme, font, rootFontSize, ...geometry });
      writeFileSync(join(output, "settings-actions.json"), JSON.stringify(results, null, 2));
      await page.close();
    }
  }
  for (const [width, height, theme] of [[1280, 800, "light"], [1024, 680, "dark"]]) {
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme });
    await page.goto(`${address}?surface=data&theme=${theme}&backupReview`, navigation);
    const group = page.locator('[data-setting-id="full-backup"]');
    await group.locator(":scope > summary").click();
    const choose = group.getByRole("button", { name: "选择成果", exact: true });
    const save = group.getByRole("button", { name: "导出备份", exact: true });
    await choose.focus();
    assert(await choose.evaluate(button => button === document.activeElement));
    assert((await choose.boundingBox()).y < (await save.boundingBox()).y);
    await page.keyboard.press("Enter");
    await group.getByText("本次还将收录 1 个工作区成果。", { exact: false }).waitFor();
    assert(await group.getByText("API Key 和组织登录凭据需另行准备。", { exact: true }).isVisible());
    assert(await group.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    await page.screenshot({ path: join(output, `backup-scope-${width}-${theme}.png`) });
    await save.click();
    await group.getByText("备份已保存到 /review/EchoAgent.zip", { exact: true }).waitFor();
    await page.close();
  }
  const backup = await browser.newPage({ viewport: { width: 1024, height: 680 }, colorScheme: "dark" });
  await backup.goto(`${address}?surface=data&theme=dark&backupReview=many`, navigation);
  await backup.locator('[data-setting-id="full-backup"] > summary').click();
  const saveBackup = backup.getByRole("button", { name: "导出备份", exact: true });
  await backup.getByRole("button", { name: "选择成果", exact: true }).click();
  const selection = backup.locator("summary").filter({ hasText: "已选择 64 个文件" });
  await selection.waitFor();
  const assertBackupInView = async () => {
    await saveBackup.scrollIntoViewIfNeeded();
    assert(await saveBackup.evaluate(button => {
      const bounds = button.getBoundingClientRect();
      const pane = button.closest(".settings-modal__page").getBoundingClientRect();
      return bounds.top >= Math.max(0, pane.top) && bounds.bottom <= Math.min(innerHeight, pane.bottom);
    }), "The export action must fit within the settings scroll area");
  };
  await assertBackupInView();
  await selection.focus();
  await backup.keyboard.press("Enter");
  const files = backup.getByRole("list", { name: "将收录的成果" });
  assert.equal(await files.getByRole("listitem").count(), 64);
  assert(await files.evaluate(list => list.scrollHeight > list.clientHeight));
  await assertBackupInView();
  await files.getByRole("button", { name: "移除 成果-64.md", exact: true }).focus();
  await backup.keyboard.press("Enter");
  assert(await files.getByRole("button", { name: "移除 成果-63.md", exact: true })
    .evaluate(button => button === document.activeElement));
  await backup.getByText("本次还将收录 63 个工作区成果。", { exact: false }).waitFor();
  await saveBackup.click();
  await backup.getByText("备份已保存到 /review/EchoAgent.zip", { exact: true }).waitFor();
  await backup.close();
  assert.equal(results.length, 12, "Every catalog and layout combination must run");
  console.log(`Settings actions passed: ${results.length} empty/populated layouts, navigation, no overlap, corner click and cancel. Evidence: ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
