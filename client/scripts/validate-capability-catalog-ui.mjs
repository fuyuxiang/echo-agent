import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium } from "./ui-review-runtime.mjs";

const output = process.env.UI_REVIEW_OUTPUT || mkdtempSync(join(tmpdir(), "echo-capability-catalog-ui-"));
mkdirSync(output, { recursive: true });
const resources = "src-tauri/resources/desktop-capabilities";
const index = JSON.parse(readFileSync("src/lib/builtin-capabilities.json", "utf8"));
const description = raw => JSON.parse(/^description: (.*)$/m.exec(raw)[1]);
const payload = {
  experts: Object.keys(index.experts).map(name => {
    const path = join(resources, "agents", `${name}.md`);
    const raw = readFileSync(path, "utf8");
    return { name, path, raw, description: description(raw), scope: "bundled", skills: /^skills: \[([^\]]+)\]/m.exec(raw)?.[1].split(", ") ?? [] };
  }),
  skills: Object.entries(index.skills).map(([name, item]) => {
    const path = join(resources, "skills", name, "SKILL.md");
    const raw = readFileSync(path, "utf8");
    return { name, path, raw, qualifiedName: `bundled:${name}`, displayName: item.title,
      description: description(raw), scope: "bundled", desktopBuiltin: true };
  }),
};
const data = join(output, "catalog-data.json");
writeFileSync(data, JSON.stringify(payload));
const server = await createUiReviewServer(0, {
  fixture: "/scripts/fixtures/capability-catalog-review.tsx",
  fixtureRoutes: { "/__capability-catalog-data": data },
});
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  for (const width of [420, 1280]) for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width, height: 950 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?theme=${theme}`, { waitUntil: "commit" });
    const experts = page.getByRole("list", { name: "内置专家目录" });
    await experts.waitFor({ timeout: 60_000 });
    assert.equal(await experts.getByRole("listitem").count(), payload.experts.length);
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".capability-catalog-portrait")).some(img => img.naturalWidth > 0));
    await page.screenshot({ path: join(output, `${width}-${theme}-builtin-experts.png`) });
    await page.getByRole("button", { name: "查看专家 演示表达专家 详情" }).click();
    await page.getByRole("heading", { name: "擅长领域" }).waitFor();
    await page.getByRole("heading", { name: "试试这样问我" }).waitFor();
    await page.screenshot({ path: join(output, `${width}-${theme}-expert-detail.png`) });
    const linked = page.getByRole("button", { name: "PPT 提纲", exact: true });
    await linked.focus();
    await page.keyboard.press("Enter");
    const outline = page.getByRole("dialog", { name: "技能详情：PPT 提纲" });
    await outline.getByText(/先确定演示时长/).waitFor();
    await outline.getByRole("heading", { name: "示例任务" }).waitFor();
    await page.screenshot({ path: join(output, `${width}-${theme}-skill-detail.png`) });
    await outline.getByRole("checkbox", { name: "停用PPT 提纲" }).uncheck();
    await outline.getByRole("checkbox", { name: "启用PPT 提纲" }).waitFor();
    await page.keyboard.press("Escape");
    await outline.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "PPT 提纲");
    assert(await page.getByRole("heading", { name: "演示表达专家", exact: true }).isVisible());
    const example = page.getByRole("button", { name: /把这份季度复盘整理成 12 页汇报提纲/ });
    const expectedPrompt = await example.innerText();
    await example.click();
    assert.equal(await page.evaluate(() => window.reviewExpertPrompt), expectedPrompt.trim());
    await page.getByRole("button", { name: "数据与研究", exact: true }).focus();
    await page.keyboard.press("Enter");
    assert(await experts.getByRole("listitem").count() < payload.experts.length);
    await page.getByRole("button", { name: "查看专家 数据洞察专家 详情" }).click();
    await page.getByRole("heading", { name: "关联技能" }).waitFor();
    await page.getByText("表格分析", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "删除", exact: true }).count(), 0);
    assert(await page.getByRole("button", { name: "创建副本", exact: true }).isVisible());
    await page.getByRole("button", { name: "开始对话", exact: true }).click();
    assert.equal(await page.evaluate(() => window.reviewExpertUses), 2);
    await page.getByRole("button", { name: "全部领域", exact: true }).click();
    await page.getByRole("textbox", { name: "搜索专家", exact: true }).fill("差旅规划专家");
    await page.getByRole("button", { name: "查看专家 差旅规划专家 详情" }).click();
    await page.getByRole("heading", { name: "差旅规划专家" }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "关联技能" }).count(), 0);
    await page.getByRole("button", { name: "返回", exact: true }).click();
    await page.getByRole("button", { name: "清空搜索专家" }).click();
    await page.getByRole("textbox", { name: "搜索专家", exact: true }).fill("业务分析师");
    await page.getByRole("list", { name: "专家搜索结果" })
      .getByRole("button", { name: "查看专家 业务分析师 详情" }).waitFor();
    await page.getByRole("button", { name: "清空搜索专家" }).click();
    await page.getByRole("button", { name: /我的专家/ }).click();
    await page.getByRole("button", { name: "查看专家 业务分析师 详情" }).click();
    await page.getByRole("button", { name: "review-plugin:personal-writing" }).click();
    const plugin = page.getByRole("dialog", { name: "技能详情：插件文档撰写" });
    await plugin.getByRole("heading", { name: "插件写作步骤" }).waitFor();
    await plugin.getByRole("checkbox", { name: "停用插件文档撰写" }).uncheck();
    await plugin.getByRole("checkbox", { name: "启用插件文档撰写" }).waitFor();
    await plugin.getByRole("button", { name: "关闭技能详情" }).click();
    await page.getByRole("button", { name: "技能", exact: true }).click();
    const skills = page.getByRole("list", { name: "内置技能目录" });
    await skills.waitFor();
    assert.equal(await skills.getByRole("listitem").count(), payload.skills.length);
    assert.equal(await skills.getByRole("button", { name: /更多操作/ }).count(), 0);
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".capability-catalog-skill-icon img")).some(img => img.naturalWidth > 0));
    await page.screenshot({ path: join(output, `${width}-${theme}-builtin-skills.png`) });
    await page.getByRole("button", { name: "查看技能 PPT 提纲 详情" }).click();
    const catalogOutline = page.getByRole("dialog", { name: "技能详情：PPT 提纲" });
    await catalogOutline.getByRole("checkbox", { name: "启用PPT 提纲" }).check();
    await catalogOutline.getByRole("checkbox", { name: "停用PPT 提纲" }).waitFor();
    await catalogOutline.getByRole("button", { name: "关闭技能详情" }).click();
    await page.getByRole("textbox", { name: "搜索技能", exact: true }).fill("会议纪要");
    await page.getByRole("checkbox", { name: "停用会议纪要" }).uncheck();
    await page.getByRole("checkbox", { name: "启用会议纪要" }).check();
    await page.getByRole("checkbox", { name: "停用会议纪要" }).waitFor();
    await page.getByRole("textbox", { name: "搜索技能", exact: true }).fill("本机文档撰写");
    await page.getByRole("list", { name: "技能搜索结果" }).getByRole("button", { name: "查看技能 本机文档撰写 详情" }).click();
    const personal = page.getByRole("dialog", { name: "技能详情：本机文档撰写" });
    await personal.getByRole("heading", { name: "写作步骤" }).waitFor();
    assert(await personal.getByRole("checkbox", { name: "停用本机文档撰写" }).isChecked());
    await personal.getByRole("button", { name: "关闭技能详情" }).click();
    await page.getByRole("button", { name: "连接器", exact: true }).click();
    await page.getByRole("heading", { name: "已配置连接器" }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    assert.deepEqual(errors, []);
    console.log(`Catalog verified at ${width}px in ${theme} mode`);
    await page.close();
  }
  console.log(`Builtin catalog screenshots: ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
