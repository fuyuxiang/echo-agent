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
const visibleSkills = Object.fromEntries(Object.entries(index.skills).filter(([, item]) => !item.internal));
const payload = {
  experts: Object.entries(index.experts).map(([name, item]) => {
    const path = join(resources, "agents", item.file ?? `${name}.md`);
    const raw = readFileSync(path, "utf8");
    return { name, path, raw, description: description(raw), scope: "bundled", builtinId: item.id,
      skills: /^skills: \[([^\]]+)\]/m.exec(raw)?.[1].split(", ") ?? [] };
  }),
  skills: Object.entries(visibleSkills).map(([name, item]) => {
    const path = join(resources, "skills", name, "SKILL.md");
    const raw = readFileSync(path, "utf8");
    return { name, path, raw, qualifiedName: `bundled:${name}`, displayName: item.title,
      description: description(raw), scope: "bundled", desktopBuiltin: true };
  }),
};
const data = join(output, "catalog-data.json");
writeFileSync(data, JSON.stringify(payload));
async function assertCatalogFilters(page, personalLabel, removedLabel, entries) {
  const filters = page.locator(".capability-catalog-navigation");
  const domains = filters.getByRole("group", { name: "工作领域" });
  const personal = filters.getByRole("button", { name: personalLabel });
  await personal.waitFor();
  assert.equal(await filters.getByRole("button", { name: removedLabel }).count(), 0,
    "the obsolete built-in collection tab is removed");
  const groupCount = new Set(Object.values(entries).map(entry => entry.group)).size;
  assert.equal(await domains.getByRole("button").count(), groupCount + 1);
  const allDomains = await domains.getByRole("button", { name: "全部领域", exact: true }).boundingBox();
  const personalBounds = await personal.boundingBox();
  assert(allDomains && personalBounds);
  assert(Math.abs(allDomains.y + allDomains.height / 2 - personalBounds.y - personalBounds.height / 2) < 2,
    "the domain and personal controls sit on one row");
  return { domains, personal };
}

async function assertSkillCardLabels(list) {
  assert.equal(await list.getByRole("button", { name: /更多操作|上传到组织|卸载技能|从配置中移除/ }).count(), 0);
  const labels = list.getByText(/^(查看详情|已启用|未启用|已停用|已安装|未安装)$/);
  const visibleLabels = await labels.evaluateAll(nodes => nodes.filter(node => {
    const { width, height } = node.getBoundingClientRect();
    return width > 1 && height > 1 && getComputedStyle(node).visibility === "visible";
  }).map(node => node.textContent));
  assert.deepEqual(visibleLabels, [], "skill cards omit the detail action and switch state text");
}

async function checkPersonalSkillPreview(page, list, search, total, width, theme) {
  const showMore = list.getByRole("button", { name: /^显示更多/ });
  const skills = list.getByRole("button", { name: /^查看技能 / });
  const assertPreview = async columns => {
    const visible = columns * 3 - 1;
    await list.getByRole("button", { name: `显示更多（剩 ${total - visible} 个）`, exact: true }).waitFor();
    assert.equal(await skills.count(), visible);
    assert.equal(await list.evaluate(element => getComputedStyle(element).gridTemplateRows.split(" ").length), 3);
    assert.equal(await showMore.evaluate(element => getComputedStyle(element).borderTopStyle), "dashed");
  };
  await assertPreview(width === 420 ? 1 : 3);
  if (width === 1280) {
    await page.setViewportSize({ width: 820, height: 950 });
    await assertPreview(2);
    await page.setViewportSize({ width, height: 950 });
    await assertPreview(3);
  }

  await search.fill("目录示例技能");
  const results = page.getByRole("list", { name: "技能搜索结果" });
  await results.getByRole("button", { name: "查看技能 目录示例技能 12 详情" }).waitFor();
  assert.equal(await results.getByRole("listitem").count(), 12);
  await search.fill("");
  await assertPreview(width === 420 ? 1 : 3);
  await search.blur();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(output, `${width}-${theme}-personal-skills-preview.png`) });

  const initialCount = await skills.count();
  await showMore.press("Enter");
  assert((await skills.count()) > initialCount);
  assert(await skills.nth(initialCount).evaluate(button => button === document.activeElement));
  while (await showMore.isVisible()) {
    const previousCount = await skills.count();
    await showMore.click();
    assert((await skills.count()) > previousCount, "each click reveals more skills");
  }
  assert.equal(await skills.count(), total);
}

