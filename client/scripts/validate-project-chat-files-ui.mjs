import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUiReviewServer, reviewChromium } from './ui-review-runtime.mjs';

const output = mkdtempSync(join(tmpdir(), 'echo-group-files-'));
console.log('Screenshots', output);
const server = await createUiReviewServer(0, { fixture: '/scripts/fixtures/expert-project-review.tsx' });
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
  for (const [width, theme] of [[1440, 'light'], [1280, 'dark'], [420, 'light']]) {
    const v2 = width !== 1440;
    const page = await browser.newPage({ viewport: { width, height: 850 } });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const shot = label => page.screenshot({ path: join(output, width + '-' + label + '.png') });
    const sendCount = () => page.evaluate(() => window.reviewCalls.filter(call => call.args?.action === 'sendConversationMessage').length);
    try {
      await page.goto('http://127.0.0.1:' + server.httpServer.address().port +
        '/__ui-review?surface=project-task&linked=1&discussionScopes=1&groupSettings&chatFiles&echoAnalysis&theme=' + theme + (v2 ? '&documentPlan' : ''), {timeout:90000});
      const main = page.locator('.chatview__footer').getByRole('textbox', {name:'输入问题或任务'});
      await main.fill('再补上退款失败时的处理方式。');
      const png = await page.locator('.chatview__main table').first().screenshot();
      const toggle = page.locator('.session-header').getByRole('button', { name: '项目群' });
      await toggle.click();
      const group = page.getByRole(width < 880 ? 'dialog' : 'complementary', {name:'项目群',exact:true});
      const draft = group.getByRole('textbox', {name:'项目消息'});
      await draft.waitFor();
      await page.waitForFunction(() => document.activeElement?.matches('.project-conversation textarea'));
      const pasteScreenshot = () => page.evaluate(base64 => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], '评审截图.png', {type:'image/png'}));
        document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles:true, cancelable:true }));
      }, png.toString('base64'));
      await pasteScreenshot();
      const preview = group.getByRole('button', {name:'预览评审截图.png'});
      await preview.waitFor();
      await draft.fill('请帮忙确认一下，这样区分退款状态清楚吗？');
      await shot('draft');
      await preview.click();
      const modal = page.getByRole('dialog', {name:'评审截图.png'});
      await modal.waitFor();
      await page.keyboard.press('Escape');
      await modal.waitFor({state:'hidden'});
      for (const name of ['项目成员', '群设置']) {
        await group.getByRole('button', {name,exact:true}).click();
        const dialog = page.getByRole('dialog', {name,exact:true});
        await dialog.waitFor();
        if (name === '群设置') {
          const hosts = dialog.getByText(/chat.example.*image.example.*ocr.example/);
          await hosts.waitFor();
          const services = await hosts.boundingBox();
          const actions = await dialog.locator('.create-colleague-footer').boundingBox();
          assert.ok(services.y + services.height <= actions.y, '在当前视口直接显示附件接收服务');
        }
        if (width === 1440) await shot(name);
        await page.keyboard.press('Escape');
        await dialog.waitFor({state:'hidden'});
        assert.equal(await draft.inputValue(), '请帮忙确认一下，这样区分退款状态清楚吗？');
      }
      await group.getByRole('button',{name:'关闭项目群'}).click();
      await toggle.click();
      await preview.waitFor();
      assert.equal(await sendCount(), 0);
      await group.getByRole('button', { name: '发送项目消息' }).click();
      const thumbnail = group.getByRole('button', { name: '查看大图 评审截图.png' });
      await thumbnail.locator('img').waitFor();
      await thumbnail.locator('img').evaluate(image => image.decode());
      assert.equal(await sendCount(), 1);
      assert.equal(await draft.inputValue(), '');
      assert.equal(await preview.count(), 0);
      assert.equal(await main.inputValue(), '再补上退款失败时的处理方式。');
      assert.equal(await page.locator('.chatview__footer').getByText('评审截图.png').count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      await shot('sent');
      await thumbnail.click();
      await modal.waitFor();
      await page.keyboard.press('Escape');
      await modal.waitFor({state:'hidden'});
      await group.waitFor();
      await page.setViewportSize({ width, height: 1250 });
      const scroll = group.locator('.project-conversation__scroll');
      await scroll.evaluate(element => new Promise(resolve => requestAnimationFrame(() => {
        element.scrollTop = element.scrollHeight;
        requestAnimationFrame(() => resolve());
      })));
      assert.equal(await scroll.evaluate(element => element.scrollTop), 0,
        'When all messages fit, the composer must not introduce a blank scroll range');
      const requests = () => page.evaluate(() => window.reviewCalls
        .filter(call => call.args?.action === 'sendConversationMessage').map(call => call.args.body.echoRequest ?? null));
      assert.deepEqual(await requests(), [null]);
      await page.setViewportSize({ width, height: 850 });
      await draft.fill('@Echo 截图里有哪几种退款状态？');
      await pasteScreenshot();
      const file = group.getByRole('checkbox', {name:/本次交给 Echo.*评审截图/});
      await file.waitFor();
      assert.ok(await file.isChecked());
      const auxiliary = group.getByRole('checkbox',{name:/image.example/});
      if (v2) {
        await group.getByRole('radio',{name:'仅文字'}).check();
        assert.equal(await auxiliary.count(),0);
        await group.getByRole('radio',{name:'自动'}).check();
        await auxiliary.check();
      }
      const extra = group.getByRole('checkbox', {name:/ocr.example/});
      assert.ok(!await extra.isChecked());
      await extra.check();
      await file.uncheck();
      assert.equal(await extra.count(), 0);
      await file.check();
      if (v2) {
        assert.ok(!await auxiliary.isChecked());
        await auxiliary.check();
      }
      assert.ok(!await extra.isChecked());
      await extra.check();
      await shot('analysis');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      await group.getByRole('button', {name:'发送项目消息'}).click();
      await file.waitFor({state:'detached'});
      const sent = await requests();
      assert.equal(sent.length, 2);
      assert.deepEqual(sent[1].inputs, [{source:'upload', index:0}]);
      assert.equal(sent[1].ocrFallbackHost, 'ocr.example');
      assert.equal(sent[1].version, v2 ? 2 : 1);
      if (v2) assert.deepEqual(sent[1].allowedTransfers.map(g => g.recipient), ['main','vision','ocr']);
      assert.equal(await main.inputValue(), '再补上退款失败时的处理方式。');
      assert.deepEqual(errors, []);
      console.log('PASS', width, theme, 'paste, preview, dialogs, drafts, share, analysis and OCR selection');
    } catch (e) {
      await shot('error');
      console.log(errors, await page.locator('body').innerText());
      throw e;
    } finally { await page.close(); }
  }
} finally { await browser?.close(); await server.close(); }
