import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUiReviewServer, reviewChromium } from './ui-review-runtime.mjs';

const output = mkdtempSync(join(tmpdir(), 'echo-project-workspace-ui-'));
console.log(`Screenshots: ${output}`);
const server = await createUiReviewServer(0, { fixture: '/scripts/fixtures/expert-project-review.tsx' });
let browser;
const header = page => page.locator('.project-surface-heading');
const projectAction = async (page, name) => {
  await header(page).getByRole('button', { name: /更多操作$/ }).click();
  await page.getByRole('menuitem', { name, exact: true }).click();
};
async function checkProjectComposer(page) {
  const footer = page.locator('.project-home-composer');
  const card = footer.locator('.echo-composer--compact');
  await card.waitFor();
  assert.equal(await footer.locator('.echo-composer__workspace-header, .workspace-picker').count(), 0);
  await footer.locator('.echo-composer__disclaimer').waitFor();
  assert.equal(await card.getByRole('textbox', { name: '输入问题或任务' }).getAttribute('placeholder'), '让 Echo 在这个项目里做什么？');
  assert.equal(await page.getByRole('region', { name: '最近任务', exact: true }).count(), 0);
  const main = await page.locator('.project-workspace-main').boundingBox();
  const bounds = await footer.boundingBox();
  assert.ok(Math.abs(main.y + main.height - bounds.y - bounds.height) <= 1, 'The composer stays at the bottom of the project column');
}

