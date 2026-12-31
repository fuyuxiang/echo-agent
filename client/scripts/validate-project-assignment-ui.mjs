import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUiReviewServer, reviewChromium } from './ui-review-runtime.mjs';

const output = mkdtempSync(join(tmpdir(), 'echo-project-assignment-ui-'));
console.log('Screenshots:', output);
const server = await createUiReviewServer(0, { fixture: '/scripts/fixtures/expert-project-review.tsx' });
let browser;
async function openProgress(page) {
  await page.locator('.project-surface-heading').getByRole('button', { name: /更多操作$/ }).click();
  await page.getByRole('menuitem', { name: '项目进展', exact: true }).click();
}
try {
  const chromium = await reviewChromium();
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const executablePath = process.env.CHROME_BIN || (!existsSync(chromium.executablePath()) && existsSync(macChrome) ? macChrome : undefined);
  browser = await chromium.launch({ headless: true, executablePath });
  for (const [width, height, theme] of [[1440, 900, 'light'], [1280, 720, 'dark'], [420, 830, 'light']]) {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    page.setDefaultTimeout(12000);
    page.on('pageerror', error => errors.push(error.message));
    const centered = async name => {
      const box = await page.getByRole('dialog', { name, exact: true }).boundingBox();
      assert.ok(box && Math.abs(box.x + box.width / 2 - width / 2) <= 1 &&
        Math.abs(box.y + box.height / 2 - height / 2) <= 1, name + ' 应在窗口居中');
    };
    const shot = async label => {
      await page.screenshot({ path: join(output, width + '-' + theme + '-' + label + '.png') });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, label + ' viewport overflow');
    };
    try {
      const loseReceipt = theme === 'dark';
      await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/__ui-review?surface=assignment&linked=1&groupSettings&theme=' + theme + (loseReceipt ? '&loseReceipt' : ''), { timeout: 90000 });
      await page.evaluate(async () => {
        const { useProjectsStore } = await import('/src/stores/projects-store.ts');
        useProjectsStore.getState().setActiveProjectId('review-local-project', false, 'conversation');
      });
      const chat = page.getByRole('region', { name: '项目对话', exact: true });
      await chat.getByText(/周五评审项目协作方案/).waitFor({ timeout: 15000 });
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.getByRole('tablist', { name: '项目内容' }).count(), 0);
      const panel = page.getByRole('dialog', { name: '项目成员', exact: true });
      const settings = page.getByRole('dialog', { name: '群设置', exact: true });
      const experts = page.getByRole('dialog', { name: 'AI 专家', exact: true });
      const composer = chat.getByRole('textbox', { name: '项目消息', exact: true });
      await composer.fill('保留群草稿');
      await page.evaluate(() => {
        const ipc = window.__TAURI_INTERNALS__;
        const invoke = ipc.invoke;
        ipc.invoke = async (command, args) => {
          if (command === 'org_project_request' && args.action === 'conversationSettings') {
            ipc.invoke = invoke;
            await new Promise(resolve => { window.releaseGroupSettings = resolve; });
          }
          return invoke(command, args);
        };
      });
      await page.getByRole('button', { name: '群设置', exact: true }).click();
      await settings.getByRole('status').filter({ hasText: '正在读取模型和知识范围' }).waitFor();
      const skeleton = settings.locator('.project-group-skeleton');
      assert.ok(await skeleton.first().isVisible());
      assert.ok(await settings.getByRole('button', { name: '保存', exact: true }).isDisabled());
      const loadingBounds = await settings.boundingBox();
      const knowledge = settings.locator('.project-conversation-knowledge');
      const footer = settings.locator('.create-colleague-footer button').first();
      const loadingKnowledge = await knowledge.boundingBox();
      const loadingAction = await footer.boundingBox();
      await shot('group-settings-loading');
      await page.evaluate(() => window.releaseGroupSettings());
      await settings.getByRole('checkbox', { name: '团队设计规范' }).waitFor();
      assert.equal(await skeleton.count(), 0);
      assert.deepEqual(await settings.boundingBox(), loadingBounds, '群设置加载完成后弹窗位置与尺寸应保持不变');
      assert.deepEqual(await knowledge.boundingBox(), loadingKnowledge, '两行知识选项应与骨架高度一致');
      assert.deepEqual(await footer.boundingBox(), loadingAction, '群设置底部按钮不应横移');
      await shot('group-settings');
      await settings.getByRole('button', { name: /项目成员/ }).click();
      await panel.getByRole('button', { name: /林夏/ }).waitFor();
      assert.ok(await chat.isVisible());
      await panel.getByRole('button', { name: '返回上一级' }).click();
      await settings.getByRole('button', { name: '取消' }).click();
      await page.getByRole('button', { name: '项目成员', exact: true }).click();
      await panel.getByRole('button', { name: /林夏/ }).waitFor();
      assert.ok(await chat.isVisible());
      await shot('team-discussion');
      if (width === 1440) {
        await panel.getByRole('button', { name: '邀请同事', exact: true }).click();
        const invite = page.getByRole('dialog', { name: '项目参与者' });
        await invite.getByRole('searchbox').fill('李明');
        await invite.getByRole('button', { name: /李明/ }).waitFor();
        await shot('invite');
        await invite.getByRole('button', { name: '关闭参与者' }).click();
        await panel.getByRole('button', { name: '关闭项目成员' }).click();
        await page.getByRole('button', { name: '群设置', exact: true }).click();
        await settings.getByRole('button', { name: /AI 专家/ }).click();
        await experts.getByRole('button', { name: '添加专家' }).click();
        const add = page.getByRole('dialog', { name: '添加项目专家' });
        await add.getByRole('combobox').first().selectOption({ label: '业务分析师' });
        await add.getByRole('textbox', { name: '项目职责' }).fill('核对需求与验收依据');
        await shot('expert-add');
        await add.getByRole('button', { name: '预览共享内容' }).click();
        const publish = page.getByRole('dialog', { name: '发布项目专家' });
        await publish.getByRole('button', { name: '发布到本项目' }).click();
        await experts.getByRole('button', { name: /业务分析师/ }).waitFor();
        await experts.getByRole('button', { name: '关闭AI 专家' }).click();
      } else await page.keyboard.press('Escape');
      assert.equal(await composer.inputValue(), '保留群草稿');
      await composer.fill('@');
      await chat.getByRole('option', { name: /产品专家/ }).waitFor();
      await chat.getByRole('option', { name: /林夏/ }).waitFor();
      await shot('mentions');
      await composer.press('Escape');
      await composer.fill('@Echo 周五要进行产品评审。林夏负责竞品调研，陈昊负责技术方案。两份材料完成后，由 Echo 汇总评审简报，最后由我审核。请整理任务分工。');
      await chat.getByRole('button', { name: '发送项目消息' }).click();
      const proposal = chat.getByRole('region', { name: '任务分工建议' });
      await proposal.getByText('汇总评审简报', { exact: true }).waitFor();
      await proposal.scrollIntoViewIfNeeded();
      assert.ok(await proposal.evaluate(e => e.clientWidth >= e.parentElement.clientWidth * .85 && e.scrollWidth <= e.clientWidth + 1), 'Assignment card must fit its message body');
      await shot('proposal');
      assert.equal(await page.evaluate(() => window.reviewCalls.filter(c => ['createAssignments','createTask'].includes(c.args.action)).length), 0);
      await proposal.getByRole('button', { name: '调整分工' }).click();
      const editor = page.getByRole('dialog', { name: '确认任务分工' });
      await editor.getByLabel('任务 1 截止日期').fill('2027-01-06');
      await editor.getByLabel('任务 2 截止日期').fill('2027-01-07');
      await editor.getByLabel('任务 3 截止日期').fill('2027-01-08');
      assert.equal(await editor.getByLabel('任务 1 负责人').inputValue(), 'lin');
      assert.equal(await editor.getByLabel('任务 3 执行方式').inputValue(), 'echo');
      assert.ok(await editor.evaluate(e => e.scrollWidth <= e.clientWidth + 1));
      await shot('assignment-editor');
      await editor.getByRole('button', { name: '确认并分配' }).click();
      if (loseReceipt) {
        await editor.getByText(/未收到回执/).first().waitFor();
        await shot('retry-batch');
        await editor.getByRole('button', { name: '确认并分配' }).click();
      }
      await editor.waitFor({ state: 'hidden' });
      const requests = await page.evaluate(() => window.reviewCalls.filter(c => c.args.action === 'createAssignments').map(c => c.args.body));
      assert.equal(requests.length, loseReceipt ? 2 : 1);
      if (loseReceipt) assert.deepEqual(requests[0], requests[1]);
      assert.match(requests[0].clientRequestId, /^[a-f0-9-]{36}$/);
      const creates = requests[0].tasks;
      assert.equal(creates.length, 3);
      assert.deepEqual(creates.map(t => t.assigneeId), ['lin', 'chen', 'a']);
      assert.ok(creates.every(t => t.sourceMessageIds.length));
      assert.equal(creates[2].dueAt, '2027-01-08');
      assert.deepEqual(creates[2].dependencyIds, creates.slice(0, 2).map(t => t.id));
      assert.equal(await page.evaluate(() => window.reviewCalls.filter(c => c.args.action === 'planAssignments').length), 1);
      await chat.getByText('等待前置任务', { exact: true }).first().waitFor();
      await shot('linked-cards');
      if (width === 1440) {
        await page.getByRole('button', { name: '项目成员', exact: true }).click();
        await panel.getByRole('button', { name: /林夏/ }).click();
        const member = page.getByRole('dialog', { name: '成员详情' });
        await member.getByRole('button', { name: /补齐竞品调研/ }).waitFor();
        await shot('member');
        await member.getByRole('button', { name: '返回上一级' }).click();
        await panel.getByRole('button', { name: '关闭项目成员' }).click();
        await page.getByRole('button', { name: '群设置', exact: true }).click();
        await settings.getByRole('button', { name: /AI 专家/ }).click();
        await experts.getByRole('button', { name: /产品专家/ }).click();
        const expert = page.getByRole('dialog', { name: '专家详情' });
        await expert.getByRole('button', { name: /补齐竞品调研/ }).waitFor();
        await shot('expert');
        await expert.getByRole('button', { name: '返回上一级' }).click();
        await experts.getByRole('button', { name: '关闭AI 专家' }).click();
      }
      await openProgress(page);
      const tasks = page.locator('.project-progress-row');
      assert.equal(await tasks.count(), 3);
      await tasks.filter({ hasText: '汇总评审简报' }).click();
      const detail = page.getByRole('dialog', { name: '任务详情' }).or(page.getByRole('complementary', { name: '任务详情' }));
      await detail.getByRole('heading', { name: '前置任务' }).waitFor();
      assert.equal(await detail.getByRole('button', { name: '开始执行', exact: true }).isEnabled({ timeout: 500 }).catch(() => false), false);
      await shot('task-dependencies');
      await detail.getByRole('button', { name: '查看来源讨论' }).click();
      await page.waitForFunction(() => !!document.activeElement?.getAttribute('data-msg-id'));
      await shot('source');
      // Inject a test-only run receipt and archived artifact after checking
      // that no assignment implicitly started execution.
      assert.equal(await page.evaluate(() => window.reviewCalls.filter(c => c.command === 'review_start_project_task').length), 0);
      const summary = await page.evaluate(() => window.reviewLoadSubmission());
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      const card = chat.getByRole('article', { name: '任务进度' }).filter({ hasText: '汇总评审简报' });
      await card.getByText('已生成', { exact: true }).waitFor();
      await card.scrollIntoViewIfNeeded();
      const latest = chat.getByRole('button', { name: /返回最新消息|有新消息 · 返回底部/ });
      if (await latest.isVisible()) await latest.click();
      await shot('generated');
      await card.getByRole('button', { name: '预览文件' }).click();
      const preview = page.getByRole('dialog', { name: '预览：项目协作评审简报.md' });
      await preview.getByText(/汇总简报应能追溯两份来源材料/).first().waitFor();
      const calls = key => page.evaluate(key => window.reviewCalls
        .filter(c => c.command === key || c.args.action === key).map(c => c.args.request ?? c.args), key);
      await preview.getByText(/送审后不会直接发布到群里/).waitFor();
      assert.deepEqual(await calls('org_project_submit_delivery'), []);
      assert.equal(await preview.getByRole('button', { name: /确认验收|发布到项目讨论/ }).count(), 0);
      await centered('文件预览');
      await shot('local-preview');
      await page.keyboard.press('Escape');
      await preview.waitFor({ state: 'hidden' });
      assert.deepEqual(await calls('org_project_submit_delivery'), []);
      await card.getByRole('button', { name: '预览文件' }).click();
      await preview.getByRole('button', { name: '确认送审' }).click();
      await preview.getByText(/已送审，仅提交人和审核人可见/).waitFor();
      const submitted = await calls('org_project_submit_delivery');
      assert.equal(submitted.length, 1);
      assert.equal(submitted[0].taskId, summary);
      assert.equal(submitted[0].expectedFileRevision, 'a'.repeat(64));
      assert.equal((await calls('projects_review_revision')).length, 4);
      assert.deepEqual(await calls('reviewDelivery'), []);
      assert.deepEqual(await calls('publishDelivery'), []);
      await shot('submitted');
      await page.getByRole('button', { name: '关闭文件预览' }).click();
      await card.getByText('审核中', { exact: true }).waitFor();
      await card.getByRole('button', { name: '执行记录与成果' }).click();
      await detail.getByText(/待审核 · 仅提交人和审核人可见/).waitFor();
      await detail.getByRole('button', { name: /V1 · 项目协作评审简报.md/ }).click();
      const review = detail.getByRole('region', { name: /成果预览/ });
      await review.getByText(/汇总简报应能追溯两份来源材料/).first().waitFor();
      await review.getByRole('button', { name: '退回修改' }).waitFor();
      await centered('任务详情');
      await shot('review');
      await review.getByRole('button', { name: '确认验收' }).click();
      const confirm = page.getByRole('dialog', { name: '确认验收任务？' });
      await confirm.getByText(/审核通过后仍需单独发布/).waitFor();
      await confirm.getByRole('button', { name: '确认验收' }).click();
      await detail.getByRole('button', { name: '发布到项目讨论' }).waitFor();
      const approved = await calls('reviewDelivery');
      assert.equal(approved.length, 1);
      assert.equal(approved[0].resourceId, summary);
      assert.equal(approved[0].body.decision, 'accepted');
      assert.equal(approved[0].body.deliveryId, (await calls('org_project_read_delivery'))[0].deliveryId);
      assert.equal(approved[0].body.expectedRevision, submitted[0].expectedRevision + 1);
      await shot('approved');
      await detail.getByRole('button', { name: '发布到项目讨论' }).click();
      const publish = page.getByRole('dialog', { name: '发布到项目讨论？' });
      await publish.getByText(/全部项目成员均可查看/).waitFor();
      await shot('publish');
      assert.deepEqual(await calls('publishDelivery'), []);
      await publish.getByRole('button', { name: '发布成果' }).click();
      await detail.getByRole('button', { name: '查看发布讨论' }).click();
      const reply = chat.locator('article[data-author="system"]').filter({ hasText: '任务成果已审核通过并发布到项目资料' });
      await reply.waitFor();
      const posted = await calls('publishDelivery');
      assert.equal(posted.length, 1);
      assert.equal(posted[0].resourceId, summary);
      assert.equal(posted[0].body.deliveryId, approved[0].body.deliveryId);
      assert.equal(posted[0].body.expectedRevision, approved[0].body.expectedRevision + 1);
      const ids = [submitted[0].clientRequestId, approved[0].body.clientRequestId, posted[0].body.clientRequestId];
      assert.ok(ids.every(id => /^[a-f0-9-]{36}$/.test(id)));
      assert.equal(new Set(ids).size, 3);
      assert.deepEqual(await calls('updateTask'), []);
      assert.deepEqual(await calls('org_project_publish_discussion_output'), []);
      await reply.scrollIntoViewIfNeeded();
      await shot('published');
      await reply.locator('button.project-conversation__quoted').click();
      await page.waitForFunction(id => document.activeElement?.dataset.msgId === id, creates[2].sourceMessageIds.at(-1));
      await page.getByRole('button', { name: '项目文件', exact: true }).click();
      await page.getByRole('tab', { name: /任务成果/ }).click();
      await page.locator('.project-library-row').filter({ hasText: '已发布' }).filter({ hasText: '项目协作评审简报.md' }).waitFor();
      await shot('published-history');
      await page.getByRole('tab', { name: /项目文档/ }).click();
      await page.locator('.project-library-row').filter({ hasText: '可检索' }).filter({ hasText: '项目协作评审简报.md' })
        .getByRole('button', { name: '项目协作评审简报.md', exact: true }).click();
      await preview.getByText(/汇总简报应能追溯两份来源材料/).first().waitFor();
      await preview.getByText(/项目成员可见/).waitFor();
      await shot('published-file');
      assert.deepEqual(errors, []);
    } catch (error) {
      console.error(errors, (await page.locator('body').innerText()).slice(-1800));
      await shot('failure');
      throw error;
    } finally {
      await page.close();
    }
  }
  console.log('Project assignment UI passed with controlled IPC');
} finally {
  await browser?.close();
  await server.close();
}
