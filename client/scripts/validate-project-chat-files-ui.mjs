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
  for (const [width, theme] of [[1440, 'light'], [1280, 'dark'], [420, 'light'], [360, 'dark'], [444, 'light'], [680, 'dark']]) {
    const page = await browser.newPage({ viewport: { width, height: 850 } });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const shot = label => page.screenshot({ path: join(output, width + '-' + label + '.png') });
    const sendCount = () => page.evaluate(() => window.reviewCalls.filter(call => call.args?.action === 'sendConversationMessage').length);
    try {
      await page.goto('http://127.0.0.1:' + server.httpServer.address().port +
        '/__ui-review?surface=project-task&linked=1&discussionScopes=1&groupSettings&chatFiles&echoAnalysis&theme=' + theme + '&documentPlan', {timeout:90000});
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
      await draft.fill('@Ec');
      await draft.press('Enter');
      assert.equal(await draft.inputValue(), '@Echo ');
      assert.equal(await group.getByRole('button', {name:'移除提及 @Echo'}).count(), 0);
      const editor = group.locator('.project-conversation__editor');
      assert.ok(await editor.locator('mark').evaluate(node => {
        const style = getComputedStyle(node);
        return style.color === getComputedStyle(node.parentElement).color && style.backgroundColor === 'rgba(0, 0, 0, 0)'
          && parseFloat(style.webkitTextStrokeWidth) > 0;
      }), '@Echo 用正文颜色加粗，不改变排版宽度');
      await editor.screenshot({ path: join(output, width + '-mention.png') });
      await draft.press('Backspace');
      assert.equal(await draft.inputValue(), '');
      await draft.press('ControlOrMeta+z');
      assert.equal(await draft.inputValue(), '@Echo ');
      await draft.evaluate(input => input.setSelectionRange(6, 6));
      await draft.press('Backspace');
      assert.equal(await draft.inputValue(), '', '撤销后仍整块删除');
      await draft.fill('看看，@Echo你好');
      await draft.evaluate(input => input.setSelectionRange(3, 3));
      await draft.press('ArrowRight');
      assert.equal(await draft.evaluate(input => input.selectionStart), 8, '方向键跨过整个提及');
      await draft.press('Shift+ArrowLeft');
      await page.keyboard.insertText('收到');
      assert.equal(await draft.inputValue(), '看看，收到你好', '替换选中的提及不留下残片');
      const longDraft = '检查多行内容是否对齐。'.repeat(50) + '\n@Echo 末行';
      await draft.fill(longDraft);
      await draft.evaluate(input => { input.scrollTop = input.scrollHeight; });
      await page.waitForFunction(() => {
        const input = document.querySelector('.project-conversation__editor textarea');
        return input.scrollTop > 0 && input.previousElementSibling.scrollTop === input.scrollTop;
      });
      await editor.screenshot({ path: join(output, width + '-scroll.png') });
      assert.ok(await preview.isVisible());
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
          const hosts = dialog.getByText(/chat.example.*已验证可识图/);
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
      const settings = group.getByRole('button', {name:/附件分析/});
      await settings.waitFor();
      assert.equal(await settings.getAttribute('aria-expanded'), 'false');
      assert.equal(await group.getByText(/image.example/).count(), 0);
      await settings.click();
      const file = group.getByRole('checkbox', {name:/本次交给 Echo.*评审截图/});
      await file.waitFor();
      assert.ok(await file.isChecked());
      assert.equal(await group.getByRole('checkbox',{name:/image.example|ocr.example|辅助识图/}).count(), 0);
      await group.getByRole('radio',{name:'仅文字'}).check();
      await group.getByRole('radio',{name:'自动'}).check();
      await file.uncheck();
      await file.check();
      await shot('analysis');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      await group.getByRole('button', {name:'发送项目消息'}).click();
      await file.waitFor({state:'detached'});
      const sent = await requests();
      assert.equal(sent.length, 2);
      assert.deepEqual(sent[1].inputs, [{source:'upload', index:0}]);
      assert.equal(sent[1].ocrFallbackHost, undefined);
      assert.equal(sent[1].version, 2);
      assert.deepEqual(sent[1].allowedTransfers.map(g => g.recipient), ['main']);
      assert.equal(await main.inputValue(), '再补上退款失败时的处理方式。');
      const report = '订单状态核对与退款申请处理流程说明（评审版）.pdf';
      await draft.fill('@Echo 帮我核对截图与文档中的退款规则。');
      await pasteScreenshot();
      await draft.evaluate((input, name) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File(['%PDF-1.4'], name, {type:'application/pdf'}));
        input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles:true, cancelable:true }));
      }, report);
      const chips = group.locator('.project-chat-drafts');
      await chips.getByText(report).waitFor();
      const cards = await chips.locator('.project-chat-draft').evaluateAll(items => items.map(item => item.getBoundingClientRect().y));
      assert.equal(cards.length, 2);
      assert.ok(await chips.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'待发附件不横向溢出');
      assert.equal(cards[0], cards[1], '图片和文档并排显示');
      assert.equal(await settings.getAttribute('aria-expanded'), 'false');
      await group.screenshot({path: join(output, width + '-attachments.png')});
      await group.locator('.project-conversation__composer').screenshot({path: join(output, width + '-composer.png')});
      await draft.fill('补充截图和文档，供大家一起核对。');
      await pasteScreenshot();
      await chips.getByRole('button', {name:/预览/}).nth(1).waitFor();
      await pasteScreenshot();
      await chips.getByRole('button', {name:/预览/}).nth(2).waitFor();
      await chips.getByRole('button', {name:/移除评审截图/}).first().click();
      await group.getByRole('button', {name:'发送项目消息'}).click();
      const album = group.getByRole('article').filter({hasText:report});
      await album.getByRole('button', {name: new RegExp(report)}).waitFor();
      const photos = album.getByRole('button', {name:/查看大图/});
      assert.equal(await photos.count(), 2);
      await album.scrollIntoViewIfNeeded();
      await photos.nth(1).locator('img').waitFor();
      await photos.locator('img').evaluateAll(images => Promise.all(images.map(image => image.decode())));
      assert.equal((await photos.first().boundingBox()).y, (await photos.nth(1).boundingBox()).y);
      assert.ok(await photos.locator('img').evaluateAll(images => images.every(image =>
        getComputedStyle(image).objectFit === 'contain')), '群消息里的图片保留完整画面');
      assert.ok(await album.evaluate(item => item.scrollWidth <= item.clientWidth + 1));
      const layout = await album.evaluate(node => {
        const rect = sel => node.querySelector(sel).getBoundingClientRect();
        const files = rect('.project-chat-files'), body = rect('.project-conversation__text');
        return [!!node.dataset.own, !node.querySelector('.project-conversation__avatar'), files.bottom <= body.top,
          Math.abs(body.right - files.right) < 1.5, Math.abs(body.right - node.getBoundingClientRect().right) < 1.5];
      });
      assert.deepEqual(layout, [true,true,true,true,true], "B 版本人靠右，附件在正文上方");
      await album.screenshot({path: join(output, width + '-files.png')});
      assert.deepEqual(errors, []);
      console.log('PASS', width, theme, 'paste, preview, dialogs, drafts, share, main-only attachment analysis');
    } catch (e) {
      await shot('error');
      console.log(errors, await page.locator('body').innerText());
      throw e;
    } finally { await page.close(); }
  }
} finally { await browser?.close(); await server.close(); }
