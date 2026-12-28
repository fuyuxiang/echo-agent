import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";
import { validateResultReview } from "./validate-result-review.mjs";
import { validateExecutionReview } from "./validate-execution-review.mjs";

const output = reviewOutput("/private/tmp/echo-ui-review-regression");
const server = await createUiReviewServer();
const browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
const page = await browser.newPage();
page.setDefaultNavigationTimeout(60000);
const errors = [];
const checks = [];
const baseline = process.env.UI_REVIEW_BASELINE === "1";
page.on("pageerror", error => errors.push(error.message));
async function inspect(name, selector, header, footer, body) {
  const geometry = await page.evaluate(({ selector, header, footer, body }) => {
    const rect = el => { const { x, y, width, height, bottom, right } = el.getBoundingClientRect(); return { x, y, width, height, bottom, right }; };
    const container = document.querySelector(selector);
    const scroller = body && container.querySelector(body);
    return { dialog: rect(container), header: header && container.querySelector(header) ? rect(container.querySelector(header)) : null, footer: footer && container.querySelector(footer) ? rect(container.querySelector(footer)) : null, body: scroller ? rect(scroller) : null, scroll: scroller ? { top: scroller.scrollTop, height: scroller.scrollHeight, clientHeight: scroller.clientHeight } : null, horizontalOverflow: container.scrollWidth > container.clientWidth + 1 };
  }, { selector, header, footer, body });
  if (!baseline) {
    const { dialog, header: top, footer: actions, body: content } = geometry;
    const { width, height } = page.viewportSize();
    assert.ok(dialog.x >= 0 && dialog.y >= 0 && dialog.right <= width + 1 && dialog.bottom <= height + 1, `${name}: dialog clips viewport`);
    assert.ok(!geometry.horizontalOverflow, `${name}: dialog horizontal overflow`);
    if (top && content) assert.ok(top.bottom <= content.y + 1, `${name}: body overlaps title`);
    if (actions && content) assert.ok(content.bottom <= actions.y + 1 && actions.bottom <= dialog.bottom + 1, `${name}: actions overlap or clip`);
    if (name.includes("-scrolled-") && geometry.scroll && geometry.scroll.height > geometry.scroll.clientHeight + 1) assert.ok(geometry.scroll.top > 0, `${name}: content cannot actually scroll`);
  }
  checks.push({ name, ...geometry });
  await page.screenshot({ path: join(output, `${name}.png`) });
}
try {
  for (const [width, height] of [[1024, 680], [1280, 800], [1920, 1080]]) for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width, height });
    for (const surface of ["modal-short", "modal-long", "modal-error"]) {
      await page.goto(`http://127.0.0.1:1439/__ui-review?surface=${surface}&theme=${theme}`);
      await page.locator(".app-dialog").waitFor();
      if (surface === "modal-error") await page.getByRole("button", { name: "保存说明", exact: true }).click();
      await inspect(`${surface}-${width}-${theme}`, ".app-dialog", ".app-dialog__header", ".app-dialog__actions", ".app-dialog__body");
      if (!baseline) {
        if (surface === "modal-short") assert.ok((await page.locator(".app-dialog").boundingBox()).height < 280, "short confirmation is oversized");
        else {
          await page.locator(".app-dialog__body").evaluate(el => { el.scrollTop = el.scrollHeight; });
          await inspect(`${surface}-scrolled-${width}-${theme}`, ".app-dialog", ".app-dialog__header", ".app-dialog__actions", ".app-dialog__body");
          if (surface === "modal-error") await page.getByRole("alert").waitFor();
        }
        await page.keyboard.press("Escape");
        await page.locator(".app-dialog").waitFor({ state: "hidden" });
      }
    }
    if (!baseline) {
      await page.goto(`http://127.0.0.1:1439/__ui-review?surface=modal-select&theme=${theme}`);
      const field = page.getByRole("combobox", { name: "专家" });
      await field.click();
      const option = page.getByRole("listbox").getByRole("option", { name: "验收专家" });
      await option.waitFor();
      await page.keyboard.press("Escape");
      await option.waitFor({ state: "hidden" });
      assert(await field.evaluate(element => document.activeElement === element));
      await field.click();
      await option.click();
      await page.getByRole("button", { name: "确定", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "review" }).waitFor();
    }
    for (const variant of ["upload"]) {
      await page.goto(`http://127.0.0.1:1439/__ui-review?surface=details&detailVariant=${variant}&theme=${theme}`);
      await page.locator(".sk-upload").waitFor();
      await inspect(`details-${variant}-${width}-${theme}`, ".sk-upload", ".sk-import-head", ".sk-upload-footer", ".sk-import-body");
      if (!baseline) {
        await page.locator(".sk-import-body").evaluate(el => { el.scrollTop = el.scrollHeight; });
        await inspect(`details-${variant}-scrolled-${width}-${theme}`, ".sk-upload", ".sk-import-head", ".sk-upload-footer", ".sk-import-body");

      }
    }
    for (const state of ["short", "long", "loading", "error"]) {
      await page.goto(`http://127.0.0.1:1439/__ui-review?surface=trust&state=${state}&theme=${theme}`);
      await page.locator(".trust-dialog").waitFor();
      await page.getByRole(state === "error" ? "alert" : state === "loading" ? "status" : "button", state === "short" || state === "long" ? { name: "不信任", exact: true } : {}).waitFor();
      await inspect(`trust-${state}-${width}-${theme}`, ".trust-dialog", ".trust-dialog__header", ".trust-dialog__footer", ".trust-dialog__body");
      if (!baseline) {
        if (state === "short") {
          assert.ok((await page.locator(".trust-dialog").boundingBox()).height < 450, "short trust dialog is oversized");
          await page.getByRole("button", { name: "不信任", exact: true }).click();
          await page.getByRole("status").waitFor();
          await page.locator(".trust-dialog").waitFor({ state: "hidden" });
        } else if (state === "long" || state === "error") {
          await page.locator(".trust-dialog__body").evaluate(el => { el.scrollTop = el.scrollHeight; });
          await inspect(`trust-${state}-scrolled-${width}-${theme}`, ".trust-dialog", ".trust-dialog__header", ".trust-dialog__footer", ".trust-dialog__body");
          assert.ok(await page.getByRole("button", { name: state === "long" ? "不信任" : "重试", exact: true }).isVisible());
        }
      }
    }
    for (const form of ["project", "expert", "model"]) {
      const surface = form === "project" ? "home&projectActions=1" : form === "expert" ? "capabilities" : "model";
      await page.goto(`http://127.0.0.1:1439/__ui-review?surface=${surface}&theme=${theme}`);
      await page.getByRole("button", { name: form === "project" ? "新建项目" : form === "expert" ? "创建专家" : baseline ? "添加模型连接" : "添加模型", exact: true }).first().click();
      const shell = form === "model" ? ".model-connection-editor" : ".create-colleague-dialog";
      await page.locator(shell).waitFor();
      const header = form === "model" ? ".models-settings-panel__editor-header" : ".create-colleague-header";
      const body = form === "model" ? ".model-connection-editor__body" : ".create-colleague-body";
      const footer = form === "model" ? ".models-settings-panel__editor-footer" : ".create-colleague-footer";
      if (form === "model" && baseline) await page.getByRole("button", { name: "更多设置", exact: true }).click();
      if (form === "model" && !baseline) {
        await page.getByRole("button", { name: "自定义接口", exact: true }).click();
        await page.locator(shell).getByText("高级配置", { exact: true }).click();
      }
      if (form !== "model") {
        const instructions = form === "expert" && !baseline
          ? page.locator(shell).getByRole("textbox", { name: "专家指令", exact: true })
          : page.locator(`${shell} textarea:visible`).first();
        await instructions.fill("项目约束、结果要求与操作说明。".repeat(45));
      }
      await inspect(`form-${form}-${width}-${theme}`, shell, header, footer, body);
      if (!baseline) {
        await page.locator(body).evaluate(el => { el.scrollTop = el.scrollHeight; });
        await inspect(`form-${form}-scrolled-${width}-${theme}`, shell, header, footer, body);
        const field = form === "model" ? page.getByLabel("模型 ID", { exact: true }) : form === "expert" ? page.getByRole("textbox", { name: "专家名称", exact: true }) : page.getByPlaceholder("请输入项目名称", { exact: true });
        await field.fill("回归草稿");
        await page.keyboard.press("Escape");
        await page.getByRole("alertdialog", { name: "舍弃未保存的修改？" }).waitFor();
        await page.getByRole("button", { name: "继续编辑", exact: true }).click();
        assert.equal(await field.inputValue(), "回归草稿", `${form}: draft lost after canceling discard`);
      }
    }
  }
  if (!baseline) {
    await page.setViewportSize({ width: 1024, height: 680 });
    for (const state of ["loading", "empty", "load-error", "save-error"]) {
      await page.goto(`http://127.0.0.1:1439/__ui-review?surface=model&modelState=${state}&theme=dark`);
      await page.getByRole("button", { name: "添加模型", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "添加模型", exact: true });
      await dialog.locator('[data-connection-id="review-model-provider"]').click();
      const discover = dialog.getByRole("button", { name: "获取模型", exact: true });
      await discover.click();
      if (state === "loading") assert(await discover.isDisabled());
      if (state === "empty") await dialog.getByText("服务未返回可添加的模型，可手动填写模型 ID。").waitFor();
      if (state === "load-error") await dialog.getByRole("status").filter({ hasText: "模型目录暂不可用" }).waitFor();
      if (state === "save-error") {
        await dialog.getByRole("radio", { name: "review-model-1", exact: true }).check();
        await dialog.getByRole("button", { name: "保存模型", exact: true }).click();
        await dialog.getByRole("alert").scrollIntoViewIfNeeded();
        assert.equal(await dialog.getByRole("radio").count(), 36, "save failure hides the discovered models");
        assert.ok(await dialog.getByRole("radio", { name: "review-model-1", exact: true }).isChecked(), "save failure discards the selected model");
      }
      await inspect(`model-discovery-${state}-1024-dark`, ".model-connection-editor", ".models-settings-panel__editor-header", ".models-settings-panel__editor-footer", ".model-connection-editor__body");
      if (state === "load-error") {
        await discover.click();
        await dialog.getByRole("radio").first().waitFor();
      }
    }
    await page.setViewportSize({ width: 1024, height: 680 });
    await page.goto("http://127.0.0.1:1439/__ui-review?surface=modal-long&theme=dark");
    await page.locator(".app-dialog").waitFor();
    await page.evaluate(() => { document.documentElement.style.fontSize = "22px"; });
    await inspect("modal-long-scaled-1024-dark", ".app-dialog", ".app-dialog__header", ".app-dialog__actions", ".app-dialog__body");
    await page.goto("http://127.0.0.1:1439/__ui-review?surface=details&detailVariant=knowledge&theme=dark");
    await page.getByRole("button", { name: "添加", exact: true }).press("Enter");
    await page.getByRole("menuitem", { name: "知识来源", exact: true }).press("ArrowRight");
    const menu = page.getByRole("menu", { name: "选择知识来源" });
    await menu.waitFor();
    const box = await menu.boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 1024 && box.y + box.height <= 680, "knowledge menu clips");
    await page.screenshot({ path: join(output, "knowledge-menu-1024-dark.png") });
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
  }
  const results = await validateResultReview(page, output, baseline);
  const execution = baseline ? null : await validateExecutionReview(page, output);
  if (!baseline) assert.deepEqual(errors, [], "browser runtime errors");
  writeFileSync(join(output, "dialog-review.json"), JSON.stringify({ passed: !baseline, baseline, errors, checks, results, execution }, null, 2));
  console.log(JSON.stringify({ baseline, dialogs: checks.length, results, execution, errors, output }));
} finally { await browser.close(); await server.close(); }
