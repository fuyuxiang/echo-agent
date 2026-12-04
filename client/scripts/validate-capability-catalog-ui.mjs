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
    await page.addInitScript(() => {
      localStorage.setItem("echo.resource-view.experts", "list");
      localStorage.setItem("echo.resource-view.skills", "list");
      localStorage.setItem("echo.resource-view.connectors", "cards");
    });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?theme=${theme}`, { waitUntil: "commit" });
    const experts = page.getByRole("list", { name: "内置专家目录" });
    await experts.waitFor({ timeout: 60_000 });
    assert(await page.evaluate(async () => {
      await document.fonts.load('14px "Noto Sans SC"', "专家技能连接器");
      await document.fonts.ready;
      return getComputedStyle(document.body).fontFamily.includes("Noto Sans SC") && document.fonts.check('14px "Noto Sans SC"', "专家技能连接器");
    }), "catalog fixtures render the bundled Noto Sans SC font");
    assert.equal(await page.getByRole("heading", { name: "专家", exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: /^(卡片视图|列表视图)$/ }).count(), 0);
    assert.equal(await experts.getAttribute("data-view"), "cards");
    assert.equal(await experts.evaluate(element => getComputedStyle(element).gridTemplateColumns.split(" ").length), width < 700 ? 1 : 2);
    const chatAction = experts.getByRole("button", { name: "与演示表达专家对话", exact: true });
    assert.equal(await chatAction.getAttribute("title"), "开始对话");
    assert.equal((await chatAction.innerText()).trim(), "");
    const toolbar = await page.evaluate(() => {
      const selected = document.querySelector('.panel-navigation__links > button[aria-current]');
      const search = document.querySelector('.capability-toolbar-slot .capability-search');
      const collections = document.querySelector('.capability-catalog-collections').getBoundingClientRect();
      const groups = document.querySelector('.capability-catalog-groups').getBoundingClientRect();
      const primary = document.querySelector('.capability-toolbar-slot .capability-button--primary');
      return { tabY: selected.getBoundingClientRect().y, searchY: search.getBoundingClientRect().y,
        tabIconCount: selected.querySelectorAll('svg').length, collectionsBottom: collections.bottom, groupsY: groups.y,
        primaryBackground: getComputedStyle(primary).backgroundColor };
    });
    assert.equal(toolbar.tabIconCount, 0, "the approved tabs use text with an underline");
    if (width > 700) assert(Math.abs(toolbar.tabY - toolbar.searchY) < 8, "tabs, search and primary action share one toolbar row");
    assert(toolbar.groupsY >= toolbar.collectionsBottom, "collection and domain filters occupy separate rows");
    assert.equal(toolbar.primaryBackground, theme === "light" ? "rgb(36, 36, 36)" : "rgb(255, 255, 255)");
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
    assert.equal(await skills.getAttribute("data-view"), "cards");
    assert.equal(await page.getByRole("heading", { name: "技能", exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: /^(卡片视图|列表视图)$/ }).count(), 0);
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
    const connectorList = page.getByRole("list", { name: "已配置连接器" });
    await connectorList.waitFor();
    assert.equal(await connectorList.getAttribute("data-view"), "list");
    assert.equal(await page.getByRole("heading", { name: "已配置连接器" }).count(), 0);
    assert.equal(await page.getByRole("button", { name: /^(卡片视图|列表视图)$/ }).count(), 0);
    const connectorTracks = await connectorList.evaluate(element => Array.from(element.querySelectorAll(".mcp-item")).map(row => {
      const health = row.querySelector(".mcp-item-health").getBoundingClientRect();
      const actions = row.querySelector(".mcp-item-actions").getBoundingClientRect();
      return { statusX: health.x, statusWidth: health.width, actionX: actions.x, actionWidth: actions.width };
    }));
    assert.equal(connectorTracks.length, 3);
    assert(connectorTracks.every(track => Math.abs(track.statusX - connectorTracks[0].statusX) < 1), "connection states share one vertical column");
    assert(connectorTracks.every(track => track.statusWidth === 112 && track.actionWidth === 84), "status and action columns keep their Figma widths");
    assert(connectorTracks.every(track => Math.abs(track.actionX - connectorTracks[0].actionX) < 1));
    await page.screenshot({ path: join(output, `${width}-${theme}-connectors.png`) });
    assert.equal(await page.getByRole("checkbox", { name: "停用 MCP 服务 项目文件", exact: true }).count(), 0);
    await connectorList.getByRole("button", { name: "查看详情 项目文件", exact: true }).click();
    assert.equal(await page.getByRole("checkbox", { name: "停用 MCP 服务 项目文件", exact: true }).locator("..").getAttribute("title"), "停用本机各任务中的此连接器");
    assert.equal(await page.getByRole("checkbox", { name: "停用工具 读取文件" }).locator("..").getAttribute("title"), "仅影响当前会话");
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
