import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { annotateUiReviewFailure, createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-select-ui-")));
console.log(`Screenshots: ${output}`);
const server = await createUiReviewServer(0, { fixture: "/scripts/fixtures/expert-project-review.tsx" });
let browser, surfaces;
async function requestProject(page, id) {
  await page.evaluate(async id => {
    const { useProjectsStore } = await import("/src/stores/projects-store.ts");
    useProjectsStore.getState().setActiveProjectId(id, false, "overview");
  }, id);
}
async function openProject(page, id) {
  await requestProject(page, id);
  const name = id.startsWith("shared:") ? "客户交付" : "产品需求梳理";
  await page.locator(".project-surface-heading").getByRole("heading", { name, exact: true }).waitFor();
}
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  for (const [width, height, theme] of [[1280, 800, "light"], [1280, 800, "dark"], [420, 680, "light"], [420, 680, "dark"]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultNavigationTimeout(90000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const url = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review?theme=${theme}&organization=offline&projectPicker=1`;
    try {
      await page.goto(url);
      await page.getByRole("heading", { name: "项目", exact: true }).waitFor();
      await page.waitForFunction(() => window.reviewCalls?.some(call => call.command === "org_project_request"));
      await page.getByText("暂时无法连接组织服务", { exact: true }).waitFor();
      assert.equal(await page.getByText("技术详情", { exact: true }).evaluate(summary => summary.parentElement.open), false);
      await page.screenshot({ path: join(output, `${width}-${theme}-projects.png`) });

      await page.evaluate(async () => {
        const { useProjectsStore } = await import("/src/stores/projects-store.ts");
        useProjectsStore.getState().setPanelRequest({ kind: "create" });
      });
      const dialog = page.getByRole("dialog", { name: "新建项目", exact: true });
      const projectName = dialog.getByRole("textbox", { name: "项目名称", exact: true });
      const directory = dialog.getByRole("group", { name: /工作目录/ });
      const pickDirectory = directory.getByRole("button", { name: "选择本机文件夹", exact: true });
      const create = dialog.getByRole("button", { name: "创建项目", exact: true });
      const instructions = dialog.getByRole("textbox", { name: /项目指令/ });
      await projectName.waitFor();
      assert.equal(await projectName.evaluate(field => field === document.activeElement), true);
      assert.equal(await create.isEnabled(), false);
      assert.equal(await dialog.getByRole("combobox").count(), 0);
      assert.equal(await dialog.getByRole("textbox", { name: /项目说明/ }).count(), 0);
      await page.screenshot({ path: join(output, `${width}-${theme}-project-create.png`) });
      await page.keyboard.press("Tab");
      assert.equal(await pickDirectory.evaluate(button => button === document.activeElement), true);
      const initialBox = await directory.boundingBox();
      const initialButton = await pickDirectory.boundingBox();
      await page.keyboard.press("Enter");
      const folder = directory.getByText("workspace", { exact: true });
      await folder.waitFor();
      assert.equal(await directory.getByText("/review/workspace", { exact: true }).count(), 0);
      const clearDirectory = directory.getByRole("button", { name: "清除选择", exact: true });
      const changeDirectory = directory.getByRole("button", { name: "更换本机文件夹", exact: true });
      assert.equal(await changeDirectory.evaluate(button => button === document.activeElement), true);
      const folderBox = await folder.boundingBox();
      const changeBox = await changeDirectory.boundingBox();
      assert.equal((await directory.boundingBox()).height, initialBox.height);
      assert.equal(changeBox.y, initialButton.y);
      assert.ok(folderBox.y + folderBox.height <= changeBox.y);
      for (const item of [folderBox, changeBox]) {
        assert.ok(Math.abs(item.x + item.width / 2 - (initialBox.x + initialBox.width / 2)) <= 1);
      }
      await projectName.fill("产品整理");
      await instructions.fill("保留项目约定");
      assert.equal(await create.isEnabled(), true);
      const bounds = await create.boundingBox();
      assert(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width && bounds.y + bounds.height <= height);
      assert.equal(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true);
      await page.screenshot({ path: join(output, `${width}-${theme}-project-directory.png`) });
      await clearDirectory.click();
      await directory.getByText("留空时自动创建项目目录", { exact: true }).waitFor();
      assert.equal(await pickDirectory.evaluate(button => button === document.activeElement), true);
      const addConnector = dialog.getByRole("button", { name: "添加连接器", exact: true });
      await addConnector.click();
      const picker = page.getByRole("dialog", { name: "添加连接器", exact: true });
      await picker.waitFor();
      const connector = picker.getByRole("button", { name: "组织文档", exact: true });
      await connector.waitFor();
      assert.equal(await connector.locator(".resource-icon svg").count(), 1);
      await connector.click();
      await page.mouse.click(2, 2);
      await picker.waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "添加连接器");
      assert.equal(await dialog.getByRole("button", { name: "移除 docs", exact: true }).count(), 0);
      await addConnector.click();
      await connector.click();
      await picker.getByRole("button", { name: "确定", exact: true }).click();

      for (const { kind, name, second, query, skillId } of [
        { kind: "专家", name: "汇报 PPT 制作", second: "会议安排与纪要", query: "逐页结论" },
        { kind: "技能", name: "文档检查", second: "PDF 处理", query: "echo-document-check", skillId: "echo-document-check" },
      ]) {
        await dialog.getByRole("button", { name: `添加${kind}`, exact: true }).click();
        const selection = page.getByRole("dialog", { name: `添加${kind}`, exact: true });
        const search = selection.getByRole("textbox", { name: `搜索${kind}`, exact: true });
        const list = selection.getByRole("list", { name: `${kind}列表`, exact: true });
        const confirm = selection.getByRole("button", { name: "确定", exact: true });
        const firstCard = list.getByRole("button", { name, exact: true });
        await firstCard.waitFor();
        const image = firstCard.locator("img");
        const artwork = await page.evaluate(async ({ name, skillId }) => {
          const { builtinExpertAvatar, builtinSkillIcon } = await import("/src/lib/builtin-capabilities.ts");
          return skillId ? builtinSkillIcon(skillId) : builtinExpertAvatar(name);
        }, { name, skillId });
        assert.ok(artwork);
        assert.equal(await image.getAttribute("src"), artwork);
        await page.waitForFunction(src => [...document.images].some(image => image.getAttribute("src") === src && image.naturalWidth > 0), artwork);
        assert.ok(await firstCard.locator(".resource-row__description").isVisible());
        assert.equal(await confirm.isEnabled(), false);
        assert.equal(await list.evaluate(element => getComputedStyle(element).gridTemplateColumns.split(" ").length), width === 420 ? 1 : 3);
        await page.screenshot({ path: join(output, `${width}-${theme}-picker-${kind}.png`) });
        await page.keyboard.press("Tab");
        assert.equal(await search.evaluate(element => element === document.activeElement), true);
        await search.fill("没有对应资源的测试名称");
        await selection.getByText(`没有匹配的${kind}`, { exact: true }).waitFor();
        await search.fill(query);
        assert.equal(await list.getByRole("button").count(), 1);
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        assert.equal(await firstCard.evaluate(element => element === document.activeElement), true);
        await page.keyboard.press("Space");
        assert.equal(await firstCard.getAttribute("aria-pressed"), "true");
        await search.fill(second);
        await list.getByRole("button", { name: second, exact: true }).click();
        await selection.getByText("已选 2 项", { exact: true }).waitFor();
        await confirm.click();
        await dialog.getByRole("button", { name: `移除 ${name}` }).waitFor();
      }
      await page.keyboard.press("Escape");
      await page.getByRole("alertdialog", { name: "舍弃未保存的修改？" })
        .getByRole("button", { name: "继续编辑", exact: true }).click();
      assert.equal(await instructions.inputValue(), "保留项目约定");
      await create.click();
      await dialog.waitFor({ state: "hidden" });
      const saved = await page.evaluate(() => window.reviewCalls.find(call => call.command === "projects_save"
        && call.args.projects.some(project => project.name === "产品整理"))?.args.projects.find(project => project.name === "产品整理"));
      assert.deepEqual(saved.connectors, [{ id: "docs", name: "docs" }]);
      assert.deepEqual(saved.experts, [
        { id: "/review/agents/presentation.md", name: "汇报 PPT 制作", scope: "bundled" },
        { id: "/review/agents/meeting.md", name: "会议安排与纪要", scope: "bundled" },
      ]);
      assert.deepEqual(saved.skills, [
        { id: "/review/skills/document-check", name: "文档检查" },
        { id: "/review/skills/pdf-processing", name: "PDF 处理" },
      ]);
      await openProject(page, "review-local-project");
      assert.equal(await page.locator(".project-connection-notice").count(), 0, "local discussions remain available offline");

      await page.goto(`${url}&linked=1&discussionScopes=1`);
      await openProject(page, "review-local-project");
      await page.getByText("暂时无法连接组织服务", { exact: true }).waitFor();
      const projectMenuTrigger = page.locator(".project-surface-heading").getByRole("button", { name: /更多操作$/ });
      await projectMenuTrigger.click();
      const askProject = page.getByRole("menuitem", { name: "问项目", exact: true });
      await askProject.waitFor();
      assert.equal(await askProject.isEnabled(), false);
      await page.keyboard.press("Escape");
      await page.getByText("暂时无法连接组织服务", { exact: true }).waitFor();
      await page.getByRole("button", { name: "资料与成果" }).click();
      const materials = page.getByRole(width < 880 ? "dialog" : "complementary", { name: "资料与成果", exact: true });
      await materials.getByRole("button", { name: "需求说明.md", exact: true }).waitFor();
      await page.screenshot({ path: join(output, `${width}-${theme}-shared-project-offline.png`) });
      await materials.getByRole("button", { name: "关闭资料与成果" }).click();
      await page.evaluate(() => window.reviewSetOrganizationOffline(false));
      await page.getByRole("button", { name: "重试", exact: true }).click();
      await page.getByText("暂时无法连接组织服务", { exact: true }).waitFor({ state: "hidden" });
      await projectMenuTrigger.click();
      await page.getByRole("menuitem", { name: "问项目", exact: true }).and(page.locator(":enabled")).waitFor();

      await page.goto(`${url.replace("organization=offline", "organization=online")}&linked=1&linkedDeleted=1`);
      await openProject(page, "review-local-project");
      await page.getByText("共享项目已删除", { exact: true }).waitFor();
      await page.getByRole("button", { name: "资料与成果" }).click();
      await materials.getByRole("button", { name: "需求说明.md", exact: true }).waitFor();
      assert.equal(await page.evaluate(async () => {
        const { useProjectsStore } = await import("/src/stores/projects-store.ts");
        return useProjectsStore.getState().projects.some(project => project.id === "review-local-project" && project.assets.length);
      }), true, "deleted organization projects retain their local data");

      await page.goto(`${url}&empty=1`);
      await page.getByRole("heading", { name: "项目", exact: true }).waitFor();
      await page.getByText("暂时无法连接组织服务", { exact: true }).waitFor();
      await page.evaluate(() => window.reviewSetOrganizationOffline(false));
      await page.getByRole("button", { name: "重试", exact: true }).click();
      await openProject(page, "shared:00000000-0000-4000-8000-000000000002");
      assert.equal(await page.locator(".project-connection-notice").count(), 0);
      await page.getByRole("button", { name: "客户交付 更多操作", exact: true }).click();
      await page.getByRole("menuitem", { name: "项目进展", exact: true }).waitFor();
      assert.equal(await page.getByRole("menuitem", { name: "删除共享项目", exact: true }).count(), 0);
      assert.equal(await page.getByRole("menuitem", { name: "全部任务", exact: true }).count(), 0);
      await page.getByRole("menuitem", { name: "项目进展", exact: true }).click();
      const progress = page.getByRole("dialog", { name: "项目进展", exact: true });
      await progress.waitFor();
      assert.equal(await progress.getByRole("button", { name: "发起团队任务", exact: true }).count(), 0);
      await page.goto(`${url.replace("organization=offline", "organization=online")}&empty=1&remoteAdmin=1`);
      await openProject(page, "shared:00000000-0000-4000-8000-000000000002");
      await page.getByRole("button", { name: "客户交付 更多操作", exact: true }).click();
      const projectMenu = page.getByRole("menu", { name: "客户交付 操作菜单" });
      await projectMenu.waitFor();
      assert.deepEqual(await projectMenu.getByRole("menuitem").allTextContents(), [
        "我的提醒", "项目设置", "本机讨论", "项目进展", "问项目", "定时工作", "活动记录",
        "备份项目", "重命名", "移除本机记录", "删除共享项目",
      ]);
      assert.equal(await page.evaluate(() => window.reviewCalls.filter(call => call.args?.action === "delete").length), 0);
      await page.screenshot({ path: join(output, `${width}-${theme}-shared-project-menu.png`) });
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "返回项目列表", exact: true }).click();
      await page.evaluate(() => {
        window.reviewSetOrganizationOffline(true);
        window.dispatchEvent(new Event("focus"));
      });
      await page.waitForFunction(() => window.reviewCalls.filter(call => call.args?.action === "list").length >= 2);
      await requestProject(page, "shared:00000000-0000-4000-8000-000000000002");
      await page.getByText("暂时无法连接组织服务", { exact: true }).waitFor();
      const noticeFitsPage = () => page.locator(".project-management__content").evaluate(card => {
        const row = card.getBoundingClientRect();
        const notice = card.querySelector(".project-connection-notice").getBoundingClientRect();
        return notice.left >= row.left && notice.right <= row.right && notice.width > 0;
      });
      assert.equal(await noticeFitsPage(), true, "the connection notice should fit inside the project panel");
      await page.evaluate(() => window.reviewSetOrganizationOffline(false));
      await page.getByRole("button", { name: "重试", exact: true }).click();
      await page.locator(".project-surface-heading").waitFor();
      await page.getByRole("button", { name: "客户交付 更多操作", exact: true }).click();
      await projectMenu.getByRole("menuitem", { name: "删除共享项目" }).click();
      const deleteConfirmation = page.getByRole("alertdialog", { name: "删除共享项目「客户交付」？" });
      assert.match(await deleteConfirmation.innerText(), /所有成员将失去/);
      await deleteConfirmation.getByRole("button", { name: "删除", exact: true }).click();
      await deleteConfirmation.waitFor({ state: "hidden" });
      await page.getByText("共享项目已删除", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.reviewCalls.filter(call => call.args?.action === "delete").length), 1);

      await page.goto(`${url.replace("organization=offline", "organization=online")}&linked=1`);
      await openProject(page, "review-local-project");
      await page.getByRole("button", { name: "产品需求梳理 更多操作", exact: true }).click();
      await page.getByRole("menuitem", { name: "删除共享项目", exact: true }).click();
      const linkedDeletion = page.getByRole("alertdialog", { name: "删除共享项目「产品需求梳理」？" });
      assert.match(await linkedDeletion.innerText(), /资料副本会保留/);
      await linkedDeletion.getByRole("button", { name: "删除", exact: true }).click();
      await linkedDeletion.waitFor({ state: "hidden" });
      await page.getByText("共享项目已删除", { exact: true }).waitFor();
      await page.getByRole("button", { name: "资料与成果" }).click();
      await materials.getByRole("button", { name: "需求说明.md", exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.reviewCalls.some(call => call.command === "projects_save" && call.args.removedProjectIds?.length)), false);

      await page.goto(`${url}&surface=knowledge`);
      await page.getByRole("button", { name: "添加", exact: true }).click();
      await page.getByRole("menuitem", { name: "知识来源", exact: true }).click();
      const knowledgeScope = page.getByRole("combobox", { name: "组织知识范围", exact: true });
      await knowledgeScope.click();
      await page.getByRole("listbox").getByRole("option", { name: "全组织 · 全公司", exact: true }).click();
      assert.equal(await knowledgeScope.inputValue(), "org");
      assert.equal(await page.getByRole("menu", { name: "选择知识来源" }).count(), 1);
      await page.getByText("本任务只检索“全公司”", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.reviewCalls.some(call => call.command === "agent_set_knowledge_sources" && call.args.organizationScopeIds?.[0] === "org")), true);
      await knowledgeScope.click();
      await page.keyboard.press("Escape");
      assert.equal(await page.getByRole("listbox").count(), 0);
      assert.equal(await page.getByRole("menu", { name: "选择知识来源" }).count(), 1);
      await page.screenshot({ path: join(output, `${width}-${theme}-nested-knowledge.png`) });
      await page.keyboard.press("Escape");
      assert.equal(await page.getByRole("menu").count(), 0);
      assert.deepEqual(errors, []);
      console.log(`PASS ${width}/${theme}: incomplete catalogs and recovery; nested pointer selection; modal layering and Escape`);
    } catch (error) {
      await page.screenshot({ path: join(output, `${width}-${theme}-failure.png`), timeout: 5000 })
        .catch(captureError => console.error("Could not capture a screenshot of the failed project selection.", String(captureError)));
      console.error(await page.getByRole("dialog").allTextContents().catch(() => []));
      throw error;
    } finally { await page.close(); }
  }
  await server.close();
  surfaces = await createUiReviewServer(0);
  const base = `http://127.0.0.1:${surfaces.httpServer.address().port}/__ui-review`;
  for (const [width, height, theme] of [[1280, 800, "light"], [1024, 768, "dark"], [420, 900, "light"]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultNavigationTimeout(90000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.goto(`${base}?surface=model&modelSettingsReview=1&theme=${theme}`);
      const personal = page.getByRole("region", { name: "工作模型服务", exact: true });
      await personal.getByRole("button", { name: "模型操作 工作模型", exact: true }).click();
      await page.getByRole("menuitem", { name: "编辑", exact: true }).click();
      const model = page.getByRole("dialog", { name: "编辑模型", exact: true }).getByLabel("供应商", { exact: true });
      await model.waitFor();
      assert((await model.boundingBox()).height >= 36);
      await model.selectOption("deepseek");
      assert.equal(await model.inputValue(), "deepseek");
      await page.screenshot({ path: join(output, `${width}-${theme}-model-provider-select.png`) });
      await page.goto(`${base}?surface=organization&orgState=many&theme=${theme}`);
      await page.locator(".org-memory__nav button").filter({ hasText: "文档" }).click();
      const organizationScope = page.getByRole("combobox", { name: "查看范围", exact: true });
      await organizationScope.waitFor();
      assert.equal(await page.locator(".org-resource-select > svg").count(), 0);
      assert.notEqual(await organizationScope.evaluate(field => getComputedStyle(field).backgroundImage), "none");
      await organizationScope.click();
      await page.getByRole("listbox").getByRole("option", { name: /团队/ }).first().click();
      assert.notEqual(await organizationScope.inputValue(), "");
      await page.screenshot({ path: join(output, `${width}-${theme}-organization-select.png`) });
      assert.deepEqual(errors, []);
      console.log(`PASS ${width}/${theme}: model provider selection and organization filtering`);
    } catch (error) {
      await page.screenshot({ path: join(output, `${width}-${theme}-surface-failure.png`), timeout: 5000 })
        .catch(captureError => console.error("Could not capture a screenshot of the failed surface selection.", String(captureError)));
      throw error;
    } finally { await page.close(); }
  }
} catch (error) {
  annotateUiReviewFailure(error);
  throw error;
} finally { await browser?.close(); await surfaces?.close(); await server.close(); }
