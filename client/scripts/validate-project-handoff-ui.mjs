import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUiReviewServer, reviewChromium } from './ui-review-runtime.mjs';

const output = mkdtempSync(join(tmpdir(),'echo-handoff-'));
console.log('Screenshots',output);
const server = await createUiReviewServer(0, { fixture: '/scripts/fixtures/expert-project-review.tsx' });
const browser = await (await reviewChromium()).launch({ headless:true });
try {
  for (const [width,height,theme] of [[1440,900,'light'],[1280,720,'dark'],[420,650,'light'],[360,640,'dark']]) {
    const page=await browser.newPage({viewport:{width,height}});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(9500);
    const shot=label=>page.screenshot({path:join(output,width+'-'+label+'.png')});
    const dialog=name=>page.getByRole('dialog',{name,exact:true});
    const check = async modal=>{
      const b=await modal.boundingBox();
      assert.ok(b && Math.abs(b.x+b.width/2-width/2)<2 && b.width<=680 && b.height<=height,'弹窗居中且不超过视口');
      assert.ok(await modal.evaluate(el=>[el,...el.querySelectorAll('.project-handoff,.app-dialog__body,.project-files-list')].every(n=>n.scrollWidth<=n.clientWidth+1)), '内容不横向溢出');
    };
    try {
      await page.goto('http://127.0.0.1:'+server.httpServer.address().port+
        '/__ui-review?surface=project-task&linked=1&discussionScopes=1&groupSettings&chatFiles&handoff&documentPlan&theme='+theme,{timeout:90000});
      await page.locator('.session-header').getByRole('button',{name:'项目群'}).click();
      const group=page.getByRole(width<880?'dialog':'complementary',{name:'项目群',exact:true});
      const draft=group.getByRole('textbox',{name:'项目消息'});
      await draft.fill('保留群草稿');
      const size=await group.boundingBox();
      await group.getByRole('button',{name:'打开项目文件'}).click();
      const files=dialog('项目文件');
      await files.getByRole('tab',{name:/项目文档/}).waitFor();
      await check(files);
      assert.ok(await files.getByRole('tab',{selected:true}).evaluate(el=>{
        const style=getComputedStyle(el);
        return style.borderBottomWidth==='2px' && style.borderTopWidth==='0px' && style.borderRadius==='0px';
      }));
      await shot('docs');
      await files.getByRole('tab',{name:/群聊文件/}).click();
      await files.getByText('周末活动复盘.pdf',{exact:true}).first().waitFor();
      await check(files); await shot('chat');
      await files.getByRole('button',{name:'转为项目文档 周末活动复盘.pdf'}).click();
      const confirm=dialog('转为项目文档？');
      await confirm.waitFor(); await check(confirm);
      await shot('promote');
      await confirm.getByRole('button',{name:'取消'}).click();
      await files.getByRole('tab',{name:/任务成果/}).click();
      await files.getByText('暂无任务成果').waitFor();
      await page.keyboard.press('Escape');
      await files.waitFor({state:'hidden'});
      const trigger=group.getByRole('button',{name:'操作 Echo 的消息'});
      await trigger.click();
      await page.getByRole('menuitem',{name:'交给 Echo 执行'}).click();
      const handoff=dialog('交给 Echo 执行');
      await handoff.getByRole('textbox',{name:'需要 Echo 完成什么？'}).fill('请整理成一页 Word 活动复盘，对比实际到场人数与目标。\n再把后续事项、负责人和截止时间列成表格。');
      await handoff.getByRole('checkbox',{name:'周末活动复盘.pdf'}).check();
      await handoff.getByRole('textbox',{name:'预期成果'}).fill('周末活动复盘.docx');
      await handoff.locator('.app-dialog__body').evaluate(el=>{el.scrollTop=0});
      await check(handoff);
      await shot('handoff');
      await page.keyboard.press('Escape');
      await handoff.waitFor({state:'hidden'});
      const focusRestored=()=>page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='操作 Echo 的消息',null,{timeout:1800});
      await focusRestored();
      await page.evaluate(async()=>{
        const {applyFontSize,MAX_FONT_SIZE}=await import('/src/lib/font-size.ts');
        applyFontSize(MAX_FONT_SIZE);
      });
      await page.keyboard.press('Enter');
      await page.getByRole('menuitem',{name:'交给 Echo 执行'}).press('Enter');
      await handoff.waitFor();
      await check(handoff);
      for (const button of ['.app-dialog__close','.app-dialog__button--primary']) {
        const rect=await handoff.locator(button).boundingBox();
        assert.ok(rect && rect.x>=0 && rect.y>=0 && rect.x+rect.width<=width && rect.y+rect.height<=height,'放大字号后操作按钮仍可见');
      }
      await shot('large');
      await page.keyboard.press('Escape');
      await handoff.waitFor({state:'hidden'});
      await focusRestored();
      assert.equal(await draft.inputValue(),'保留群草稿');
      assert.equal((await group.boundingBox()).width,size.width);
      assert.equal(await page.evaluate(()=>window.reviewCalls.filter(c=>['createAssignments','createTask','sendConversationMessage'].includes(c.args?.action)).length),0);
      assert.deepEqual(errors,[]);
      console.log('PASS',width,theme);
    } catch(e) {await shot('failed'); throw e;} finally {await page.close();}
  }
} finally { await browser.close(); await server.close(); }
