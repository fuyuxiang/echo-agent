import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUiReviewServer, reviewChromium } from './ui-review-runtime.mjs';

const output = mkdtempSync(join(tmpdir(), 'echo-project-workspace-ui-'));
console.log(`Screenshots: ${output}`);
const server = await createUiReviewServer(0, { fixture: '/scripts/fixtures/expert-project-review.tsx' });
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
  for (const [width, height] of [[420, 900], [1440, 900], [1280, 720], [1366, 768], [1920, 1080], [1024, 680]]) for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(18000);
    page.setDefaultNavigationTimeout(90000);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    try {
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=workspace&theme=${theme}`);
      await page.evaluate(async () => {
        const { useProjectsStore } = await import('/src/stores/projects-store.ts');
        useProjectsStore.getState().setActiveProjectId('review-local-project', false, 'conversation');
      });
      const conversation = page.getByRole('region', { name: '项目对话', exact: true });
      const projectMessage = conversation.getByRole('textbox', { name: '项目消息', exact: true });
      await conversation.getByText('本轮验收使用项目需求说明中的三项关键场景。', { exact: true }).waitFor();
      await page.evaluate(() => document.fonts.ready);
      await projectMessage.fill('@Ec');
      await conversation.getByRole('option', { name: /Echo/ }).waitFor();
      await projectMessage.press('Enter');
      assert.equal(await projectMessage.inputValue(), '@Echo ');
      await projectMessage.fill('@Echo 请核对本轮验收');
      await conversation.getByRole('button', { name: '发送项目消息' }).click();
      await conversation.getByText('已确认本轮验收使用项目需求说明中的三项关键场景。', { exact: true }).waitFor();
      const sent = await page.evaluate(() => window.reviewCalls.find(c => c.command === 'project_conversation_send'));
      assert.deepEqual(sent.args.message.mentionIds, ['echo']);
      assert.equal(sent.args.message.text, '@Echo 请核对本轮验收');
      assert.ok(sent.args.message.clientRequestId);
      await conversation.getByRole('button', { name: '消息 · 原始验收讨论' }).click();
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-msg-id')), 'review-project-topic');
      const projectDocument = conversation.getByRole('button', { name: '查看文档 需求说明.md 版本 1' });
      await projectDocument.click();
      const projectPreview = page.getByRole('dialog', { name: '预览：需求说明.md' });
      await projectPreview.getByText('项目上下文复用、进度呈现和成果管理应形成完整流程。', { exact: true }).waitFor();
      await page.getByRole('button', { name: '关闭文件预览' }).click();
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '查看文档 需求说明.md 版本 1');
      await page.screenshot({ path: join(output, `${width}-${theme}-conversation.png`), fullPage: true });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `conversation overflow at ${width}/${theme}`);
      const chatBeforeDetails = await conversation.boundingBox();
      const detailsTrigger = page.getByRole('button', { name: '项目详情', exact: true });
      await detailsTrigger.click();
      const projectDetails = page.getByRole(width < 880 ? 'dialog' : 'complementary', { name: '项目详情' });
      await projectDetails.getByRole('heading', { name: '项目文档' }).waitFor();
      const withDetails = await conversation.boundingBox();
      if (width < 880) assert.deepEqual(withDetails, chatBeforeDetails, 'Drawer keeps discussion width');
      else assert.equal(Math.round(withDetails.width + (await projectDetails.boundingBox()).width), Math.round(chatBeforeDetails.width), 'Docked panel and discussion share available space');
      const panelWidth = (await projectDetails.boundingBox()).width;
      assert.ok(panelWidth >= 280 && panelWidth <= 320, 'Context panel fits the project width');
      assert.ok(await projectDetails.getByRole('button', { name: '关闭项目详情' }).evaluate(button => button === document.activeElement), 'Drawer close control receives keyboard focus');
      await page.screenshot({ path: join(output, `${width}-${theme}-conversation-details.png`), fullPage: true });
      await page.keyboard.press('Escape');
      await projectDetails.waitFor({ state: 'hidden' });
      assert.ok(await detailsTrigger.evaluate(button => button === document.activeElement), 'Escape restores details trigger focus');
      await detailsTrigger.click();
      if (width < 880) {
        const overlay = await page.locator('.project-panel-overlay').boundingBox();
        await page.mouse.click(overlay.x + 4, overlay.y + overlay.height / 2);
      } else await detailsTrigger.click();
      await projectDetails.waitFor({ state: 'hidden' });
      await detailsTrigger.click();
      if (width === 1440 || width === 420) {
        await projectDetails.getByRole('button', { name: '查看', exact: true }).click();
        const settings = page.getByRole('dialog', { name: '项目设置', exact: true });
        await settings.getByRole('button', { name: '管理项目决定' }).click();
        const decisions = page.getByRole('dialog', { name: /项目决定与经验/ });
        await decisions.getByText(/需求排序统一采用/).first().waitFor();
        assert.equal(await settings.count(), 0);
        await page.screenshot({ path: join(output, `${width}-${theme}-decisions.png`), fullPage: true });
        await page.keyboard.press('Escape');
        await decisions.waitFor({ state: 'hidden' });
      }
      await projectDetails.getByRole('button', { name: '关闭项目详情' }).click();
      if (width === 1280 && theme === 'light') {
        const origin = conversation.locator('[data-msg-id="review-project-topic"]');
        await origin.getByRole('button', { name: '操作 我 的消息' }).click();
        await page.getByRole('menuitem', { name: '从消息创建任务' }).click();
        const newTask = page.getByRole('dialog', { name: '从讨论创建任务', exact: true });
        assert.match(await newTask.getByRole('textbox', { name: '任务说明', exact: true }).inputValue(), /本轮验收/);
        await newTask.getByRole('textbox', { name: '任务名称', exact: true }).fill('核对讨论中的验收事项');
        await newTask.getByRole('textbox', { name: '验收要求', exact: true }).fill('覆盖项目需求说明中的三项关键场景');
        await newTask.getByRole('button', { name: '创建任务', exact: true }).click();
        const sourceTask = page.getByRole('region', { name: '任务：核对讨论中的验收事项' });
        await sourceTask.getByRole('button', { name: '查看来源讨论' }).click();
        await page.waitForFunction(() => document.activeElement?.getAttribute('data-msg-id') === 'review-project-topic');
        await origin.getByRole('button', { name: '任务 · 核对讨论中的验收事项' }).waitFor();
      }
      assert.equal(await page.getByRole('tab', { name: '对话', exact: true }).getAttribute('aria-selected'), 'true');
      assert.equal(await page.getByRole('tab').count(), 3);
      if (width === 420) {
        for (const narrowWidth of [360, 420]) {
          await page.setViewportSize({ width: narrowWidth, height });
          const tabs = await page.locator('.pd-tabs').evaluate(nav => {
            const root = document.documentElement;
            const originalFont = root.style.fontSize;
            root.style.fontSize = `${16 * 18 / 13}px`;
            const bounds = nav.getBoundingClientRect();
            const buttons = [...nav.querySelectorAll('[role="tab"]')];
            const result = {
              fits: buttons.every(button => button.getBoundingClientRect().right <= bounds.right + 1),
              singleRow: buttons.every(button => button.getBoundingClientRect().top === bounds.top),
              iconsHidden: buttons.every(button => getComputedStyle(button.querySelector('svg')).display === 'none'),
            };
            root.style.fontSize = originalFont;
            return result;
          });
          assert.deepEqual(tabs, { fits: true, singleRow: true, iconsHidden: true }, `Project tabs at ${narrowWidth}px, font 18`);
        }
      }
      const progressButton = page.getByRole('button', { name: '项目进展', exact: true });
      await progressButton.click();
      const progress = page.getByRole('dialog', { name: '项目进展', exact: true });
      const reviewTask = progress.getByRole('region', { name: '待验收' }).getByRole('button', { name: /^竞品分析与产品机会点/ });
      await reviewTask.waitFor();
      assert.equal(await progress.getByRole('progressbar').getAttribute('value'), '0');
      assert.ok(await progress.evaluate(panel => panel.scrollWidth <= panel.clientWidth + 1), 'Progress fits drawer width');
      await page.screenshot({ path: join(output, `${width}-${theme}-overview.png`), fullPage: true });
      await reviewTask.click();
      const task = page.getByRole('region', { name: '任务：竞品分析与产品机会点' });
      await task.getByRole('button', { name: /竞品分析报告.md/ }).click();
      const preview = page.getByRole('dialog', { name: '预览：竞品分析报告.md' });
      await preview.getByText('项目上下文复用、进度呈现和成果管理应形成完整流程。', { exact: true }).waitFor();
      await page.screenshot({ path: join(output, `${width}-${theme}-preview.png`), fullPage: true });
      const review = preview.getByRole('group', { name: '审核任务成果' });
      await review.getByRole('button', { name: '确认验收' }).waitFor();
      if (width === 1440 || width === 420) {
        await review.getByRole('button', { name: '退回修改' }).click();
        const correction = page.getByRole('dialog', { name: '退回任务修改' });
        await correction.getByRole('textbox', { name: '退回原因' }).fill('请补充客户原始反馈，标注三项建议的来源。');
        await page.screenshot({ path: join(output, `${width}-${theme}-revision.png`), fullPage: true });
        await correction.getByRole('button', { name: '取消' }).click();
        await page.getByRole('button', { name: '舍弃', exact: true }).click();
        await correction.waitFor({ state: 'hidden' });
      }
      await preview.getByRole('button', { name: '用于新任务' }).click();
      await page.getByRole('group', { name: '本次项目资料' }).waitFor();
      const draft = page.getByRole('textbox', { name: '输入问题或任务' });
      await draft.fill('根据这份成果，整理三项后续行动与验收要求');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await page.waitForFunction(() => window.reviewCalls.some(c => c.command === 'review_start_project_task'));
      const started = await page.evaluate(() => window.reviewCalls.find(c => c.command === 'review_start_project_task'));
      assert.equal(started.args.cwd, '/review/workspace');
      assert.equal(started.args.attachments.length, 1);
      assert.match(started.args.attachments[0], /^\/review\/project-files\//);
      await page.getByRole('tab', { name: '任务会话', exact: true }).click();
      await progressButton.click();
      await progress.getByRole('button', { name: '全部任务', exact: true }).click();
      await page.locator('.project-task-row').filter({ hasText: '形成下一季度产品路线图' }).click();
      if (width === 1440 || width === 420) await page.screenshot({ path: join(output, `${width}-${theme}-running.png`), fullPage: true });
      await page.getByRole('button', { name: '暂停任务', exact: true }).click();
      await page.waitForFunction(() => window.reviewCalls.some(c => c.command === 'agent_cancel' && c.args.sessionId === 'roadmap-session' && c.args.cancelAction === 'pause'));
      await page.getByRole('button', { name: '继续任务', exact: true }).click();
      assert(await page.evaluate(() => window.reviewCalls.some(c => c.command === 'review_open_project_session' && c.args.sessionId === 'roadmap-session')));
      await page.getByRole('button', { name: '返回任务列表' }).click();
      await page.locator('.project-task-row').filter({ hasText: '竞品分析与产品机会点' }).click();
      await page.getByRole('button', { name: '确认验收', exact: true }).click();
      await page.getByRole('dialog', { name: '确认验收任务？' }).getByRole('button', { name: '确认验收', exact: true }).click();
      await page.getByRole('button', { name: '返回任务列表' }).click();
      await page.getByRole('button', { name: '返回任务会话' }).click();
      await progressButton.click();
      await progress.getByRole('region', { name: '已验收' }).getByRole('button', { name: /^竞品分析与产品机会点/ }).waitFor();
      assert.equal(await progress.getByRole('progressbar').getAttribute('value'), '1');
      await progress.getByRole('button', { name: '关闭项目进展' }).click();
      await page.getByRole('button', { name: /更多操作$/ }).first().click();
      await page.getByRole('menuitem', { name: '活动记录' }).click();
      await page.getByRole('textbox', { name: '给项目留个言' }).fill('下周优先验证成果复用流程。');
      await page.getByRole('button', { name: '发布留言' }).click();
      await page.getByText('下周优先验证成果复用流程。', { exact: false }).waitFor();
      await page.getByRole('button', { name: '关闭活动记录' }).click();
      await detailsTrigger.click();
      await page.getByRole('button', { name: '管理项目定时工作' }).click();
      const schedules = page.getByRole('dialog', { name: '任务：项目定时工作' });
      await schedules.getByRole('button', { name: '新建定时工作' }).click();
      await schedules.getByRole('combobox', { name: '工作类型' }).selectOption('custom');
      await schedules.getByRole('textbox', { name: '名称', exact: true }).fill('核对项目成果');
      await schedules.getByRole('button', { name: '保存定时工作' }).click();
      await schedules.getByRole('button', { name: '立即运行' }).waitFor();
      const saved = await page.evaluate(() => window.reviewCalls.find(c => c.command === 'automations_save'));
      assert.equal(saved.args.automation.projectId, 'review-local-project');
      assert.equal(saved.args.automation.projectWeeklyReport, false);
      assert.equal(saved.args.automation.schedule.freq, 'WEEKLY');
      assert.deepEqual(saved.args.automation.skills, ['/review/skills/analysis']);
      assert(await page.evaluate(() => window.reviewCalls.some(c => c.command === 'skills_list' && c.args.cwd === '/review/workspace')));
      await schedules.getByRole('button', { name: '立即运行' }).click();
      await schedules.getByRole('button', { name: '打开任务' }).waitFor();
      await schedules.getByRole('button', { name: '新建定时工作' }).click();
      await schedules.getByRole('combobox', { name: '工作类型' }).selectOption('report');
      assert.equal(await schedules.getByRole('button', { name: '选择文件夹' }).count(), 0);
      await schedules.getByRole('button', { name: '保存定时工作' }).click();
      await schedules.locator('article').filter({ hasText: '项目周报' }).waitFor();
      const report = await page.evaluate(() => window.reviewCalls.find(c => c.command === 'automations_save' && c.args.automation.projectWeeklyReport).args.automation);
      assert.equal(report.projectId, 'review-local-project');
      assert.equal(report.newSessionEachRun, true);
      assert.deepEqual(report.cwds, []);
      assert.deepEqual(report.skills, []);
      assert.deepEqual(report.connectorIds, []);
      await schedules.getByRole('button', { name: '关闭任务详情' }).click();
      await projectDetails.getByRole('button', { name: '关闭项目详情' }).click();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `overflow at ${width}/${theme}`);
      assert.deepEqual(errors, []);
      console.log(`PASS ${width}x${height} ${theme}: @Echo → source → versioned preview; task reference; pause; accept; comment; schedule`);
    } catch (e) { await page.screenshot({ path: join(output, `${width}-${theme}-failure.png`), fullPage: true }); throw e; }
    finally { await page.close(); }
  }
  const emptyPresentations = [];
  for (const width of [1440, 420]) for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    try {
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=projects&theme=${theme}`);
      await page.evaluate(async () => {
        const { useProjectsStore } = await import("/src/stores/projects-store.ts");
        useProjectsStore.getState().setPanelRequest({ kind: "create" });
      });
      const creation = page.getByRole('dialog', { name: '新建项目', exact: true });
      await creation.getByRole('textbox', { name: '项目名称', exact: true }).fill('EchoPilot 产品迭代');
      await creation.getByRole('button', { name: '创建项目', exact: true }).click();
      const discussion = page.getByRole('region', { name: '项目对话', exact: true });
      await discussion.getByRole('heading', { name: '开始项目讨论', exact: true }).waitFor();
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.getByRole('tab', { name: '对话', exact: true }).getAttribute('aria-selected'), 'true');
      const input = discussion.getByRole('textbox', { name: '项目消息', exact: true });
      await discussion.getByRole('button', { name: '提及成员', exact: true }).click();
      assert.equal(await input.inputValue(), '@');
      await input.fill('@Ec');
      await discussion.getByRole('option', { name: /Echo/ }).click();
      assert.equal(await input.inputValue(), '@Echo ');
      await input.fill('');
      assert.ok(await discussion.getByRole('button', { name: '添加项目资料', exact: true }).isVisible());
      assert.equal(await discussion.locator('.project-conversation__empty :is(svg, button)').count(), 0);
      assert.equal(await discussion.getByText('讨论项目目标、背景和下一步安排。', { exact: true }).count(), 1);
      assert.ok(await discussion.locator('.project-conversation__empty').evaluate(element => {
        const box = element.getBoundingClientRect();
        const viewport = element.closest('.project-conversation__scroll').getBoundingClientRect();
        return Math.abs((box.top + box.bottom - viewport.top - viewport.bottom) / 2) < 3;
      }), 'Empty discussion remains centered in the available message area');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      const type = await discussion.locator('.project-conversation__empty h2').evaluate(element => ({
        family: getComputedStyle(element).fontFamily,
        color: getComputedStyle(element).color,
        loaded: document.fonts.check('20px "Noto Sans SC"', element.textContent),
      }));
      assert.match(type.family, /Noto Sans SC/);
      assert.equal(type.loaded, true);
      assert.equal(type.color, theme === 'light' ? 'rgb(36, 36, 36)' : 'rgb(255, 255, 255)');
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('DOM.enable'); await cdp.send('CSS.enable');
      const { root } = await cdp.send('DOM.getDocument');
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.project-conversation__empty h2' });
      const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
      assert.ok(fonts.some(font => font.isCustomFont && /Noto Sans SC/.test(font.familyName)), 'Empty discussion renders the locally bundled Noto font');
      emptyPresentations.push({ width, theme, ...type, fonts });
      await cdp.detach();
      await discussion.locator('.project-conversation__empty').click();
      await page.screenshot({ path: join(output, `${width}-${theme}-empty-discussion.png`), fullPage: true });
      await page.getByRole('button', { name: '项目详情', exact: true }).click();
      const details = page.getByRole(width < 880 ? 'dialog' : 'complementary', { name: '项目详情', exact: true });
      await details.getByRole('heading', { name: '项目文档', exact: true }).waitFor();
      await page.screenshot({ path: join(output, `${width}-${theme}-empty-details.png`), fullPage: true });
      await page.keyboard.press('Escape');
      await details.waitFor({ state: 'hidden' });
      console.log(`PASS ${width}px ${theme}: create project → empty discussion; mention/attachment access; centered local Noto text; details`);
    } catch (error) {
      await page.screenshot({ path: join(output, `${width}-${theme}-empty-failure.png`), fullPage: true });
      throw error;
    } finally { await page.close(); }
  }
  writeFileSync(join(output, 'empty-discussion-fonts.json'), JSON.stringify(emptyPresentations, null, 2));
  for (const [width, theme] of [[420, 'light'], [1280, 'dark']]) {
    const page = await browser.newPage({ viewport: { width, height: 860 } });
    try {
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=projects&theme=${theme}&linked=1&discussionScopes=1`);
      await page.evaluate(async () => {
        const { useProjectsStore } = await import('/src/stores/projects-store.ts');
        useProjectsStore.getState().setActiveProjectId('review-local-project', false, 'conversation');
      });
      const thread = page.getByRole('region', { name: '项目对话', exact: true });
      const input = thread.getByRole('textbox', { name: '项目消息' });
      const localText = '本轮验收使用项目需求说明中的三项关键场景。';
      const sharedText = '这条消息只在组织讨论中显示。';
      await thread.getByText(sharedText).waitFor();
      await input.fill('组织讨论草稿');
      const personal = page.getByRole('button', { name: '本机讨论', exact: true });
      await personal.focus();
      await page.keyboard.press('Enter');
      await thread.getByText(localText).waitFor();
      assert.equal(await thread.getByText(sharedText).count(), 0);
      assert.equal(await input.inputValue(), '');
      await input.fill('本机讨论草稿');
      await page.getByRole('button', { name: '组织讨论', exact: true }).click();
      await thread.getByText(sharedText).waitFor();
      assert.equal(await thread.getByText(localText).count(), 0);
      assert.equal(await input.inputValue(), '组织讨论草稿');
      await personal.click();
      assert.equal(await input.inputValue(), '本机讨论草稿');
      await page.getByRole('tab', { name: '任务会话', exact: true }).click();
      await page.getByRole('tab', { name: '对话', exact: true }).click();
      await thread.getByText(localText).waitFor();
      assert.equal(await input.inputValue(), '本机讨论草稿');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      console.log(`PASS ${width}px ${theme}: independent discussion drafts and scope retained across workbench navigation`);
    } finally { await page.close(); }
  }
  console.log(`Screenshots: ${output}`);
} finally { await browser?.close(); await server.close(); }