async function checkSkillCardInteraction(page, list) {
  const detailName = "查看技能 本机文档撰写 详情";
  const detailAction = list.getByRole("button", { name: detailName, exact: true });
  // The name is always rendered in full, so a hint repeating it would only
  // float over the description the card is showing.
  assert.equal(await detailAction.getAttribute("title"), null,
    "skill names do not repeat themselves in a hover hint");
  assert.equal(await detailAction.getAttribute("data-tip"), null,
    "skill names carry no hover hint");
  const card = list.getByRole("listitem").filter({ has: page.getByRole("button", { name: detailName, exact: true }) });
  const dialog = page.getByRole("dialog", { name: "技能详情：本机文档撰写" });
  await card.click({ position: { x: 8, y: 8 } });
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "关闭技能详情" }).click();
  await dialog.waitFor({ state: "hidden" });
  await detailAction.press("Enter");
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(name => document.activeElement?.getAttribute("aria-label") === name, detailName);

  const track = card.locator(".sk-toggle-track");
  const readSwitch = () => track.evaluate(node => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d");
    context.fillStyle = getComputedStyle(node).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
    const thumb = node.querySelector(".sk-toggle-thumb");
    return { red, green, blue, alpha, thumbX: thumb.getBoundingClientRect().x - node.getBoundingClientRect().x };
  });
  const on = await readSwitch();
  assert.deepEqual([on.red, on.green, on.blue, on.alpha], [7, 193, 96, 255], "skill switches use the shared #07C160 track");
  await card.getByRole("checkbox", { name: "停用本机文档撰写" }).uncheck();
  const unchecked = card.getByRole("checkbox", { name: "启用本机文档撰写" });
  await unchecked.waitFor();
  const off = await readSwitch();
  assert(off.alpha === 255 && Math.max(off.red, off.green, off.blue) - Math.min(off.red, off.green, off.blue) <= 40,
    "the disabled track is gray");
  assert(off.thumbX < on.thumbX, "the switch position still indicates state");
  assert.equal(await dialog.count(), 0, "toggling a skill does not open its card");
  await unchecked.check();
  await card.getByRole("checkbox", { name: "停用本机文档撰写" }).waitFor();

  const projectCard = list.getByRole("listitem").filter({
    has: page.getByRole("button", { name: "查看技能 项目术语检查 详情", exact: true }),
  });
  const description = projectCard.locator(".sk-card-desc");
  const { visibleHeight, scrollHeight, lineHeight } = await description.evaluate(element => ({
    visibleHeight: element.getBoundingClientRect().height,
    scrollHeight: element.scrollHeight,
    lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
  }));
  assert(visibleHeight <= lineHeight + 1, "personal skill descriptions show at most one line");
  assert(scrollHeight > visibleHeight + 1, "the fixture description has content beyond its visible line");
  assert.deepEqual({
    disclosure: await projectCard.getByRole("button", { name: /^(展开|收起)技能「项目术语检查」的说明$/ }).count(),
    instructionOnlyBadge: await projectCard.getByText("仅工作流", { exact: true }).count(),
  }, { disclosure: 0, instructionOnlyBadge: 0 }, "skill cards omit the disclosure and instruction-only badge");
  const fullDescription = await description.innerText();
  await description.scrollIntoViewIfNeeded();
  const descriptionBounds = await description.boundingBox();
  assert(descriptionBounds);
  await page.mouse.click(descriptionBounds.x + 8, descriptionBounds.y + descriptionBounds.height / 2);
  const projectDialog = page.getByRole("dialog", { name: "技能详情：项目术语检查" });
  await projectDialog.getByText(fullDescription, { exact: true }).waitFor();
  await projectDialog.getByRole("button", { name: "关闭技能详情" }).click();
  await projectDialog.waitFor({ state: "hidden" });
}