async function composerGeometry(page, mainSelector, footerSelector) {
  const main = await page.locator(mainSelector).boundingBox();
  return page.locator(`${footerSelector} .echo-composer--compact`).evaluate((card, column) => {
    const { x, width, height, bottom, right } = card.getBoundingClientRect();
    const { borderRadius, boxShadow } = getComputedStyle(card);
    return {
      bounds: [x - column.x, column.x + column.width - right, column.y + column.height - bottom, width, height],
      borderRadius, boxShadow,
    };
  }, main);
}
async function checkGroupComposer(page, group) {
  const message = group.getByRole('textbox', { name: '项目消息' });
  const card = group.locator('.project-conversation__composer');
  const focusedBorder = el => getComputedStyle(el).borderColor;
  await page.getByRole('textbox', { name: '输入问题或任务' }).focus();
  const border = await page.locator('.echo-composer--compact').evaluate(focusedBorder);
  await message.focus();
  await page.evaluate(() => document.fonts.ready);
  for (const [left, right] of [
    ['.echo-composer--compact', '.project-conversation__composer'],
    ['.echo-composer__footer', '.project-conversation__tools'],
    ['.echo-composer__disclaimer', '.project-conversation__visibility'],
  ]) {
    const a = await page.locator(left).boundingBox();
    const b = await group.locator(right).boundingBox();
    assert.ok(Math.abs(a.y - b.y) <= 1 && Math.abs(a.height - b.height) <= 1,
      `${right} should match ${left}: ${b.y}/${b.height} vs ${a.y}/${a.height}`);
  }
  assert.equal(await card.evaluate(focusedBorder), border);
  assert.equal(await message.evaluate(el => getComputedStyle(el).resize), 'none');
  const initial = await message.boundingBox();
  await message.fill('群消息\n'.repeat(20));
  assert.ok((await message.boundingBox()).height > initial.height);
  assert.ok(await message.evaluate(el => el.scrollHeight > el.clientHeight));
  await message.fill('');
  assert.equal((await message.boundingBox()).height, initial.height);
}
async function checkProjectGroupSplit(page, group, main, initialWidth, targetWidth) {
  const handle = page.getByRole('separator', { name: '调整项目群宽度' });
  const message = group.getByRole('textbox', { name: '项目消息' });
  const draft = await message.inputValue();
  const assertWidth = async width => {
    const bounds = await group.boundingBox();
    const grip = await handle.boundingBox();
    assert.ok(Math.abs(bounds.width - width) <= 1, `Expected group width ${width}, got ${bounds.width}`);
    assert.ok(Math.abs(grip.x + grip.width / 2 - bounds.x) <= 1, 'Handle follows the group edge');
  };
  await assertWidth(initialWidth);
  const drag = async distance => {
    const box = await handle.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + distance, y, { steps: 4 });
  };
  await message.focus();
  await drag(initialWidth - targetWidth);
  await page.mouse.up();
  await assertWidth(targetWidth);
  assert.equal(await message.evaluate(element => document.activeElement === element), true);
  await drag(60);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await assertWidth(targetWidth);
  await group.getByRole('button', { name: '展开项目群' }).click();
  assert.equal(await main.isVisible(), false);
  assert.equal(await handle.isVisible(), false);
  await group.getByRole('button', { name: '还原项目群' }).click();
  await assertWidth(targetWidth);
  assert.equal(await main.isVisible(), true);
  assert.equal(await message.inputValue(), draft);
}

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
        useProjectsStore.getState().setActiveProjectId('review-local-project', false, 'overview');
      });
      const conversation = page.getByRole('region', { name: '项目对话', exact: true });
      const projectMessage = conversation.getByRole('textbox', { name: '项目消息', exact: true });
      const composer = page.getByRole('textbox', { name: '输入问题或任务' });
      await composer.waitFor();
      assert.equal(await projectMessage.count(), 0);
      assert.equal(await page.getByRole('tablist', { name: '项目内容' }).count(), 0);
      await checkProjectComposer(page);
      if (width === 1280 && theme === 'light') {
        const beforePalette = await page.locator('.project-home-composer .echo-composer').boundingBox();
        await composer.fill('/');
        const palette = page.locator('.project-home-composer .slash-commands');
        await palette.waitFor();
        const menu = await palette.boundingBox();
        assert.ok(menu.y >= 0 && menu.y + menu.height < beforePalette.y, 'The command palette opens above the docked composer');
        await composer.fill('');
      }
      await page.screenshot({ path: join(output, `${width}-${theme}-project-home.png`), fullPage: true });
      const materialsTrigger = header(page).getByRole('button', { name: '资料与成果' });
      assert.ok(await materialsTrigger.locator('svg').isVisible(), 'The materials icon remains visible on narrow windows');
      await materialsTrigger.click();
      const materials = page.getByRole(width < 880 ? 'dialog' : 'complementary', { name: '资料与成果', exact: true });
      await materials.getByRole('button', { name: '需求说明.md', exact: true }).click();
      await page.getByRole('dialog', { name: '预览：需求说明.md' }).waitFor();
      if (width >= 880) {
        await page.getByRole('button', { name: '展开文件预览' }).click();
        assert.equal(await composer.isVisible(), false);
        await page.getByRole('button', { name: '还原文件预览' }).click();
      }
      await page.getByRole('button', { name: '返回上一级' }).click();
      await materials.getByRole('button', { name: '关闭资料与成果' }).click();
      await projectAction(page, '本机讨论');
      const group = page.getByRole(width < 880 ? 'dialog' : 'complementary', { name: '本机讨论' });
      await group.waitFor();
      const composerBox = await composer.boundingBox();
      const groupBox = await group.boundingBox();
      if (width >= 880) {
        assert.ok(composerBox.x + composerBox.width <= groupBox.x + 1, 'Docked group sits alongside the composer');
        await checkProjectComposer(page);
        await checkGroupComposer(page, group);
      }
      else assert.equal(await group.getAttribute('aria-modal'), 'true');
      if (width >= 880) {
        await group.getByRole('button', { name: '展开项目群' }).click();
        assert.equal(await composer.isVisible(), false);
        await group.getByRole('button', { name: '还原项目群' }).click();
      }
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
      await group.getByRole('button', { name: '讨论详情' }).click();
      const projectDetails = page.getByRole(width < 880 ? 'dialog' : 'complementary', { name: '项目详情' });
      await projectDetails.getByRole('heading', { name: '项目文档' }).waitFor();
      assert.equal(await projectDetails.getByRole('button', { name: '活动记录', exact: true }).count(), 0);
      assert.ok(await projectDetails.getByRole('button', { name: '关闭项目详情' }).evaluate(button => button === document.activeElement));
      await page.keyboard.press('Escape');
      await projectDetails.waitFor({ state: 'hidden' });
      if (width === 1440 || width === 420) {
        await projectAction(page, '项目设置');
        const settings = page.getByRole('dialog', { name: '项目设置', exact: true });
        await settings.getByText('高级选项', { exact: true }).click();
        await settings.getByRole('button', { name: '管理项目决定' }).click();
        const decisions = page.getByRole('dialog', { name: /项目决定与经验/ });
        await decisions.getByText(/需求排序统一采用/).first().waitFor();
        await page.keyboard.press('Escape');
        await decisions.waitFor({ state: 'hidden' });
      }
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
      await group.getByRole('button', { name: '关闭本机讨论' }).click();
      await header(page).getByRole('button', { name: /更多操作$/ }).click();
      await page.getByRole('menuitem', { name: '项目设置' }).waitFor();
      assert.equal(await page.getByRole('menuitem', { name: '项目进展', exact: true }).count(), 0);
      assert.equal(await page.getByRole('menuitem', { name: '活动记录', exact: true }).count(), 0);
      await page.keyboard.press('Escape');
      const openTask = taskId => page.evaluate(async taskId => {
        const { useProjectsStore } = await import('/src/stores/projects-store.ts');
        useProjectsStore.getState().setPanelRequest({ kind: 'task', projectId: 'review-local-project', taskId });
      }, taskId);
      await openTask('analysis');
      const task = page.getByRole('region', { name: '任务：竞品分析与产品机会点' });
      await task.getByText('待验收', { exact: true }).waitFor();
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
      await openTask('roadmap');
      await page.getByRole('region', { name: '任务：形成下一季度产品路线图' }).waitFor();
      if (width === 1440 || width === 420) await page.screenshot({ path: join(output, `${width}-${theme}-running.png`), fullPage: true });
      await page.getByRole('button', { name: '暂停任务', exact: true }).click();
      await page.waitForFunction(() => window.reviewCalls.some(c => c.command === 'agent_cancel' && c.args.sessionId === 'roadmap-session' && c.args.cancelAction === 'pause'));
      await page.getByRole('button', { name: '继续任务', exact: true }).click();
      assert(await page.evaluate(() => window.reviewCalls.some(c => c.command === 'review_open_project_session' && c.args.sessionId === 'roadmap-session')));
      await openTask('analysis');
      await page.getByRole('button', { name: '确认验收', exact: true }).click();
      await page.getByRole('dialog', { name: '确认验收任务？' }).getByRole('button', { name: '确认验收', exact: true }).click();
      await task.getByText('已验收', { exact: true }).waitFor();
      await page.getByRole('button', { name: '关闭任务详情' }).click();
      await projectAction(page, '定时工作');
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
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `overflow at ${width}/${theme}`);
      assert.deepEqual(errors, []);
      console.log(`PASS ${width}x${height} ${theme}: @Echo → source → versioned preview; task reference; pause; accept; schedule`);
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
      const creationWidth = (await creation.boundingBox()).width;
      await creation.getByRole('button', { name: '创建项目', exact: true }).click();
      await page.getByRole('textbox', { name: '输入问题或任务' }).waitFor();
      await checkProjectComposer(page);
      await projectAction(page, '项目设置');
      const settings = page.getByRole('dialog', { name: '项目设置', exact: true });
      const directory = settings.getByRole('group', { name: /工作目录/ });
      const changeFolder = directory.getByRole('button', { name: '更换本机文件夹', exact: true });
      const checkDirectory = async label => {
        const status = directory.getByText(label, { exact: true });
        await status.waitFor();
        const box = await directory.boundingBox();
        const text = await status.boundingBox();
        const button = await changeFolder.boundingBox();
        assert.ok(text.y + text.height <= button.y);
        for (const item of [text, button]) {
          assert.ok(Math.abs(item.x + item.width / 2 - (box.x + box.width / 2)) <= 1);
        }
        return { height: box.height, buttonY: button.y };
      };
      const defaultLayout = await checkDirectory('当前使用项目默认目录');
      assert.equal((await settings.boundingBox()).width, creationWidth);
      assert.ok(await settings.locator('.create-colleague-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await page.screenshot({ path: join(output, `${width}-${theme}-project-settings.png`) });
      await changeFolder.click();
      assert.deepEqual(await checkDirectory('workspace'), defaultLayout);
      await settings.getByRole('button', { name: '关闭项目设置' }).click();
      await page.getByRole('button', { name: '舍弃', exact: true }).click();
      await projectAction(page, '本机讨论');
      const discussion = page.getByRole('region', { name: '项目对话', exact: true });
      await discussion.getByRole('heading', { name: '开始项目讨论', exact: true }).waitFor();
      await page.evaluate(() => document.fonts.ready);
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
      await page.getByRole('button', { name: '讨论详情', exact: true }).click();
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
      await projectAction(page, '本机讨论');
      await thread.getByText(localText).waitFor();
      assert.equal(await thread.getByText(sharedText).count(), 0);
      assert.equal(await input.inputValue(), '');
      await input.fill('本机讨论草稿');
      await page.getByRole('button', { name: '切换到项目群', exact: true }).click();
      await thread.getByText(sharedText).waitFor();
      assert.equal(await thread.getByText(localText).count(), 0);
      assert.equal(await input.inputValue(), '组织讨论草稿');
      await projectAction(page, '本机讨论');
      assert.equal(await input.inputValue(), '本机讨论草稿');
      await page.getByRole('button', { name: '关闭本机讨论', exact: true }).click();
      await projectAction(page, '活动记录');
      await page.getByRole('textbox', { name: '给项目留个言' }).fill('下周优先验证成果复用流程。');
      await page.getByRole('button', { name: '发布留言' }).click();
      await page.getByText('下周优先验证成果复用流程。', { exact: false }).waitFor();
      await page.screenshot({ path: join(output, `${width}-${theme}-activity.png`), fullPage: true });
      await page.getByRole('button', { name: '关闭活动记录' }).click();
      await projectAction(page, '本机讨论');
      await thread.getByText(localText).waitFor();
      assert.equal(await input.inputValue(), '本机讨论草稿');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      console.log(`PASS ${width}px ${theme}: independent discussion drafts and scope retained across workbench navigation`);
    } finally { await page.close(); }
  }
  for (const width of [420, 1280]) {
    const page = await browser.newPage({viewport:{width,height:850}});
    page.setDefaultTimeout(18000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const review = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review?linked=1&discussionScopes=1`;
      await page.goto(`${review}&surface=projects`);
      await page.evaluate(async () => {
        const { useProjectsStore } = await import('/src/stores/projects-store.ts');
        useProjectsStore.getState().setActiveProjectId('review-local-project', false, 'overview');
      });
      await checkProjectComposer(page);
      await page.evaluate(() => document.fonts.ready);
      const projectComposer = await composerGeometry(page, '.project-workspace-main', '.project-home-composer');
      await header(page).getByRole('button', { name: '项目群' }).click();
      const homeGroup = page.getByRole(width < 880 ? 'dialog' : 'complementary', { name: '项目群', exact: true });
      if (width >= 880) await checkGroupComposer(page, homeGroup);
      await homeGroup.getByRole('textbox', { name: '项目消息' }).fill('首页群聊草稿');
      if (width >= 880) await checkProjectGroupSplit(page, homeGroup, page.locator('.project-workspace-main'), 444, 566);
      else assert.equal(await page.getByRole('separator', { name: '调整项目群宽度' }).count(), 0);
      await page.goto(`${review}&surface=project-task`);
      await page.locator('.chatview__footer .echo-composer--compact').waitFor();
      await page.evaluate(() => document.fonts.ready);
      const taskComposer = await composerGeometry(page, '.chatview__main', '.chatview__footer');
      assert.equal(projectComposer.borderRadius, taskComposer.borderRadius);
      assert.equal(projectComposer.boxShadow, taskComposer.boxShadow);
      for (const [i, value] of projectComposer.bounds.entries()) {
        assert.ok(Math.abs(value - taskComposer.bounds[i]) <= 1,
          `Project and task input geometry at ${width}px: ${projectComposer.bounds} vs ${taskComposer.bounds}`);
      }
      const toggle = page.locator('.session-header').getByRole('button', {name:'项目群'});
      await toggle.waitFor();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      await toggle.click();
      const group = page.getByRole(width < 880 ? 'dialog' : 'complementary', {name:'项目群',exact:true});
      const draft = group.getByRole('textbox', {name:'项目消息'});
      if (width >= 880) await checkGroupComposer(page, group);
      await draft.fill('暂存项目群草稿');
      const task = await page.locator('.chatview__main').boundingBox();
      const groupBounds = await group.boundingBox();
      if (width >= 880) {
        assert.ok(task.x + task.width <= groupBounds.x + 1, 'Task and project group fit side by side');
        await checkProjectGroupSplit(page, group, page.locator('.chatview__main'), 566, 480);
      } else assert.equal(await page.getByRole('separator', { name: '调整项目群宽度' }).count(), 0);
      await group.getByRole('button', {name:'查看文档 核对资料.md 版本 1'}).click();
      await page.getByRole('dialog', {name:'预览：核对资料.md'}).getByText('核对资料原文').waitFor();
      await page.keyboard.press('Escape');
      await group.waitFor();
      assert.equal(await draft.inputValue(), '暂存项目群草稿');
      await page.screenshot({ path: join(output, `${width}-task-project-group.png`), fullPage: true });
      await group.getByRole('button', {name:'关闭项目群'}).click();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      await toggle.click();
      assert.equal(await draft.inputValue(), '暂存项目群草稿');
      if (width >= 880) {
        await draft.fill('');
        await page.evaluate(async () => {
          const { applyFontSize, MAX_FONT_SIZE } = await import('/src/lib/font-size.ts');
          applyFontSize(MAX_FONT_SIZE);
        });
        const handle = page.getByRole('separator', { name: '调整项目群宽度' });
        for (let i = 0; i < 7; i++) await handle.press('ArrowRight');
        assert.equal(await handle.getAttribute('aria-valuenow'), await handle.getAttribute('aria-valuemin'));
        await checkGroupComposer(page, group);
      }
      assert.deepEqual(errors, []);
      console.log(`PASS ${width}px task workbench group, file preview and draft restore`);
    } finally { await page.close(); }
  }
  console.log(`Screenshots: ${output}`);
} finally { await browser?.close(); await server.close(); }
