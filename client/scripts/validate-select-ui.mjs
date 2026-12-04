import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-select-ui-")));
console.log(`Screenshots: ${output}`);
const server = await createUiReviewServer(0, { fixture: "/scripts/fixtures/expert-project-review.tsx" });
let browser, surfaces;
async function requestProject(page, id) {
  await page.evaluate(async id => {
    const { useProjectsStore } = await import("/src/stores/projects-store.ts");
    useProjectsStore.getState().setActiveProjectId(id, false, "conversation");
  }, id);
}
async function openProject(page, id) {
  await requestProject(page, id);
  const name = id.startsWith("shared:") ? "客户交付" : "产品需求梳理";
  await page.locator(".project-surface-heading").getByRole("heading", { name, exact: true }).waitFor();
}
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  for (const [width, height, theme] of [[1280, 800, "light"], [1280, 800, "dark"], [420, 900, "light"]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultNavigationTimeout(90000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const url = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review?theme=${theme}&organization=offline`;
    try {
      await page.goto(url);
      await page.getByRole("heading", { name: "从模板创建", exact: true }).waitFor();
      await page.waitForFunction(() => window.reviewCalls?.some(call => call.command === "org_project_request"));
      await page.getByText("暂时无法连接组织服务", { exact: true }).waitFor();
      assert.equal(await page.getByText("技术详情", { exact: true }).evaluate(summary => summary.parentElement.open), false);
      await page.screenshot({ path: join(output, `${width}-${theme}-projects.png`) });

      // The popup must remain above the actual project dialog and Escape may
      // dismiss only the popup, preserving the dialog and its form focus.
      await page.getByRole("button", { name: /^空白模板/ }).click();
      const dialog = page.getByRole("dialog", { name: "新建项目", exact: true });
      const projectName = dialog.getByRole("textbox", { name: "项目名称", exact: true });
      await projectName.focus();
      const neutralBorder = await projectName.evaluate(field => getComputedStyle(field).borderTopColor);
      const neutralFocus = {
        borderTopColor: neutralBorder, borderTopWidth: "1px", outlineColor: neutralBorder,
        outlineStyle: "solid", outlineWidth: "1px", outlineOffset: "-1px", boxShadow: "none",
      };
      const instructions = dialog.locator("summary").filter({ hasText: "项目指令与模板" });
      await instructions.click();
      const template = dialog.getByRole("combobox", { name: "选择项目指令模板" });
      const templateChrome = () => template.evaluate(field => {
        const style = getComputedStyle(field);
        return Object.fromEntries([
          "borderTopColor", "borderTopWidth", "outlineColor", "outlineStyle",
          "outlineWidth", "outlineOffset", "boxShadow",
        ].map(property => [property, style[property]]));
      });
      assert.equal(await template.evaluate(field => getComputedStyle(field).appearance), "none");
      await template.click();
      const options = page.getByRole("listbox", { name: "选择项目指令模板" });
      await options.waitFor();
      const bounds = await options.boundingBox();
      assert(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width + 1 && bounds.y + bounds.height <= height + 1);
      assert.equal(await options.evaluate(menu => {
        const row = menu.querySelector('[role="option"]');
        const rect = row.getBoundingClientRect();
        return menu.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }), true, "dialog must not cover its selection popup");
      await page.screenshot({ path: join(output, `${width}-${theme}-dialog-select.png`) });
      assert.deepEqual(await templateChrome(), neutralFocus, "pointer opening uses the same single neutral border as text input");
      await page.keyboard.press("Escape");
      assert.equal(await page.getByRole("listbox").count(), 0);
      assert.equal(await dialog.count(), 1);
      assert.equal(await template.evaluate(field => field === document.activeElement), true, "dismissed template options return focus to the field");
      await instructions.focus();
      await page.keyboard.press("Tab");
      assert(await template.evaluate(field => field === document.activeElement && field.matches(":focus-visible")),
        "keyboard Tab focuses the template field");
      assert.deepEqual(await templateChrome(), neutralFocus, "keyboard focus retains a visible neutral border");
      await page.keyboard.press("Home");
      await options.waitFor();
      assert.deepEqual(await templateChrome(), neutralFocus, "keyboard opening retains one neutral border");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      assert.equal(await template.inputValue(), "product-requirements", "the creation template supports keyboard selection");
      assert.equal(await dialog.count(), 1);
      await template.click();
      await page.getByRole("listbox").getByRole("option", { name: "自定义", exact: true }).click();
      assert.equal(await template.inputValue(), "custom", "the creation template supports pointer selection");
      await page.keyboard.press("Escape");
      await page.getByRole("alertdialog", { name: "舍弃未保存的修改？" })
        .getByRole("button", { name: "舍弃修改", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await openProject(page, "review-local-project");
      assert.equal(await page.locator(".project-connection-notice").count(), 0, "local discussions remain available offline");

      await page.goto(`${url}&linked=1`);
      await openProject(page, "review-local-project");
      await page.getByRole("button", { name: "工作台", exact: true }).click();
      await page.getByText("暂时无法连接组织服务", { exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "问项目", exact: true }).isEnabled(), false);
      await page.getByRole("tab", { name: "资料与成果" }).click();
      const materials = page.getByRole("tabpanel", { name: "资料与成果" });
      await materials.getByRole("button", { name: "需求说明.md", exact: true }).waitFor();
      await page.screenshot({ path: join(output, `${width}-${theme}-shared-project-offline.png`) });
      await page.evaluate(() => window.reviewSetOrganizationOffline(false));
      await page.getByRole("button", { name: "重试", exact: true }).click();
      await page.getByText("已同步", { exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "问项目", exact: true }).isEnabled(), true);

      await page.goto(`${url.replace("organization=offline", "organization=online")}&linked=1&linkedDeleted=1`);
      await openProject(page, "review-local-project");
      await page.getByRole("button", { name: "工作台", exact: true }).click();
      await page.getByText("共享项目已删除", { exact: true }).waitFor();
      await page.getByRole("tab", { name: "资料与成果" }).click();
      await materials.getByRole("button", { name: "需求说明.md", exact: true }).waitFor();
      assert.equal(await page.evaluate(async () => {
        const { useProjectsStore } = await import("/src/stores/projects-store.ts");
        return useProjectsStore.getState().projects.some(project => project.id === "review-local-project" && project.assets.length);
      }), true, "deleted organization projects retain their local data");

      await page.goto(`${url}&empty=1`);
      await page.getByRole("heading", { name: "从模板创建", exact: true }).waitFor();
      await page.getByText("暂时无法连接组织服务", { exact: true }).waitFor();
      await page.evaluate(() => window.reviewSetOrganizationOffline(false));
      await page.getByRole("button", { name: "重试", exact: true }).click();
      await openProject(page, "shared:00000000-0000-4000-8000-000000000002");
      assert.equal(await page.locator(".project-connection-notice").count(), 0);
      await page.getByRole("button", { name: "工作台", exact: true }).click();
      await page.getByRole("tab", { name: "任务", exact: true }).click();
      assert.equal(await page.getByRole("button", { name: "添加待办", exact: true }).isEnabled(), false);
      await page.getByRole("button", { name: "客户交付 更多操作", exact: true }).click();
      assert.equal(await page.getByRole("menuitem", { name: "删除共享项目", exact: true }).count(), 0);
      await page.keyboard.press("Escape");
      await page.goto(`${url.replace("organization=offline", "organization=online")}&empty=1&remoteAdmin=1`);
      await openProject(page, "shared:00000000-0000-4000-8000-000000000002");
      await page.getByRole("button", { name: "客户交付 更多操作", exact: true }).click();
      const projectMenu = page.getByRole("menu", { name: "客户交付 操作菜单" });
      assert.deepEqual(await projectMenu.getByRole("menuitem").allTextContents(), ["进入项目", "重命名", "移除本机记录", "删除共享项目"]);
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
      const noticeFitsPage = () => page.locator(".project-template-page").evaluate(card => {
        const row = card.getBoundingClientRect();
        const notice = card.querySelector(".project-connection-notice").getBoundingClientRect();
        return notice.left >= row.left && notice.right <= row.right && notice.width > 0;
      });
      assert.equal(await noticeFitsPage(), true, "the connection notice should fit inside its template page");
      await page.evaluate(() => window.reviewSetOrganizationOffline(false));
      await page.getByRole("button", { name: "重试", exact: true }).click();
      await page.locator(".project-surface-heading").waitFor();
      await page.getByRole("button", { name: "客户交付 更多操作", exact: true }).click();
      await projectMenu.getByRole("menuitem", { name: "删除共享项目" }).click();
      const deleteConfirmation = page.getByRole("alertdialog", { name: "删除共享项目「客户交付」？" });
      assert.match(await deleteConfirmation.innerText(), /所有成员都会失去/);
      await deleteConfirmation.getByRole("button", { name: "删除共享项目", exact: true }).click();
      await deleteConfirmation.waitFor({ state: "hidden" });
      await page.getByText("共享项目已删除", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.reviewCalls.filter(call => call.args?.action === "delete").length), 1);

      await page.goto(`${url.replace("organization=offline", "organization=online")}&linked=1`);
      await openProject(page, "review-local-project");
      await page.getByRole("button", { name: "产品需求梳理 更多操作", exact: true }).click();
      await page.getByRole("menuitem", { name: "删除共享项目", exact: true }).click();
      const linkedDeletion = page.getByRole("alertdialog", { name: "删除共享项目「产品需求梳理」？" });
      assert.match(await linkedDeletion.innerText(), /资料副本会保留/);
      await linkedDeletion.getByRole("button", { name: "删除共享项目", exact: true }).click();
      await linkedDeletion.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "工作台", exact: true }).click();
      await page.getByText("共享项目已删除", { exact: true }).waitFor();
      await page.getByRole("tab", { name: "资料与成果" }).click();
      await materials.getByRole("button", { name: "需求说明.md", exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.reviewCalls.some(call => call.command === "projects_save" && call.args.removedProjectIds?.length)), false);

      await page.goto(`${url}&surface=knowledge`);
      await page.getByRole("button", { name: "组织知识", exact: true }).click();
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
      await page.screenshot({ path: join(output, `${width}-${theme}-failure.png`) });
      console.error(await page.getByRole("dialog").allTextContents());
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
      await page.screenshot({ path: join(output, `${width}-${theme}-surface-failure.png`) });
      throw error;
    } finally { await page.close(); }
  }
} finally { await browser?.close(); await surfaces?.close(); await server.close(); }
