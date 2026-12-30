import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createUiReviewServer,reviewChromium,reviewOutput} from './ui-review-runtime.mjs';
const output=reviewOutput(mkdtempSync(join(tmpdir(),'echo-security-settings-')));
console.log('Evidence: '+output);
const server=await createUiReviewServer(0);
const base=`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=security&securitySettingsReview=1`;
const layouts=[];let browser;
const original=[{action:'deny',tool:'bash',pattern:'rm *'},{action:'ask',tool:'legacy-tool',pattern:'existing:*'}];
async function capture(page,name){
  for(const selector of ['.settings-modal__panel','.security-settings']) assert.equal(await page.locator(selector).evaluate(el=>el.scrollWidth>el.clientWidth+1),false,`${name}: ${selector} overflow`);
  const clipped=await page.locator('.security-settings button:visible').evaluateAll(elements=>elements.filter(el=>{
    // The switch extends its hit target beyond its track with a pseudo-element.
    const thumb=el.querySelector('[data-slot="switch-thumb"]');
    if(!thumb)return el.scrollWidth>el.clientWidth+1;
    const track=el.getBoundingClientRect(), knob=thumb.getBoundingClientRect();
    return knob.left<track.left || knob.right>track.right || knob.top<track.top || knob.bottom>track.bottom;
  }).map(el=>el.getAttribute('aria-label')||el.textContent));
  assert.deepEqual(clipped,[],`${name}: clipped action`);
  await page.screenshot({path:join(output,name+'.png')});layouts.push(name);
}
try{
  browser=await(await reviewChromium()).launch({headless:true,executablePath:process.env.CHROME_BIN});
  for(const [width,height,theme,font] of [[1440,1000,'light',13],[1024,768,'dark',13],[768,900,'light',18],[390,844,'dark',18]]){
    const page=await browser.newPage({viewport:{width,height}});page.setDefaultTimeout(60000);page.setDefaultNavigationTimeout(120000);
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(font=>{localStorage.setItem('echoagent.fontSize',String(font));const observer=new MutationObserver(()=>{if(document.documentElement){document.documentElement.style.fontSize=`${16*font/13}px`;observer.disconnect();}});observer.observe(document,{childList:true,subtree:true});},font);
    await page.goto(base+`&theme=${theme}&securityState=save-error`,{waitUntil:'domcontentloaded'});
    await page.getByRole('group',{name:'电脑操作状态',exact:true}).getByText('系统权限已授予',{exact:true}).waitFor();
    assert.deepEqual(await page.evaluate(()=>window.securitySettingsReviewCalls.saves),[]);
    assert.equal(await page.evaluate(()=>window.securitySettingsReviewCalls.requests),0);
    assert.equal(await page.getByRole('switch',{name:'允许电脑和浏览器操作'}).isChecked(),true);
    assert.equal(await page.getByText('任务浏览器',{exact:true}).count(),0);
    await page.getByRole('heading',{name:'高级权限规则',exact:true}).waitFor();
    const list=page.getByRole('list',{name:'权限规则列表',exact:true});
    await list.waitFor();
    assert.match(await list.textContent(),/拒绝.*执行命令.*rm \*/s);
    await capture(page,`overview-${width}-${theme}`);
    await page.getByRole('combobox',{name:'工具类型',exact:true}).selectOption('read');
    const pattern=page.getByRole('textbox',{name:'匹配范围（可选）',exact:true});
    const add=page.getByRole('button',{name:'添加规则',exact:true});
    await pattern.fill('/work/*');
    await pattern.press('Tab');
    assert.equal(await add.evaluate(el=>document.activeElement===el),true);
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(()=>window.securitySettingsReviewCalls.saves),[]);
    await capture(page,`rules-draft-${width}-${theme}`);
    await page.getByRole('button',{name:'保存修改',exact:true}).click();
    await page.getByRole('alert').filter({hasText:'配置暂不可写'}).waitFor();
    assert.equal(await list.getByRole('listitem').count(),3);
    await capture(page,`rules-failure-${width}-${theme}`);
    await page.getByRole('button',{name:'保存修改',exact:true}).click();
    await page.getByRole('status').filter({hasText:'规则已保存'}).waitFor();
    const expected=[...original,{action:'ask',tool:'read',pattern:'/work/*'}];
    assert.deepEqual(await page.evaluate(()=>window.securitySettingsReviewCalls.saves),[expected,expected]);
    assert.equal(await page.getByRole('button',{name:'保存修改',exact:true}).isDisabled(),true);
    assert.deepEqual(errors,[]);console.log(`Security settings passed: ${width}×${height}, ${theme}, font ${font}`);await page.close();
  }
  const page=await browser.newPage({viewport:{width:1280,height:850}});page.setDefaultTimeout(60000);page.setDefaultNavigationTimeout(120000);
  await page.goto(base+'&securityState=switch-off',{waitUntil:'domcontentloaded'});
  const control=page.getByRole('switch',{name:'允许电脑和浏览器操作'});
  const readyControl=page.locator('[role="switch"][aria-labelledby="automation-control-label"]:enabled');
  await readyControl.waitFor({state:'attached'});
  assert.equal(await control.isChecked(),false);
  assert.equal(await page.getByText('已停用',{exact:true}).count(),2);
  await capture(page,'operations-off');
  await control.press('Space');
  await readyControl.and(page.locator('[aria-checked="true"]')).waitFor();
  await capture(page,'operations-on');
  await control.press('Space');
  await readyControl.and(page.locator('[aria-checked="false"]')).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.securitySettingsReviewCalls.operationChanges),[true,false]);
  assert.equal(await page.evaluate(()=>window.securitySettingsReviewCalls.requests),0);
  await page.setViewportSize({width:390,height:844});
  await page.goto(base+'&securityState=pause-unconfirmed',{waitUntil:'domcontentloaded'});
  await readyControl.waitFor({state:'attached'});
  await control.press('Space');
  await readyControl.and(page.locator('[aria-checked="false"]')).waitFor();
  await page.getByRole('list',{name:'暂停结果待核对的任务'}).getByText('模型暂停未确认').waitFor();
  await capture(page,'pause-unconfirmed');
  await page.setViewportSize({width:1280,height:850});
  for(const state of ['needs-permissions','desktop-unavailable','unsupported','check-error','rules-error','windows']){
    await page.goto(base+'&securityState='+state,{waitUntil:'domcontentloaded'});
    if(state==='needs-permissions'){
      await page.getByText('需要授权',{exact:true}).waitFor();
      assert.equal(await page.evaluate(()=>window.securitySettingsReviewCalls.requests),0);
      await capture(page,state);
      await page.getByRole('button',{name:'前往授权',exact:true}).click();await page.getByText('系统权限已授予',{exact:true}).waitFor();
      assert.equal(await page.evaluate(()=>window.securitySettingsReviewCalls.requests),1);
    }else if(state==='check-error'){
      await page.getByRole('alert').filter({hasText:'操作状态暂不可读'}).waitFor();await capture(page,state);
      await page.getByRole('button',{name:'重试检查权限',exact:true}).click();await page.getByText('系统权限已授予',{exact:true}).waitFor();
    }else if(state==='rules-error'){
      await page.getByRole('alert').filter({hasText:'权限规则暂不可读'}).waitFor();assert.equal(await page.getByRole('button',{name:'保存修改',exact:true}).isDisabled(),true);
      await page.getByRole('button',{name:'重试',exact:true}).click();await page.getByText('existing:*',{exact:true}).waitFor();await capture(page,state);
    }else{
      await readyControl.waitFor({state:'attached'});
      await page.getByRole('group',{name:'电脑操作状态',exact:true}).waitFor();
      if(state!=='windows')assert.equal(await page.getByText('系统权限已授予',{exact:true}).count(),0);
      if(state==='windows')assert.match(await page.getByRole('group',{name:'电脑操作状态',exact:true}).textContent(),/已就绪/);
      assert.equal(await page.getByRole('button',{name:'前往授权',exact:true}).count(),0);await capture(page,state);
    }
    assert.deepEqual(await page.evaluate(()=>window.securitySettingsReviewCalls.saves),[]);
  }
  await page.close();writeFileSync(join(output,'evidence.json'),JSON.stringify({layouts},null,2));console.log(JSON.stringify({layouts:layouts.length,output}));
}finally{await browser?.close();await server.close();}
