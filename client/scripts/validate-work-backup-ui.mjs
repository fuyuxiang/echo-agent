import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-work-backup-")));
const server = await createUiReviewServer(0);
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  for (const [width, height, theme] of [[1280, 850, "light"], [1024, 680, "dark"]]) {
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme });
    page.setDefaultTimeout(8500);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    const shot = name => page.screenshot({ path: join(output, `work-${name}-${theme}.png`) });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=data&theme=${theme}&backupReview&pickedFolder=/review/site`);
    const button = name => page.getByRole("button", { name, exact: true });
    const dialog = page.locator(".work-backup");
    const choose = label => dialog.getByRole("checkbox", { name: label, exact: true }).click();
    await button("创建备份").waitFor();
    await shot("settings");
    await button("创建备份").click();
    await dialog.getByText("2 个项目 · 8 条对话").waitFor();
    await dialog.getByText(/有 1 条组织关联任务/).waitFor();
    await shot("all");
    await dialog.getByRole("radio", { name: "自选内容" }).click();
    const save = dialog.getByRole("button", { name: "导出备份" });
    assert(await save.isDisabled());
    await choose("官网改版");
    await choose("首页文案调整");
    await choose("本周工作总结");
    await dialog.getByText("已选 1 个项目 · 3 条对话").waitFor();
    assert(await dialog.getByRole("checkbox", { name: "官网改版" }).evaluate(el => el.indeterminate));
    const rect = await save.boundingBox();
    assert(rect && rect.y + rect.height <= height);
    assert(await dialog.evaluate(el => el.scrollWidth === el.clientWidth));
    await shot("picker");
    await choose("附带工作区文件");
    await dialog.getByText("项目交付说明.md").waitFor();
    await save.click();
    await dialog.getByText("备份已导出").waitFor();
    await dialog.getByRole("button", { name: "完成" }).click();
    await button("导入备份").click();
    await dialog.getByText("Echo-工作记录.zip").waitFor();
    await shot("preview");
    await dialog.getByRole("button", { name: "确认导入" }).click();
    await dialog.getByText("导入完成").waitFor();
    await dialog.getByRole("button", { name: "配置模型" }).waitFor();
    await dialog.getByText("官网改版", { exact: true }).waitFor();
    assert(await dialog.evaluate(el => el.scrollWidth === el.clientWidth));
    await shot("restored");
    await dialog.getByRole("button", { name: "为「官网改版」关联文件夹" }).click();
    await button("使用此文件夹").click();
    await dialog.getByText("已关联 1 / 1").waitFor();
    assert(await dialog.getByText("/review/site").isVisible());
    await dialog.getByRole("button", { name: "查看对话" }).click();
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("Work backup UI passed", output);
} finally {
  await browser?.close();
  await server.close();
}