async function verifySkillUpload(page, theme) {
  const open = async name => {
    await page.getByRole("button", { name: `查看技能 ${name} 详情`, exact: true }).click();
    const detail = page.getByRole("dialog", { name: `技能详情：${name}`, exact: true });
    await detail.waitFor();
    return detail;
  };
  const team = await open("团队文档模板");
  assert.equal(await team.getByRole("button", { name: "上传到组织" }).count(), 0);
  await team.getByRole("button", { name: "完成", exact: true }).click();
  const project = await open("项目术语检查");
  await project.getByRole("button", { name: "上传到组织" }).waitFor();
  await page.keyboard.press("Escape");
  await project.waitFor({ state: "hidden" });

  await page.evaluate(signedIn => { window.reviewSkillUpload.signedIn = signedIn; }, theme === "light");
  const local = await open("本机文档撰写");
  await local.getByRole("button", { name: "卸载技能" }).waitFor();
  await page.screenshot({ path: join(output, `1280-${theme}-skill-upload-detail.png`) });
  await local.getByRole("button", { name: "上传到组织" }).click();
  await local.waitFor({ state: "hidden" });
  const dialog = page.getByRole("dialog", { name: "上传技能「本机文档撰写」" });
  const submit = dialog.getByRole("button", { name: "提交分享" });
  await dialog.getByText("/review/personal-writing", { exact: true }).waitFor();
  const uploadBox = await dialog.boundingBox();
  const titleBox = await dialog.getByRole("heading", { name: "上传到组织" }).boundingBox();
  const closeBox = await dialog.getByRole("button", { name: "关闭", exact: true }).boundingBox();
  assert(uploadBox && titleBox && closeBox);
  assert.equal(uploadBox.width, 520);
  assert(Math.abs(titleBox.y - closeBox.y) < 2, "upload close aligns with the top of its title");
  if (theme === "dark") {
    await dialog.getByRole("alert").getByText("请先在「组织」中登录组织账号").waitFor();
    assert(await submit.isDisabled(), "an unauthenticated session cannot submit");
    assert.deepEqual(await page.evaluate(() => window.reviewSkillUpload.submissions), []);
    await page.screenshot({ path: join(output, "1280-dark-skill-upload-blocked.png") });
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    return;
  }

  const scope = dialog.getByRole("combobox", { name: "共享范围" });
  await scope.waitFor();
  assert.equal(await scope.inputValue(), "team", "the first team is preferred even if the organization is listed first");
  await page.screenshot({ path: join(output, "1280-light-skill-upload.png") });
  await scope.click();
  const choices = page.getByRole("listbox", { name: "共享范围" });
  const organization = choices.getByRole("option", { name: "全组织 · EchoPilot" });
  await organization.waitFor();
  assert.equal(await choices.getByRole("option").count(), 2, "personal scope is excluded from sharing");
  await page.screenshot({ path: join(output, "1280-light-skill-upload-scope.png") });
  await organization.click();
  await submit.click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByRole("status").filter({ hasText: /已提交.*我的提交/ }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.reviewSkillUpload.submissions), [{
    filePath: "/review/personal-writing", scopeId: "organization", version: null, expectedGeneration: 7,
  }]);
  await page.screenshot({ path: join(output, "1280-light-skill-upload-submitted.png") });
}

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
    const chatName = "与汇报 PPT 制作对话";
    const chatAction = experts.getByRole("button", { name: chatName, exact: true });
    const installPresentation = experts.getByRole("button", { name: "安装专家 汇报 PPT 制作", exact: true });
    assert.equal(await chatAction.count(), 0);
    const expertCollections = await assertCatalogFilters(page, /^我的专家/, /^内置专家/, index.experts);
    await expertCollections.personal.click();
    assert.equal(await page.getByRole("list", { name: "我的专家", exact: true }).getByRole("button", { name: chatName }).count(), 0);
    await expertCollections.domains.getByRole("button", { name: "全部领域", exact: true }).click();
    await installPresentation.click();
    await chatAction.waitFor();
    await expertCollections.personal.click();
    await page.getByRole("list", { name: "我的专家", exact: true }).getByRole("button", { name: chatName }).waitFor();
    await expertCollections.domains.getByRole("button", { name: "全部领域", exact: true }).click();
    assert.equal(await chatAction.getAttribute("title"), "开始对话");
    assert.equal((await chatAction.innerText()).trim(), "对话");
    assert.equal(await experts.getByRole("button", { name: /更多操作|创建副本|卸载专家|刷新技能/ }).count(), 0);
    assert.equal(await experts.getByText(/^(已安装|未安装)$/).count(), 0);
    const expertCard = experts.getByRole("listitem").filter({ has: page.getByRole("button", { name: chatName, exact: true }) });
    const [expertBounds, chatBounds] = await Promise.all([expertCard.boundingBox(), chatAction.boundingBox()]);
    assert(expertBounds && chatBounds);
    assert.equal(await expertCard.getByRole("button").count(), 2, "only details and chat are exposed");
    assert(Math.abs(chatBounds.y + chatBounds.height / 2 - expertBounds.y - expertBounds.height / 2) < 2,
      "chat is centered vertically on the card");
    if (width === 1280) {
      assert(Math.abs(expertBounds.x + expertBounds.width - chatBounds.x - chatBounds.width - 18) <= 1);
      assert.equal(chatBounds.height, 32);
      assert(Math.abs(chatBounds.width - 68) <= 1);
    }
    assert.equal(await page.evaluate(() => window.reviewExpertUses), 0, "install does not start a conversation");
    await chatAction.click();
    assert.equal(await page.evaluate(() => window.reviewExpertUses), 1, "chat starts a conversation directly");
    assert.equal(await page.getByRole("heading", { name: "汇报 PPT 制作", exact: true }).count(), 0,
      "using the action controls does not open the expert card");
    await assertCatalogFilters(page, /^我的专家/, /^内置专家/, index.experts);
    assert.equal(await page.getByText("我的工作空间", { exact: true }).count(), 0);
    const toolbar = await page.evaluate(() => {
      const selected = document.querySelector('.panel-navigation__links > button[aria-current]');
      const controls = document.querySelector('.capability-toolbar-slot .capability-page__controls');
      const search = document.querySelector('.capability-toolbar-slot .capability-search');
      const primary = document.querySelector('.capability-toolbar-slot .management-toolbar-primary');
      const centerY = element => {
        const { y, height } = element.getBoundingClientRect();
        return y + height / 2;
      };
      const gapX = (controls.getBoundingClientRect().left + search.getBoundingClientRect().left) / 2;
      const gapTarget = document.elementFromPoint(gapX, centerY(search));
      return { tabY: centerY(selected), searchY: centerY(search), primaryY: centerY(primary),
        gapDragRegion: gapTarget?.getAttribute('data-tauri-drag-region'),
        tabIconCount: selected.querySelectorAll('svg').length, primaryBackground: getComputedStyle(primary).backgroundColor };
    });
    assert.equal(toolbar.tabIconCount, 0, "the approved tabs use text with an underline");
    if (width > 700) {
      assert(Math.abs(toolbar.tabY - toolbar.searchY) < 2 && Math.abs(toolbar.searchY - toolbar.primaryY) < 2,
        "tabs, search and primary action share one toolbar row");
      assert.equal(toolbar.gapDragRegion, "true", "the space before search directly hits a window drag region");
    }
    assert.equal(toolbar.primaryBackground, theme === "light" ? "rgb(36, 36, 36)" : "rgb(255, 255, 255)");
    assert.equal(await experts.getByRole("listitem").count(), payload.experts.length);
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".capability-catalog-portrait")).some(img => img.naturalWidth > 0));
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(output, `${width}-${theme}-builtin-experts.png`) });
    const presentationOpener = experts.getByRole("button", { name: "查看专家 汇报 PPT 制作 详情", exact: true });
    const invokingCard = await presentationOpener.elementHandle();
    const catalogList = await experts.elementHandle();
    const catalogSearch = await page.getByRole("textbox", { name: "搜索专家", exact: true }).elementHandle();
    const presentation = page.getByRole("dialog", { name: "汇报 PPT 制作", exact: true });
    await presentationOpener.click();
    await presentation.waitFor({ timeout: 5000 });
    assert.equal(await presentation.getAttribute("aria-modal"), "true");
    assert(await catalogList.evaluate(element => element.isConnected), "opening an expert retains the original catalog");
    assert(await invokingCard.evaluate(element => element.isConnected && Boolean(element.closest("[inert]"))),
      "the background catalog cannot be focused while the dialog is open");
    assert(await catalogSearch.evaluate(element => Boolean(element.closest("[inert]"))),
      "the portalled background search is also inert");
    await page.keyboard.press("Shift+Tab");
    assert(await presentation.evaluate(element => element.contains(document.activeElement)), "keyboard focus stays in expert details");
    await page.setViewportSize({ width, height: 520 });
    await presentation.locator("summary").filter({ hasText: "专家指令" }).click();
    const expertBody = presentation.locator(".capability-expert-body");
    const expertFooter = presentation.locator(".capability-expert-footer");
    const dialogBounds = await presentation.boundingBox();
    const footerBeforeScroll = await expertFooter.boundingBox();
    assert(dialogBounds && dialogBounds.x >= 0 && dialogBounds.x + dialogBounds.width <= width + 1,
      "expert details fit the available window width");
    assert(footerBeforeScroll && footerBeforeScroll.y + footerBeforeScroll.height <= 520,
      "footer actions are visible in a short window");
    assert(await expertFooter.getByRole("button", { name: "开始对话", exact: true }).isVisible());
    assert(await expertBody.evaluate(element => {
      element.scrollTop = element.scrollHeight;
      return ["auto", "scroll"].includes(getComputedStyle(element).overflowY) && element.scrollTop > 0;
    }), "a long expert description scrolls within the modal body");
    assert.deepEqual(await expertFooter.boundingBox(), footerBeforeScroll, "the footer stays in place when the body scrolls");
    await page.screenshot({ path: join(output, `${width}-${theme}-expert-detail-scrolled.png`) });
    await presentation.getByRole("button", { name: "关闭专家详情", exact: true }).click();
    await presentation.waitFor({ state: "hidden" });
    await page.setViewportSize({ width, height: 950 });
    await page.waitForFunction(element => element === document.activeElement, invokingCard);
    await page.keyboard.press("Enter");
    await presentation.waitFor();
    await page.keyboard.press("Escape");
    await presentation.waitFor({ state: "hidden" });
    await page.waitForFunction(element => element === document.activeElement, invokingCard);
    assert(await catalogList.evaluate(element => element.isConnected && !element.closest("[inert]")));
    await page.keyboard.press("Enter");
    await presentation.getByText(index.experts["汇报 PPT 制作"].specialties.join(" · "), { exact: true }).waitFor();
    await presentation.getByRole("button", { name: "刷新技能", exact: true }).click();
    await presentation.getByRole("button", { name: "刷新技能", exact: true }).waitFor();
    await presentation.getByRole("button", { name: "创建副本", exact: true }).waitFor();
    await presentation.getByRole("heading", { name: "试试这样问我" }).waitFor();
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(output, `${width}-${theme}-expert-detail.png`) });
    assert.equal(await presentation.getByRole("button", { name: "PPT 制作", exact: true }).count(), 0);
    const example = presentation.getByRole("button", { name: /把这份季度复盘整理成 12 页汇报提纲/ });
    const expectedPrompt = await example.innerText();
    await example.click();
    await presentation.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => window.reviewExpertPrompt), expectedPrompt.trim());
    await page.getByRole("button", { name: "数据与研究", exact: true }).focus();
    await page.keyboard.press("Enter");
    assert(await experts.getByRole("listitem").count() < payload.experts.length);
    const insightsCard = page.getByRole("button", { name: "查看专家 表格分析与指标复核 详情" });
    await insightsCard.click();
    const insights = page.getByRole("dialog", { name: "表格分析与指标复核", exact: true });
    await insights.getByRole("heading", { name: "关联技能" }).waitFor();
    await insights.getByRole("button", { name: "表格分析", exact: true }).waitFor();
    assert.equal(await insights.getByRole("button", { name: "删除专家", exact: true }).count(), 0);
    const insightsActions = insights.locator(".capability-expert-footer");
    assert.equal(await insightsActions.getByRole("button", { name: "开始对话", exact: true }).count(), 0);
    await insightsActions.getByRole("button", { name: "安装", exact: true }).click();
    await insightsActions.getByRole("button", { name: "创建副本", exact: true }).click();
    const copy = page.getByRole("dialog", { name: "创建专家", exact: true });
    await copy.waitFor();
    assert.equal(await copy.getByRole("textbox", { name: "专家名称", exact: true }).inputValue(), "表格分析与指标复核（副本）");
    await page.keyboard.press("Escape");
    await copy.waitFor({ state: "hidden" });
    assert(await insightsCard.evaluate(button => button === document.activeElement), "canceling copy returns to the catalog card");
    await insightsCard.click();
    await insightsActions.getByRole("button", { name: "开始对话", exact: true }).click();
    await insights.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => window.reviewExpertUses), 3);
    await page.getByRole("button", { name: "全部领域", exact: true }).click();
    await page.getByRole("textbox", { name: "搜索专家", exact: true }).fill("差旅行程与预算");
    const travelCard = page.getByRole("button", { name: "查看专家 差旅行程与预算 详情" });
    await travelCard.click();
    const travel = page.getByRole("dialog", { name: "差旅行程与预算", exact: true });
    await travel.waitFor();
    await travel.getByRole("button", { name: "行程安排与预算复核", exact: true }).waitFor();
    await travel.getByRole("button", { name: "关闭专家详情", exact: true }).click();
    await travel.waitFor({ state: "hidden" });
    assert(await travelCard.evaluate(button => button === document.activeElement), "closing details restores focus within search results");
    assert.equal(await page.getByRole("textbox", { name: "搜索专家", exact: true }).inputValue(), "差旅行程与预算");
    await page.getByRole("button", { name: "清空搜索专家" }).click();
    await page.getByRole("textbox", { name: "搜索专家", exact: true }).fill("业务分析师");
    await page.getByRole("list", { name: "专家搜索结果" })
      .getByRole("button", { name: "查看专家 业务分析师 详情" }).waitFor();
    await page.getByRole("button", { name: "清空搜索专家" }).click();
    const expertFilters = await assertCatalogFilters(page, /^我的专家/, /^内置专家/, index.experts);
    await expertFilters.domains.getByRole("button", { name: "学习与职业", exact: true }).click();
    for (const name of ["课堂课件制作", "作业讲评与成绩分析", "课堂评分标准设计"]) {
      await experts.getByRole("button", { name: `查看专家 ${name} 详情`, exact: true }).waitFor();
    }
    await expertFilters.personal.click();
    assert.equal(await expertFilters.personal.getAttribute("aria-pressed"), "true");
    await expertFilters.domains.getByRole("button", { name: "数据与研究", exact: true }).click();
    await experts.getByRole("button", { name: "查看专家 表格分析与指标复核 详情" }).waitFor();
    assert.equal(await expertFilters.personal.getAttribute("aria-pressed"), "false");
    await expertFilters.personal.click();
    const myPresentation = page.getByRole("list", { name: "我的专家", exact: true });
    await myPresentation.getByRole("button", { name: "查看专家 汇报 PPT 制作 详情", exact: true }).click();
    const removeExpert = presentation.getByRole("button", { name: "卸载专家", exact: true });
    await removeExpert.click();
    const confirmExpert = page.getByRole("alertdialog", { name: "卸载专家“汇报 PPT 制作”？", exact: true });
    await confirmExpert.waitFor();
    await page.screenshot({ path: join(output, `${width}-${theme}-uninstall-expert.png`) });
    await confirmExpert.getByRole("button", { name: "取消", exact: true }).click();
    await confirmExpert.waitFor({ state: "hidden" });
    assert(await removeExpert.evaluate(button => document.activeElement === button));
    await removeExpert.click();
    await confirmExpert.getByRole("button", { name: "卸载", exact: true }).click();
    await presentation.waitFor({ state: "hidden" });
    await myPresentation.getByRole("button", { name: chatName, exact: true }).waitFor({ state: "detached" });
    const expertSearch = page.getByRole("textbox", { name: "搜索专家", exact: true });
    await expertSearch.fill("汇报 PPT 制作");
    await page.getByRole("list", { name: "专家搜索结果" }).getByRole("button", { name: "查看专家 汇报 PPT 制作 详情" }).waitFor();
    await page.getByRole("button", { name: "安装专家 汇报 PPT 制作", exact: true }).waitFor();
    await expertSearch.fill("");
    const analystCard = page.getByRole("button", { name: "查看专家 业务分析师 详情" });
    await analystCard.click();
    const analyst = page.getByRole("dialog", { name: "业务分析师", exact: true });
    await analyst.waitFor();
    await page.screenshot({ path: join(output, `${width}-${theme}-personal-expert-detail.png`) });
    await analyst.getByRole("button", { name: "review-plugin:personal-writing" }).click();
    const plugin = page.getByRole("dialog", { name: "技能详情：插件文档撰写" });
    await plugin.getByRole("heading", { name: "插件写作步骤" }).waitFor();
    await plugin.getByRole("checkbox", { name: "停用插件文档撰写" }).uncheck();
    await plugin.getByRole("checkbox", { name: "启用插件文档撰写" }).waitFor();
    await plugin.getByRole("button", { name: "关闭技能详情" }).click();
    await plugin.waitFor({ state: "hidden" });
    await analyst.getByRole("button", { name: "关闭专家详情", exact: true }).click();
    await analyst.waitFor({ state: "hidden" });
    await analystCard.click();
    const analystActions = analyst.locator(".capability-expert-footer");
    await analystActions.getByRole("button", { name: "编辑", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "编辑 业务分析师", exact: true });
    await editor.waitFor();
    assert.equal(await editor.getByRole("textbox", { name: "专家名称", exact: true }).inputValue(), "业务分析师");
    await page.keyboard.press("Escape");
    await editor.waitFor({ state: "hidden" });
    assert(await analystCard.evaluate(button => button === document.activeElement), "canceling edit returns to the catalog card");
    await analystCard.click();
    const deleteAnalyst = analystActions.getByRole("button", { name: "删除专家", exact: true });
    const deletion = page.getByRole("alertdialog", { name: "删除专家“业务分析师”？", exact: true });
    await deleteAnalyst.click();
    await deletion.getByRole("button", { name: "取消", exact: true }).click();
    await deletion.waitFor({ state: "hidden" });
    assert(await deleteAnalyst.evaluate(button => button === document.activeElement), "canceling deletion returns to the expert action");
    await deleteAnalyst.click();
    await deletion.getByRole("button", { name: "删除", exact: true }).click();
    await deletion.waitFor({ state: "hidden" });
    await analyst.waitFor({ state: "hidden" });
    await page.locator('[aria-label="查看专家 业务分析师 详情"]').waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "创建专家");
    await page.getByRole("button", { name: "技能", exact: true }).click();
    const skills = page.getByRole("list", { name: "内置技能目录" });
    await skills.waitFor();
    const skillFilters = await assertCatalogFilters(page, /^我的技能/, /^内置技能/, visibleSkills);
    assert.equal(await skills.getAttribute("data-view"), "cards");
    assert.equal(await page.getByRole("heading", { name: "技能", exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: /^(卡片视图|列表视图)$/ }).count(), 0);
    assert.equal(await skills.getByRole("listitem").count(), payload.skills.length);
    const transcriptionInstall = skills.getByRole("button", { name: "安装技能 录音转写", exact: true });
    await transcriptionInstall.waitFor();
    await assertSkillCardLabels(skills);
    await skills.getByRole("checkbox", { name: "停用表格分析", exact: true }).uncheck();
    await skills.getByRole("checkbox", { name: "启用表格分析", exact: true }).check();
    assert.equal(await page.getByRole("dialog").count(), 0, "catalog switches leave details closed");
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".capability-catalog-skill-icon img")).some(img => img.naturalWidth > 0));
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(output, `${width}-${theme}-builtin-skills.png`) });
    await skills.getByRole("button", { name: "查看技能 表格分析 详情", exact: true }).click();
    const tableAnalysis = page.getByRole("dialog", { name: "技能详情：表格分析", exact: true });
    await tableAnalysis.getByRole("button", { name: "卸载技能", exact: true }).waitFor();
    await tableAnalysis.getByText("正在读取技能说明…").waitFor({ state: "hidden" });
    await page.screenshot({ path: join(output, `${width}-${theme}-builtin-skill-detail.png`) });
    await tableAnalysis.getByRole("button", { name: "完成", exact: true }).click();
    await tableAnalysis.waitFor({ state: "hidden" });
    assert.equal(await skills.getByRole("button", { name: "查看技能 PPT 制作 详情" }).count(), 0);
    await page.getByRole("button", { name: "查看技能 录音转写 详情" }).click();
    const transcription = page.getByRole("dialog", { name: "技能详情：录音转写" });
    assert.equal(await transcription.getByRole("button", { name: "打开会议纪要" }).count(), 0);
    await transcription.getByRole("button", { name: "安装", exact: true }).click();
    await transcription.getByRole("button", { name: "打开会议纪要" }).click();
    await transcription.waitFor({ state: "hidden" });
    await page.getByText("会议纪要已打开").waitFor();
    await page.getByRole("textbox", { name: "搜索技能", exact: true }).fill("会议纪要");
    await page.getByRole("button", { name: "安装技能 会议纪要", exact: true }).click();
    await page.getByRole("button", { name: "查看技能 会议纪要 详情", exact: true }).click();
    const minutes = page.getByRole("dialog", { name: "技能详情：会议纪要" });
    await minutes.getByRole("checkbox", { name: "停用会议纪要" }).uncheck();
    await minutes.getByRole("checkbox", { name: "启用会议纪要" }).check();
    await minutes.getByRole("button", { name: "关闭技能详情" }).click();
    await page.getByRole("textbox", { name: "搜索技能", exact: true }).fill("本机文档撰写");
    await page.getByRole("list", { name: "技能搜索结果" }).getByRole("button", { name: "查看技能 本机文档撰写 详情" }).click();
    const personal = page.getByRole("dialog", { name: "技能详情：本机文档撰写" });
    await personal.getByRole("heading", { name: "写作步骤" }).waitFor();
    assert(await personal.getByRole("checkbox", { name: "停用本机文档撰写" }).isChecked());
    await personal.getByRole("button", { name: "关闭技能详情" }).click();
    const skillSearch = page.getByRole("textbox", { name: "搜索技能", exact: true });
    await skillSearch.fill("");
    await skillFilters.personal.click();
    assert.equal(await skillFilters.personal.getAttribute("aria-pressed"), "true");
    await skillFilters.domains.getByRole("button", { name: "数据与研究", exact: true }).click();
    await skills.getByRole("button", { name: "查看技能 表格分析 详情" }).waitFor();
    assert.equal(await skillFilters.personal.getAttribute("aria-pressed"), "false");
    await skillFilters.personal.click();
    await skillSearch.fill("PPT 制作");
    assert.equal(await page.getByRole("button", { name: "查看技能 PPT 制作 详情" }).count(), 0);
    await skillSearch.fill("项目术语检查");
    const skillResults = page.getByRole("list", { name: "技能搜索结果" });
    await skillResults.getByRole("button", { name: "查看技能 项目术语检查 详情" }).waitFor();
    assert.equal(await skillResults.getByText("仅工作流", { exact: true }).count(), 0,
      "skill search cards also omit the instruction-only badge");
    await skillSearch.fill("");
    const personalSkills = page.getByRole("list", { name: "已安装技能", exact: true });
    await personalSkills.waitFor();
    const personalTotal = Number((await skillFilters.personal.innerText()).match(/\d+/)?.[0]);
    await checkPersonalSkillPreview(page, personalSkills, skillSearch, personalTotal, width, theme);
    const installedTranscription = personalSkills.getByRole("button", { name: "查看技能 录音转写 详情", exact: true });
    await installedTranscription.click();
    const removeSkill = transcription.getByRole("button", { name: "卸载技能", exact: true });
    const confirmSkill = page.getByRole("alertdialog", { name: "卸载技能“录音转写”？", exact: true });
    await removeSkill.click();
    await confirmSkill.waitFor();
    await page.screenshot({ path: join(output, `${width}-${theme}-uninstall-skill.png`) });
    await confirmSkill.getByRole("button", { name: "取消", exact: true }).click();
    await confirmSkill.waitFor({ state: "hidden" });
    assert(await removeSkill.evaluate(button => document.activeElement === button));
    await removeSkill.click();
    await confirmSkill.getByRole("button", { name: "卸载", exact: true }).click();
    await transcription.waitFor({ state: "hidden" });
    await installedTranscription.waitFor({ state: "detached" });
    await assertSkillCardLabels(personalSkills);
    await checkSkillCardInteraction(page, personalSkills);
    await skillSearch.blur();
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(output, `${width}-${theme}-added-skills.png`) });
    if (width === 1280) await verifySkillUpload(page, theme);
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
    assert.equal(await page.getByRole("checkbox", { name: "停用 MCP 服务 项目文件", exact: true }).getAttribute("title"), "停用本机各任务中的此连接器");
    assert.equal(await page.getByRole("checkbox", { name: "停用工具 读取文件" }).getAttribute("title"), "仅影响当前会话");
    const switches = connectorList.locator('[data-slot="switch"][data-checked]');
    assert.equal(await switches.count(), 2);
    assert(await switches.evaluateAll(nodes => nodes.every(node => {
      const thumb = node.querySelector('[data-slot="switch-thumb"]');
      const track = node.getBoundingClientRect(), knob = thumb.getBoundingClientRect();
      return getComputedStyle(node).backgroundColor === "rgb(7, 193, 96)"
        && getComputedStyle(thumb).backgroundColor === "rgb(255, 255, 255)"
        && knob.left >= track.left && knob.right <= track.right && knob.top >= track.top && knob.bottom <= track.bottom;
    })), "connector switches keep the white thumb inside the green track");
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
