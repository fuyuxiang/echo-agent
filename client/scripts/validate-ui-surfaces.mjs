// Screenshots and geometry checks use production components and CSS, with
// native IPC replaced only in the development fixture.
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { validateConversationLayout } from "./validate-conversation-layout.mjs";
import { validateSidebarScroll } from "./validate-sidebar-scroll.mjs";
import { validateOfficeExportMenu } from "./validate-office-export-menu.mjs";
import { validateQueueUi } from "./validate-queue-ui.mjs";
import { validateAutomationEditorUi } from "./validate-automation-editor-ui.mjs";
import { validateExtensionLayouts } from "./validate-extension-layout.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-ui-surfaces-")));
console.log(`UI screenshots: ${output}`);
const server = await createUiReviewServer();
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  const page = await browser.newPage();
  await page.addInitScript(() => {
    const platform = new URLSearchParams(location.search).get("platform");
    if (platform) Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: platform === "mac" ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" : "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    });
  });
page.setDefaultNavigationTimeout(60000);
  const errors = [];
  let layouts = 0;
  page.on("pageerror", error => errors.push(error.message));
  const assistantStates = {
    "weixin-unbound": "绑定微信", "weixin-connected": "微信已连接", "weixin-offline": "微信重连中",
    "weixin-expired": "微信会话失效", "weixin-pending": "微信待激活",
  };
  const surfaces = ["memory", "personal-memory", "security", "notify-channels", ...Object.keys(assistantStates), "weixin-unconnected", "capabilities", "permission-picker", "organization", "conversation", "meeting"];
  for (const surface of ["collapsed-project", "collapsed-capabilities"]) {
    for (const platform of ["mac", "other"]) {
      for (const width of [1440, 768]) {
        await page.setViewportSize({ width, height: 720 });
        const isProject = surface === "collapsed-project";
        const controlsSelector = isProject ? ".window-sidebar-navigation" : ".page-toolbar__navigation";
        const headingSelector = isProject ? ".project-surface-heading__back" : ".panel-navigation__links";
        await page.goto(`http://127.0.0.1:1439/__ui-review?surface=${surface}&platform=${platform}&windowChrome=1`);
        await page.locator(headingSelector).waitFor();
        if (isProject) await page.locator(".app__body--collapsed").waitFor();
        const layout = await page.evaluate(({ controlsSelector, headingSelector, isProject }) => {
          const box = (selector) => document.querySelector(selector).getBoundingClientRect();
          const controls = box(controlsSelector);
          const heading = box(headingSelector);
          const content = box(isProject ? ".pd-page" : ".panel-section");
          const main = box(".app__main");
          const buttons = [...document.querySelectorAll(`${controlsSelector} button`)]
            .filter(element => element.checkVisibility())
            .map(element => element.getBoundingClientRect());
          return { controls: { top: controls.top, bottom: controls.bottom, right: controls.right }, heading: { top: heading.top, left: heading.left }, content: { left: content.left, top: content.top, bottom: content.bottom }, main: { top: main.top, bottom: main.bottom }, buttons: buttons.map(({ left, right }) => ({ left, right })) };
        }, { controlsSelector, headingSelector, isProject });
        assert.ok(layout.controls.top >= layout.content.top - 1, `${surface} ${platform} ${width}: controls precede the visible page`);
        assert.ok(layout.heading.top >= layout.controls.bottom - 1 || layout.heading.left >= layout.controls.right - 1, `${surface} ${platform} ${width}: heading overlaps controls`);
        assert.ok(layout.content.bottom <= layout.main.bottom + 1, `${surface} ${platform} ${width}: page extends below main`);
        assert.ok(layout.buttons[0].left >= (platform === "mac" && !isProject ? 84 : 12), `${surface} ${platform} ${width}: controls overlap window chrome`);
        assert.ok(layout.buttons.every((button, index) => index === 0 || button.left >= layout.buttons[index - 1].right), `${surface} ${platform} ${width}: controls overlap each other`);
        if (isProject) {
          assert.ok(Math.abs(layout.content.left - (platform === "mac" ? 88 : 56)) <= 1, "Project details must start at the edge of the compact sidebar");
          assert.ok(Math.abs(layout.content.top - layout.main.top) <= 1, "Project details must start at the top of main");
          assert.equal(await page.locator(".pd-page > .page-toolbar").count(), 0);
        }
        layouts += 1;
      }
    }
  }
  for (const [width, height, theme] of [[1440, 900, "light"], [1024, 768, "dark"], [768, 720, "light"]]) {
    await page.setViewportSize({ width, height });
    for (const surface of surfaces) {
      await page.goto(`http://127.0.0.1:1439/__ui-review?surface=${surface}&theme=${theme}`);
      await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
      if (surface === "personal-memory") {
        await page.getByRole("heading", { name: "记忆", exact: true }).waitFor();
        assert.equal(await page.getByRole("switch").count(), 1, "memory should expose only its master switch");
        assert.equal(await page.locator(".resources-panel").count(), 0, "legacy documents should be loaded on demand");
        const memoryLayout = await page.evaluate(() => ({
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
          cards: document.querySelectorAll(".personal-memory__card").length,
        }));
        assert.ok(!memoryLayout.overflow, "personal memory causes horizontal page overflow");
        assert.equal(memoryLayout.cards, 0, "memory content belongs to its management view");
        await page.screenshot({ path: join(output, `memory-settings-${width}-${theme}.png`) });
        await page.getByRole("button", { name: "管理", exact: true }).click();
        assert.equal(await page.locator(".personal-memory__card").count(), 2);
        const task=page.locator('.personal-memory__card').filter({hasText:'客户汇报初稿'});
        assert.equal(await task.getByText('待跟进',{exact:true}).isVisible(),true);
        assert.equal(await task.getByRole('button',{name:'完成 客户汇报初稿',exact:true}).isVisible(),true);
        assert.equal(await task.locator('details').evaluate(element=>element.open),false);
        await page.screenshot({ path: join(output, `memory-management-${width}-${theme}.png`) });
        await page.getByRole("button", { name: "更多", exact: true }).click();
        await page.getByRole("menuitem", { name: "添加记忆", exact: true }).click();
        await page.getByLabel("记忆内容").fill("测试偏好：先给结论");
        assert.equal(await page.getByLabel("主题（可选）").count(), 0, "internal memory metadata should not be exposed as form fields");
        await page.screenshot({ path: join(output, `personal-memory-${width}-${theme}.png`) });
        layouts += 1;
        await page.getByRole("button", { name: "取消", exact: true }).click();
        await page.getByRole("alertdialog").getByRole("button", { name: "舍弃", exact: true }).click();
        await page.getByRole("button", { name: "返回记忆设置", exact: true }).click();
        const settingsSearch = page.getByRole("combobox", { name: "搜索设置" });
        await settingsSearch.fill("记忆状态");
        await page.getByRole("option", { name: /记忆状态与排查/ }).click();
        const recovery = page.getByRole("note").filter({ hasText: "已隔离 2 项损坏的待整理内容" });
        await recovery.scrollIntoViewIfNeeded();
        assert.ok(await recovery.isVisible(), "isolated checkpoint recovery must remain understandable");
        const recoveryOverflow = await recovery.evaluate(element => element.scrollWidth > element.clientWidth + 1);
        assert.equal(recoveryOverflow, false, "checkpoint recovery instructions overflow the memory panel");
        const statusRows = await page.locator(".personal-memory__health > div > span").evaluateAll(elements => elements.map(element => {
          const rect = element.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom };
        }));
        assert.ok(statusRows.every((row, index) => index === 0 || row.top >= statusRows[index - 1].bottom), "memory status, completion date and pending count must remain separate readable rows");
        await page.screenshot({ path: join(output, `personal-memory-recovery-${width}-${theme}.png`) });
        layouts += 1;
        continue;
      }
      if (surface === "permission-picker") {
        await page.getByRole("button", { name: /请求批准/ }).click();
        const menu = page.getByRole("menu", { name: "权限模式" });
        const assertPermissionLayout = async (label) => {
          const geometry = await menu.evaluate(element => {
          const box = element.getBoundingClientRect();
          const rows = [...element.querySelectorAll(".permission-picker__mode")].map(row => {
            const rect = row.getBoundingClientRect();
            return { height: rect.height, top: rect.top, bottom: rect.bottom };
          });
          return { height: box.height, width: box.width, left: box.left, right: box.right, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, rows };
        });
          assert.ok(geometry.height <= 401, `${label}: permission menu is too tall`);
          assert.ok(geometry.left >= 0 && geometry.right <= width, `${label}: permission menu clips horizontally`);
          assert.ok(geometry.scrollWidth <= geometry.clientWidth + 1, `${label}: permission menu scrolls horizontally`);
          assert.ok(geometry.rows.every(row => row.height < 130), `${label}: permission choices are stretched`);
          assert.ok(geometry.rows.every((row, index) => index === 0 || row.top - geometry.rows[index - 1].bottom < 9), `${label}: permission choices have large gaps`);
        };
        await assertPermissionLayout(`permission ${width} ${theme}`);
        await page.screenshot({ path: join(output, `permission-picker-${width}-${theme}.png`) });
        layouts += 1;
        await page.evaluate(() => { document.documentElement.style.fontSize = "22px"; });
        await assertPermissionLayout(`permission large font ${width} ${theme}`);
        await page.screenshot({ path: join(output, `permission-picker-large-font-${width}-${theme}.png`) });
        layouts += 1;
        await menu.getByRole("menuitemradio", { name: /完全访问/ }).click();
        const confirmation = page.getByRole("alertdialog", { name: "开启完全访问权限？" });
        await confirmation.waitFor();
        assert.ok(await confirmation.evaluate(element => element.scrollWidth <= element.clientWidth + 1), "permission confirmation scrolls horizontally");
        await confirmation.getByRole("button", { name: "取消" }).click();
        assert.equal(await confirmation.count(), 0);
        continue;
      }
      if (surface === "conversation") {
        const trigger = page.getByRole("button", { name: "任务操作", exact: true });
        await trigger.click();
        assert.equal(await page.getByRole("menuitem", { name: "历史提问", exact: true }).count(), 0);
        const menu = page.getByRole("menu", { name: "当前会话操作" });
        const box = await menu.boundingBox();
        const triggerBox = await trigger.boundingBox();
        assert.ok(box && triggerBox && box.x >= 0 && box.x + box.width <= width && box.y >= triggerBox.y + triggerBox.height && box.y + box.height <= height, "conversation menu clips or overlaps its trigger");
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "conversation: horizontal page overflow");
        await page.screenshot({ path: join(output, `${surface}-tools-${width}-${theme}.png`) });
        layouts += 1;
        await page.keyboard.press("Escape");
        layouts += await validateOfficeExportMenu(page, output, { width, height, theme });
        continue;
      }
      if (surface === "meeting") {
        await page.getByRole("button", { name: "录音来源：麦克风" }).click();
        const menu = page.getByRole("menu", { name: "录音来源" });
        const popup = await menu.boundingBox();
        assert(popup && popup.x >= 0 && popup.x + popup.width <= width, "meeting: source menu clips");
        assert.equal(await menu.getByRole("menuitemradio").count(), 3);
        await menu.getByRole("menuitemradio", { name: /麦克风和电脑声音/ }).click();
        await page.getByRole("button", { name: "录音来源：麦克风和电脑声音" }).waitFor();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "meeting: horizontal page overflow");
        await page.screenshot({ path: join(output, `${surface}-${width}-${theme}.png`) });
        layouts += 1;
        continue;
      }
      if (surface === "organization") {
        await page.locator(".org-memory__nav button", { hasText: "文档" }).click();
        await page.getByRole("heading", { name: "文档", exact: true }).waitFor();
        const geometry = await page.evaluate(() => {
          const rect = (selector) => {
            const element = document.querySelector(selector);
            if (!element) throw new Error(`Missing organization toolbar element: ${selector}`);
            const box = element.getBoundingClientRect();
            return { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
          };
          return {
            title: rect(".org-workspace__page-header > h1"),
            actions: rect(".org-workspace__page-actions"),
            sectionTitle: rect(".org-resource-views"),
            filter: rect('[aria-label="查看范围"]'),
          };
        });
        assert.ok(geometry.title.right <= geometry.actions.left + 1 || geometry.title.bottom <= geometry.actions.top + 1, "document upload actions overlap heading");
        assert.ok(geometry.sectionTitle.right <= geometry.filter.left + 1 || geometry.filter.right <= geometry.sectionTitle.left + 1
          || geometry.sectionTitle.bottom <= geometry.filter.top + 1 || geometry.filter.bottom <= geometry.sectionTitle.top + 1,
        `document scope filter overlaps view controls: ${JSON.stringify(geometry)}`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "organization: horizontal page overflow");
        await page.screenshot({ path: join(output, `${surface}-${width}-${theme}.png`) });
        layouts += 1;
        await page.getByRole("button", { name: "上传文档" }).click();
        const uploadDialog = page.getByRole("dialog", { name: "选择上传位置" });
        const uploadBox = await uploadDialog.locator(".org-document-modal__confirm").boundingBox();
        assert.ok(uploadBox && uploadBox.x >= 0 && uploadBox.y >= 0 && uploadBox.x + uploadBox.width <= width && uploadBox.y + uploadBox.height <= height, "document upload dialog clips at viewport edge");
        await uploadDialog.getByRole("combobox", { name: "文档上传范围" }).waitFor();
        await page.screenshot({ path: join(output, `${surface}-upload-${width}-${theme}.png`) });
        layouts += 1;
        await uploadDialog.getByRole("button", { name: "取消" }).click();
        await page.getByRole("navigation", { name: "组织功能" }).getByRole("button", { name: "Skill", exact: true }).click();
        await page.getByText("当前范围暂无已发布内容").waitFor();
        const skillsGeometry = await page.evaluate(() => {
          const summary = document.querySelector(".org-workspace__page-header > h1").getBoundingClientRect();
          const actions = document.querySelector(".org-workspace__page-actions").getBoundingClientRect();
          return { summary: { right: summary.right, bottom: summary.bottom }, actions: { left: actions.left, top: actions.top } };
        });
        assert.ok(skillsGeometry.summary.right <= skillsGeometry.actions.left + 1 || skillsGeometry.summary.bottom <= skillsGeometry.actions.top + 1, "organization Skills toolbar overlaps");
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "organization Skills: horizontal page overflow");
        await page.screenshot({ path: join(output, `${surface}-skills-${width}-${theme}.png`) });
        layouts += 1;
        continue;
      }
      if (surface === "capabilities") await page.getByRole("region", { name: "我的专家" }).waitFor();
      else if (surface === "weixin-unconnected") await page.getByRole("dialog", { name: "绑定微信" }).waitFor();
      else if (surface.startsWith("weixin-")) await page.getByRole("region", { name: "Echo 欢迎消息" }).waitFor();
      else await page.getByRole("dialog", { name: "设置" }).waitFor();
      await page.locator("select.form-control:disabled:visible").first().waitFor({ state: "hidden" });
      const controls = await page.locator("select.form-control:visible").evaluateAll(elements => elements.map(element => ({ appearance: getComputedStyle(element).appearance, height: element.getBoundingClientRect().height })));
      for (const control of controls) { assert.equal(control.appearance, "none"); assert.ok(control.height >= 36, `${surface}: short select (${control.height}px)`); }
      if (surface === "memory") {
        assert.equal(await page.getByRole("switch").count(), 1);
        assert.equal(await page.getByRole("switch", { name: "使用记忆", exact: true }).isChecked(), true);
      }
      if (surface === "security") {
        await page.getByRole("heading", { name: "高级权限规则", exact: true }).waitFor();
        await page.locator(".permission-rule-builder").scrollIntoViewIfNeeded();
        const fields = await page.locator(".permission-rule-builder .form-control").evaluateAll(elements => elements.map(element => element.getBoundingClientRect().height));
        assert.ok(Math.max(...fields) - Math.min(...fields) < 1, "permission controls have inconsistent heights");
      }
      if (assistantStates[surface]) {
        const header = page.locator(".assistant-chat__header");
        const edit = header.getByRole("button", { name: "编辑助手" });
        const weixin = header.getByRole("button", { name: assistantStates[surface], exact: true });
        await weixin.waitFor();
        await edit.waitFor();
        await header.getByRole("button", { name: "成果与进度" }).waitFor();
        assert.ok(await header.evaluate(node => node.scrollWidth <= node.clientWidth + 1), `${surface}: header overflow`);
        if (surface !== "weixin-connected") assert.equal(await page.getByText("微信已连接", { exact: true }).count(), 0);
        assert.equal(await page.getByRole("dialog").count(), 0);
        await page.screenshot({ path: join(output, `${surface}-${width}-${theme}.png`) });
        if (surface === "weixin-unbound") {
          await weixin.click();
          await page.getByRole("dialog", { name: "绑定微信" }).getByRole("img", { name: "微信绑定二维码" }).waitFor();
        }
        if (surface === "weixin-connected") {
          await edit.click();
          const editor = page.getByRole("dialog", { name: "编辑助手" });
          const name = editor.getByRole("textbox", { name: "助手名称" });
          await name.fill("小回");
          await page.screenshot({ path: join(output, `assistant-editor-${width}-${theme}.png`) });
          await editor.getByRole("button", { name: "保存", exact: true }).click();
          await editor.waitFor({ state: "hidden" });
          await header.getByText("小回", { exact: true }).waitFor();
          await edit.click();
          await name.waitFor();
          assert.equal(await name.inputValue(), "小回");
          await editor.getByRole("button", { name: "取消" }).click();
          await weixin.click();
          const manage = page.getByRole("menuitem", { name: "微信设置" });
          await manage.waitFor();
          await page.screenshot({ path: join(output, `weixin-menu-${width}-${theme}.png`) });
          await manage.click();
          const access = page.getByRole("dialog", { name: "微信设置" });
          await access.getByText(/项目、任务和任务成果.*桌面 Echo/).waitFor();
          const defaultWorkspace = access.getByRole("combobox", { name: "新任务默认工作区" });
          const workspace = access.getByRole("checkbox", { name: "/review/设计系统" });
          const previous = access.getByRole("checkbox", { name: "/review/EchoAgent" });
          await previous.waitFor();
          assert.equal(await defaultWorkspace.inputValue(), "/review/EchoAgent");
          await previous.uncheck();
          assert.equal(await defaultWorkspace.inputValue(), "/review/EchoAgent");
          await defaultWorkspace.click();
          await page.getByRole("listbox", { name: "新任务默认工作区" }).getByText("/review/设计系统", { exact: true }).click();
          assert.ok(!await workspace.isChecked());
          await page.screenshot({ path: join(output, `weixin-permissions-${width}-${theme}.png`) });
          await access.getByRole("button", { name: "保存", exact: true }).click();
          await access.waitFor({ state: "hidden" });
          await weixin.click();
          await manage.click();
          await workspace.waitFor();
          assert.equal(await defaultWorkspace.inputValue(), "/review/设计系统");
          assert.ok(!await workspace.isChecked() && !await previous.isChecked());
        }
        if (surface === "weixin-offline") {
          await page.evaluate(() => window.updateReviewWeixin({ sessionExpired: true }));
          await header.getByRole("button", { name: "微信会话失效" }).waitFor({ timeout: 3000 });
          await page.getByRole("button", { name: "关闭微信提醒" }).click();
          await page.evaluate(() => window.updateReviewWeixin({ sessionExpired: false, online: true, lastError: null }));
          await header.getByRole("button", { name: "微信已连接" }).waitFor({ timeout: 3000 });
        }
        if (surface === "weixin-expired") {
          await page.getByText("微信会话已失效", { exact: true }).waitFor();
          await weixin.click();
          await page.getByText("清除本机绑定", { exact: true }).click();
          const confirmation = page.getByRole("alertdialog", { name: "清除本机微信绑定？" });
          await confirmation.getByRole("button", { name: "清除绑定" }).click();
          await header.getByRole("button", { name: "绑定微信", exact: true }).waitFor();
          await page.getByText("微信绑定已解除", { exact: true }).waitFor();
        }
        if (surface === "weixin-pending") {
          await weixin.click();
          await page.getByText("查看激活步骤", { exact: true }).click();
          const activation = page.getByRole("dialog", { name: "微信已绑定" });
          await activation.getByText("等待首条微信消息").waitFor();
          await page.screenshot({ path: join(output, `weixin-activation-${width}-${theme}.png`) });
          await page.evaluate(() => window.updateReviewWeixin({ contextReady: true }));
          await activation.waitFor({ state: "hidden", timeout: 3000 });
          await header.getByRole("button", { name: "微信已连接" }).waitFor({ timeout: 3000 });
        }
        layouts += 1;
        continue;
      }
      if (surface === "weixin-unconnected") {
        await page.getByRole("img", { name: "微信绑定二维码" }).waitFor();
      }
      if (surface === "capabilities") {
        assert.equal(await page.getByRole("navigation", { name: "专家·技能·连接器管理" }).count(), 1);
        assert.equal(await page.getByRole("tablist", { name: "扩展分类" }).count(), 0);
        const hint = page.getByText("还没有创建任何专家", { exact: true });
        await hint.waitFor();
        assert.equal(await page.getByText(/^(推荐模板|从已有专家创建)$/).count(), 0);
        const hintBox = await hint.boundingBox();
        const pageBox = await page.locator(".capability-page").boundingBox();
        assert.ok(hintBox && pageBox && Math.abs((hintBox.x + hintBox.width / 2) - (pageBox.x + pageBox.width / 2)) < 12,
          "expert empty state is not horizontally centered");
        assert.ok(hintBox.y > pageBox.y + pageBox.height / 3 && hintBox.y + hintBox.height < pageBox.y + pageBox.height * 2 / 3,
          "expert empty state is outside the middle of the page");
        assert.equal(await page.locator(".capability-page").evaluate(element => getComputedStyle(element).overflowY), "auto");
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${surface}: horizontal page overflow`);
      await page.screenshot({ path: join(output, `${surface}-${width}-${theme}.png`) });
      layouts += 1;
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("http://127.0.0.1:1439/__ui-review?surface=organization");
  await page.locator(".org-memory__nav button", { hasText: "文档" }).click();
  await page.locator(".org-document-library__row", { hasText: "指标体系模型设计模板.xlsx" }).getByRole("button", { name: "查看" }).click();
  await page.getByText("指标=活跃用户", { exact: false }).waitFor();
  assert.equal(await page.getByText(/预览需要文档解析器/).count(), 0);
  await page.screenshot({ path: join(output, "organization-xlsx-preview.png") });

  await page.goto("http://127.0.0.1:1439/__ui-review?surface=memory");
  await page.getByRole("switch", { name: "使用记忆", exact: true }).locator("..").click();
  await page.getByText("记忆配置已保存，立即用于后续提取和模型请求。").waitFor();
  assert.equal(await page.getByRole("switch", { name: "使用记忆", exact: true }).isChecked(), false);

  await page.goto("http://127.0.0.1:1439/__ui-review?surface=notify-channels");
  await page.getByRole("button", { name: "添加渠道", exact: true }).click();
  await page.getByRole("textbox", { name: "通知渠道显示名" }).fill("测试渠道");
  await page.getByRole("textbox", { name: "Webhook URL" }).fill("https://example.com/webhook");
  await page.getByRole("button", { name: "+ 添加", exact: true }).click();
  await page.locator(".notify-panel__row-label", { hasText: "测试渠道" }).waitFor();

  await page.goto("http://127.0.0.1:1439/__ui-review?surface=capabilities");
  await page.getByRole("button", { name: "创建专家" }).click();
  await page.getByRole("dialog", { name: "创建专家" }).waitFor();
  await page.getByRole("textbox", { name: "专家名称" }).fill("评审专家");
  await page.getByRole("textbox", { name: "专家描述" }).fill("检查产品与实现的一致性");
  await page.getByRole("textbox", { name: "专家指令" }).fill("仔细检查需求和代码，给出可验证的结论。");
  await page.getByRole("dialog", { name: "创建专家" }).getByRole("button", { name: "创建", exact: true }).click();
  await page.getByRole("button", { name: "查看专家 评审专家 详情" }).waitFor();
  assert.equal(await page.getByText(/^(推荐模板|从已有专家创建)$/).count(), 0);
  for (const label of ["技能", "连接器", "插件", "专家"]) {
    await page.getByRole("navigation", { name: "专家·技能·连接器管理" }).getByRole("button", { name: label, exact: true }).click();
    await page.waitForFunction(() => !document.querySelector(".placeholder-page[role='status']"));

  }
  await page.getByRole("region", { name: "我的专家" }).waitFor();
  layouts += await validateExtensionLayouts(page, "http://127.0.0.1:1439/__ui-review", output);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("http://127.0.0.1:1439/__ui-review?surface=expert-entry");
  await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
  await page.getByRole("button", { name: "专家·技能·连接器", exact: true }).click();
  await page.getByText("还没有创建任何专家", { exact: true }).waitFor();
  const createEntry = await page.getByRole("button", { name: "创建专家" }).boundingBox();
  assert.ok(createEntry && createEntry.x >= 0 && createEntry.x + createEntry.width <= 1440, "expert creation entry clips viewport");
  await page.screenshot({ path: join(output, "expert-entry-empty-1440.png") });
  await page.getByRole("button", { name: "创建专家" }).click();
  const createDialog = page.getByRole("dialog", { name: "创建专家" });
  await createDialog.waitFor();
  assert.equal(await page.getByRole("navigation", { name: "专家·技能·连接器管理" }).count(), 1);
  await createDialog.getByRole("textbox", { name: "专家名称" }).fill("入口验证专家");
  await createDialog.getByRole("textbox", { name: "专家指令" }).fill("帮助验证专家创建入口。");
  await createDialog.getByRole("button", { name: "创建", exact: true }).click();
  await page.getByRole("button", { name: "查看专家 入口验证专家 详情" }).waitFor();
  await page.getByRole("button", { name: "返回对话" }).click();
  await page.getByRole("button", { name: "专家·技能·连接器", exact: true }).click();
  await page.getByRole("button", { name: "查看专家 入口验证专家 详情" }).waitFor();

  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto("http://127.0.0.1:1439/__ui-review?surface=memory");
  await page.getByRole("dialog", { name: "设置" }).waitFor();
  const normalLabelSize = await page.locator(".settings-navigation__label").first().evaluate(element => parseFloat(getComputedStyle(element).fontSize));
  await page.evaluate(() => { document.documentElement.style.fontSize = `${(16 * 18) / 13}px`; });
  const enlargedLabelSize = await page.locator(".settings-navigation__label").first().evaluate(element => parseFloat(getComputedStyle(element).fontSize));
  assert.ok(enlargedLabelSize > normalLabelSize * 1.3, "font preference does not scale settings text");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "large font causes horizontal overflow");
  await page.screenshot({ path: join(output, "memory-large-font-1024.png") });

  await page.goto("http://127.0.0.1:1439/__ui-review?surface=workspace-picker&theme=light");
  const workspaceTrigger = page.locator(".workspace-picker__trigger");
  await workspaceTrigger.hover();
  await page.getByRole("tooltip").waitFor();
  await workspaceTrigger.click();
  await page.waitForFunction(() => window.workspacePickerCalls.length === 1);
  assert.equal(await page.getByRole("menu", { name: "选择工作目录" }).count(), 0, "Folder selection opens the native dialog directly");
  await page.waitForTimeout(450);
  await page.mouse.move(20, 20);
  await page.getByRole("tooltip").waitFor({ state: "hidden" });
  await page.mouse.click(20, 20);
  await workspaceTrigger.focus();
  assert.ok((await page.getByRole("tooltip").innerText()).includes("Taurus"), "Folder binding exposes the full path on focus");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.workspacePickerCalls.length === 2);
  await page.screenshot({ path: join(output, "workspace-picker-direct.png") });
  layouts += 1;
  layouts += await validateConversationLayout(page, output);
  layouts += await validateSidebarScroll(page, output);
  layouts += await validateQueueUi(page, output);
  layouts += await validateAutomationEditorUi(page, output);
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto("http://127.0.0.1:1439/__ui-review?surface=automation-edit");
  await page.getByRole("button", { name: "高级设置", exact: true }).click();
  await page.locator("#automation-workspace-path").focus();
  assert.equal(await page.locator(".atm-workspace-input__dropdown").count(), 0, "selected workspace should not suggest itself on focus");
  const workspaceRow = await page.evaluate(() => {
    const input = document.querySelector("#automation-workspace-path").getBoundingClientRect();
    const browse = document.querySelector(".atm-workspace-input__browse").getBoundingClientRect();
    return { inputRight: input.right, browseLeft: browse.left, browseRight: browse.right, viewportWidth: innerWidth };
  });
  assert.ok(workspaceRow.inputRight < workspaceRow.browseLeft && workspaceRow.browseRight < workspaceRow.viewportWidth, "workspace picker should fit beside the path");
  // Keyboard behavior of the shared model picker is covered with populated
  // catalogs by validate-scheduled-tasks-ui and validate-model-presentation-ui.
  assert.equal(await page.getByRole("button", { name: "自动选择模型", exact: true }).getAttribute("aria-pressed"), "true");
  await page.screenshot({ path: join(output, "automation-workspace-input.png") });
  layouts += 1;
  assert.deepEqual(errors, [], "browser runtime errors");
  console.log(JSON.stringify({ passed: true, screenshots: output, layouts, interactions: ["meeting source selection", "organization document preview", "conversation question navigation", "office export scope, keyboard navigation and font scaling", "memory", "notification", "storage", "expert creation", "expert entry and refresh", "extension navigation", "font scaling", "project keyboard navigation", "direct folder selection and path hints", "cross-session scroll restoration", "inline background task summary", "sidebar font scaling and hover", "independent sidebar list scrolling"] }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
