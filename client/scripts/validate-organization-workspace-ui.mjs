import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUiReviewServer, reviewChromium, reviewOutput } from './ui-review-runtime.mjs';
const output=reviewOutput(mkdtempSync(join(tmpdir(),'echo-organization-workspace-')));
const server=await createUiReviewServer(0);
const base=`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=organization-shell&platform=mac`;
let browser, activePage;
const evidence=[],errors=[];
// Use persisted reading sizes, including the supported minimum window with
// both the default and widest sidebar. Empty overview pages miss list collapse.
const layouts = [
  [1440,900,'light',13,false,248], [1100,760,'dark',13,false,248],
  [768,720,'light',18,true,248], [390,760,'dark',13,true,248],
  [1024,680,'light',18,false,248], [1024,680,'dark',18,false,248],
  [1024,680,'light',18,false,400], [1024,680,'dark',18,false,400],
  ...(process.argv.includes('--extended') ? [
    [768,720,'light',18,false,248], [1024,768,'light',13,false,248],
    [1920,1080,'dark',18,false,248], [1920,1080,'light',13,true,248],
  ] : []),
];
try {
  browser=await (await reviewChromium()).launch({headless:true,executablePath:process.env.CHROME_BIN});
  for(const [width,height,theme,font,collapsed,sidebar] of (process.argv.includes('--flows-only')?[]:layouts)){
    const page=await browser.newPage({viewport:{width,height}});
    activePage=page;
    page.setDefaultTimeout(15000);
    page.setDefaultNavigationTimeout(45000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(({font,sidebar})=>{
      localStorage.setItem('echoagent.fontSize',String(font));
      localStorage.setItem('app-sidebar-width',String(sidebar));
    },{font,sidebar});
    await page.goto(`${base}&orgState=many&orgExperts=1&theme=${theme}&collapsed=${collapsed?1:0}`);
    await page.locator('.org-resource-results').waitFor();
    await page.locator('.org-workspace .management-toolbar').getByRole('heading',{name:'组织',exact:true}).waitFor();
    await page.addStyleTag({content:`html {font-size:${16*font/13}px!important}`});
    const screenshotSuffix=`${width}-${height}-${theme}-${font}-${sidebar}-${collapsed?'collapsed':'expanded'}`;
    for(const [tab,label] of [['overview','概览'],['memories','经验'],['documents','文档'],['skills','Skill'],['experts','专家']]){
      await page.locator('.org-memory__nav button').filter({hasText:label}).click();
      if(tab==='experts') await page.locator('.org-expert-row').first().waitFor();
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      const geometry=await page.evaluate(()=>{
        const root=document.querySelector('.org-workspace'),nav=root.querySelector('.org-memory__nav'),scroll=root.querySelector('.org-resource-scroll');
        const viewport=document.querySelector('.app__main').getBoundingClientRect();
        const overflow=[...root.querySelectorAll('*')].filter(el=>{
          if(!el.checkVisibility()||el.closest('[role="dialog"], [role="menu"]'))return false;
          const rect=el.getBoundingClientRect(),style=getComputedStyle(el);
          return rect.width>0&&rect.height>0&&style.position!=='fixed'&&(rect.right>viewport.right+2||rect.left<viewport.left-2);
        }).map(el=>el.className).slice(0,10);
        const unreachableControls=[...root.querySelectorAll('.org-workspace__page-actions button,.org-resource-filters input,.org-resource-filters select,.org-resource-filters button,.org-resource-pagination button,.org-resource-pagination select')].filter(el=>{
          if(!el.checkVisibility())return false;
          const rect=el.getBoundingClientRect();
          return rect.top<viewport.top-1||rect.bottom>viewport.bottom+1||!el.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
        }).map(el=>el.getAttribute('aria-label')||el.textContent.trim());
        return {overflow,unreachableControls,outerScroll:root.scrollHeight>root.clientHeight+2,contentHeight:scroll.clientHeight,scrollHeight:scroll.scrollHeight,navTop:nav.getBoundingClientRect().top,headerTop:root.querySelector('.management-toolbar').getBoundingClientRect().top,bottom:root.getBoundingClientRect().bottom};
      });
      assert.deepEqual(geometry.overflow,[],`${width} ${tab}: horizontal overflow`);
      assert.deepEqual(geometry.unreachableControls,[],`${screenshotSuffix} ${tab}: controls are covered or clipped`);
      assert(!geometry.outerScroll,`${width} ${tab}: outer page must not scroll`);
      const minimumReadingHeight=width>=1024?Math.max(200,height*.23):height*.23;
      assert(geometry.contentHeight>minimumReadingHeight,`${screenshotSuffix} ${tab}: too little reading space (${geometry.contentHeight})`);
      await page.locator('.org-resource-scroll').evaluate(el=>el.scrollTop=180);
      assert.equal(await page.locator('.org-memory__nav').evaluate(el=>el.getBoundingClientRect().top),geometry.navTop);
      assert.equal(await page.locator('.org-workspace__page-header').evaluate(el=>el.getBoundingClientRect().top),geometry.headerTop);
      await page.locator('.org-resource-scroll').evaluate(el=>el.scrollTop=0);
      await page.screenshot({path:join(output,`${tab}-${screenshotSuffix}.png`)});
      if(tab==='experts'){
        const action=page.locator('.org-expert-row').getByRole('button',{name:'下载',exact:true});
        await action.scrollIntoViewIfNeeded();
        assert(await action.evaluate(el=>{
          const rect=el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
        }),`${screenshotSuffix}: expert download is clipped`);
      } else if(tab!=='overview'){
        const action=page.locator(tab==='memories'?'.org-memory-summary':tab==='documents'?'.org-document-library__row .org-library__actions button':'.org-skill-card footer button').first();
        await action.scrollIntoViewIfNeeded();
        assert(await action.evaluate(el=>{
          const rect=el.getBoundingClientRect(),viewport=el.closest('.org-resource-scroll').getBoundingClientRect();
          return rect.top>=viewport.top-1&&rect.bottom<=viewport.bottom+1&&el.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
        }),`${screenshotSuffix} ${tab}: list action cannot be fully reached`);
        await page.getByRole('button',{name:'我的提交',exact:true}).click();
        await page.screenshot({path:join(output,`${tab}-mine-${screenshotSuffix}.png`)});
        await page.getByRole('button',{name:'下一页',exact:true}).click();
        await page.waitForFunction(()=>document.querySelector('.org-resource-pagination>div>span')?.textContent?.startsWith('2 /'));
        await page.getByRole('button',{name:'已发布',exact:true}).click();
      }
      evidence.push({width,height,theme,font,sidebar,collapsed,tab,...geometry});
    }
    const account=page.locator('.sidebar__footer').getByRole('button',{name:'组织账号：界面检查',exact:true});
    const before=await page.locator('.org-workspace').boundingBox();
    const triggerBounds=await account.boundingBox();
    await account.click();
    const accountMenu=page.getByRole('menu',{name:'组织账号',exact:true});
    await accountMenu.getByText('组织知识已启用',{exact:true}).waitFor();
    await page.waitForFunction(()=>document.querySelector('.sidebar-account-menu')?.dataset.placement==='top');
    const menuBounds=await accountMenu.boundingBox();
    assert(menuBounds&&triggerBounds&&menuBounds.y+menuBounds.height<triggerBounds.y,`${screenshotSuffix}: account menu should open above its trigger`);
    assert.deepEqual(await page.locator('.org-workspace').boundingBox(),before,`${screenshotSuffix}: account menu shifted the workspace`);
    await page.screenshot({path:join(output,`account-${screenshotSuffix}.png`)});
    await page.keyboard.press('Escape');
    assert(await account.evaluate(el=>el===document.activeElement));
    console.log(`Organization layouts passed: ${screenshotSuffix}`);
    await page.close();
  }
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  activePage=page;
  page.setDefaultTimeout(15000);
    page.setDefaultNavigationTimeout(45000);
  page.on('pageerror',error=>errors.push(error.message));
  console.log('interaction: independent pagination');
  await page.goto(`${base}&orgState=many`);
  await page.locator('.org-resource-results').waitFor();
  await page.locator('.org-memory__nav button').filter({hasText:'经验'}).click();
  await page.getByRole('button',{name:'下一页',exact:true}).click();
  await page.getByText('21. 发布前先核对部署版本和数据库迁移状态，再验证关键接口。确认影响范围后执行回滚。',{exact:true}).waitFor();
  await page.locator('.org-resource-scroll').evaluate(el=>el.scrollTop=180);
  await page.locator('.org-memory__nav button').filter({hasText:'文档'}).click();
  await page.locator('.org-memory__nav button').filter({hasText:'经验'}).click();
  assert.equal(await page.locator('.org-resource-scroll').evaluate(el=>el.scrollTop),180);
  await page.getByRole('button',{name:'刷新',exact:true}).click();
  await page.getByRole('button',{name:'刷新',exact:true}).waitFor({state:'visible'});
  await page.waitForFunction(()=>!document.querySelector('[aria-label="刷新"]').disabled);
  assert.equal(await page.locator('.org-resource-pagination>div>span').innerText(),'2 / 13');
  assert.equal(await page.locator('.org-resource-scroll').evaluate(el=>el.scrollTop),180);
  console.log('interaction: full search');
  await page.getByRole('searchbox',{name:'搜索经验'}).fill('末页记录');
  await page.getByText('共 1 项',{exact:true}).waitFor();
  await page.getByRole('button',{name:/245\. 末页记录/}).click();
  await page.getByRole('dialog',{name:'经验详情'}).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'清空搜索',exact:true}).click();
  await page.getByText('共 245 项',{exact:true}).waitFor();
  console.log('interaction: history');
  await page.getByRole('button',{name:'我的提交',exact:true}).click();
  assert.equal(await page.locator('.org-submissions>div').count(),20);
  for(let n=0;n<5;n++) {await page.getByRole('button',{name:'下一页',exact:true}).click();await page.waitForFunction(n=>document.querySelector('.org-resource-pagination>div>span')?.textContent?.startsWith(`${n+2} /`),n);}
  await page.getByText('经验提交 111：记录任务处理和交付步骤。',{exact:true}).waitFor();
  console.log('interaction: draft');
  await page.getByRole('button',{name:'新增经验',exact:true}).click();
  const form=page.getByRole('dialog',{name:'提交经验',exact:true});
  await form.getByRole('textbox',{name:'经验内容',exact:true}).fill('发布前检查回滚脚本');
  await page.keyboard.press('Escape');
  await form.waitFor({state:'hidden'});
  console.log('interaction: draft');
  await page.getByRole('button',{name:'新增经验',exact:true}).click();
  await form.waitFor();
  assert.equal(await form.getByRole('textbox',{name:'经验内容',exact:true}).inputValue(),'发布前检查回滚脚本');
  await form.getByRole('button',{name:'提交',exact:true}).click();
  await form.waitFor({state:'hidden'});
  console.log('interaction: install');
  await page.locator('.org-memory__nav button').filter({hasText:'Skill'}).click();
  await page.getByRole('combobox',{name:'同步偏好'}).selectOption('available');
  await page.locator('.org-skill-card').first().waitFor();
  await page.waitForFunction(()=>!document.querySelector('.org-resource-results').classList.contains('is-loading'));
  await page.locator('.org-skill-card').first().getByRole('button',{name:'安装',exact:true}).click();
  await page.waitForFunction(()=>!document.querySelector('[aria-label="刷新"]').disabled);
  await page.getByRole('combobox',{name:'同步偏好'}).selectOption('installed');
  await page.waitForFunction(()=>!document.querySelector('.org-resource-results').classList.contains('is-loading'));
  assert(await page.getByRole('button',{name:'卸载',exact:true}).count()>0);
  await page.locator('.org-memory__nav button').filter({hasText:'文档'}).click();
  console.log('interaction: document menu');
  await page.getByRole('button',{name:/更多文档操作/}).first().click();
  await page.getByRole('menuitem',{name:'发布副本',exact:true}).click();
  await page.getByRole('dialog',{name:'发布文档副本'}).waitFor();
  await page.keyboard.press('Escape');
  assert(await page.getByRole('button',{name:/更多文档操作/}).first().evaluate(el=>el===document.activeElement));
  console.log('interaction: logout');
  const accountFooter=page.locator('.sidebar__footer');
  await accountFooter.getByRole('button',{name:'组织账号：界面检查',exact:true}).click();
  await page.getByRole('menuitem',{name:'退出登录',exact:true}).click();
  await page.getByRole('heading',{name:'连接组织',exact:true}).waitFor();
  assert(await accountFooter.getByRole('button',{name:'连接组织',exact:true}).isVisible());
  await page.locator('.management-toolbar').getByRole('heading',{name:'组织',exact:true}).waitFor();
  await page.goto(`${base}&orgError=1`);
  await page.getByRole('alert').waitFor();
  assert.equal(await page.getByRole('button',{name:'刷新',exact:true}).count(),0);
  await page.getByRole('button',{name:'重试',exact:true}).click();
  await page.locator('.org-resource-results').waitFor();
  assert.equal(await page.getByRole('alert').count(),0);
  console.log('interaction: failed install and verified retry');
  await page.goto(`${base}&orgState=many&orgSkillInstallFailure=1`);
  await page.locator('.org-resource-results').waitFor();
  await page.locator('.org-memory__nav button').filter({hasText:'Skill'}).click();
  const targetSkill=page.locator('.org-skill-card').filter({hasText:'发布验证 2'}).first();
  await targetSkill.getByRole('button',{name:'安装',exact:true}).click();
  await targetSkill.getByText('本机同步失败 · v1.0.0',{exact:true}).waitFor();
  assert.equal(await targetSkill.getByRole('button',{name:'卸载',exact:true}).count(),0);
  await targetSkill.getByRole('button',{name:'重试同步',exact:true}).click();
  await targetSkill.getByText('本机已安装 · v1.2.0',{exact:true}).waitFor();
  assert.equal(await targetSkill.getByRole('button',{name:'卸载',exact:true}).count(),1);
  console.log('interaction: organization expert versions, local reuse, publishing and withdrawal');
  await page.goto(`${base}&orgExperts=1`);
  await page.locator('.org-resource-results').waitFor();
  await page.getByRole('button',{name:'专家',exact:true}).click();
  const searchExpert = page.getByRole('searchbox',{name:'搜索专家'});
  await searchExpert.fill('未收录专家');
  await page.getByText('没有找到匹配的专家',{exact:true}).waitFor();
  await searchExpert.fill('研发');
  const expert = page.getByRole('button',{name:'查看专家 研发协作专家 详情'});
  await expert.click();
  const expertDetail = page.getByRole('dialog',{name:'专家详情'});
  await expertDetail.getByText('文档检查',{exact:true}).waitFor();
  await expertDetail.getByText('工具与连接器设置',{exact:true}).click();
  assert(await expertDetail.getByText('read_file',{exact:true}).isVisible());
  assert(await expertDetail.locator('img').evaluate(img=>img.complete && img.naturalWidth > 0));
  await page.screenshot({path:join(output,'expert-detail.png')});
  await expertDetail.getByRole('button',{name:'下载到本机',exact:true}).click();
  await expertDetail.getByRole('button',{name:'召唤',exact:true}).waitFor();
  await page.waitForFunction(()=>!document.querySelector('.org-resource-grid--experts').matches('[aria-busy="true"]'));
  await page.keyboard.press('Escape');
  assert(await expert.evaluate(el=>el===document.activeElement));
  await page.getByRole('navigation',{name:'组织功能'}).getByRole('button',{name:'经验',exact:true}).click();
  await page.getByRole('navigation',{name:'组织功能'}).getByRole('button',{name:'专家',exact:true}).click();
  await page.getByRole('button',{name:'召唤研发协作专家',exact:true}).waitFor();
  await expert.click();
  await expertDetail.getByRole('button',{name:'召唤',exact:true}).waitFor();
  await page.evaluate(()=>window.bumpOrgExpertRevision());
  await expertDetail.getByRole('button',{name:'召唤',exact:true}).click();
  await expertDetail.getByRole('alert').getByText(/专家版本已变化/).waitFor();
  assert.equal(await page.evaluate(()=>window.orgExpertCalls.filter(call=>call.command==='summon').length),0);
  await expertDetail.getByRole('button',{name:'刷新详情',exact:true}).click();
  await expertDetail.getByRole('button',{name:'更新并召唤',exact:true}).click();
  await page.waitForFunction(()=>window.orgExpertCalls.some(call=>call.command==='summon'&&call.name==='研发协作专家'));
  assert(await page.evaluate(()=>window.orgExpertCalls.some(call=>call.command==='org_download_expert'&&call.expectedRevision===2)));
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'清空搜索',exact:true}).click();
  await page.getByRole('button',{name:'发布专家',exact:true}).click();
  const expertUpload = page.getByRole('dialog',{name:'发布专家'});
  await expertUpload.getByRole('combobox',{name:'本机专家'}).selectOption({label:'本机评审专家'});
  await expertUpload.getByRole('region',{name:'发布内容预览'}).getByText('整理验收记录。',{exact:true}).waitFor();
  const confirmPublish=expertUpload.getByRole('button',{name:'确认发布',exact:true});
  assert(await confirmPublish.isDisabled(),'publishing must require an explicit scope');
  await expertUpload.getByRole('combobox',{name:'共享范围'}).selectOption('team');
  await confirmPublish.click();
  await expertUpload.waitFor({state:'hidden'});
  const publishCall=await page.evaluate(()=>window.orgExpertCalls.find(call=>call.command==='org_publish_expert'));
  assert.deepEqual(publishCall,{command:'org_publish_expert',scopeId:'team',agentPath:'/review/agents/local-expert.md',expectedFingerprint:'reviewed-local-expert',expectedGeneration:7});
  assert.equal(await page.getByRole('button',{name:'我的发布',exact:true}).getAttribute('aria-pressed'),'true');
  await page.getByRole('button',{name:'查看专家 本机评审专家 详情'}).click();
  await expertDetail.getByRole('button',{name:'撤回发布',exact:true}).click();
  await page.getByRole('alertdialog',{name:'确认撤回专家'}).getByRole('button',{name:'确认撤回',exact:true}).click();
  await expertDetail.getByText(/已撤回/).first().waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'已发布',exact:true}).click();
  await expert.waitFor();
  assert.equal(await page.getByRole('button',{name:'查看专家 本机评审专家 详情'}).count(),0);

  const expertNarrow=await browser.newPage({viewport:{width:390,height:620}});
  activePage=expertNarrow;
  await expertNarrow.goto(`${base}&orgExperts=1&longExpertDescription=1&collapsed=1`);
  await expertNarrow.addStyleTag({content:'html{font-size:22px!important}'});
  await expertNarrow.getByRole('navigation',{name:'组织功能'}).getByRole('button',{name:'专家',exact:true}).click();
  await expertNarrow.getByRole('button',{name:'查看专家 研发协作专家 详情'}).click();
  const longDetail=expertNarrow.getByRole('dialog',{name:'专家详情'});
  const longBody=longDetail.getByRole('region',{name:'专家详情内容'});
  const longAction=longDetail.getByRole('button',{name:'下载并召唤',exact:true});
  await longAction.waitFor();
  assert(await longBody.evaluate(el=>el.scrollHeight>el.clientHeight&&el.clientHeight>120));
  assert(await longAction.evaluate(el=>{
    const rect=el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
  }));
  await longBody.focus();
  await expertNarrow.keyboard.press('End');
  await expertNarrow.waitForFunction(()=>document.activeElement?.scrollTop>0);
  await expertNarrow.screenshot({path:join(output,'expert-long-description-390.png')});
  await expertNarrow.close();

  activePage=page;
  await page.goto(base);
  await page.getByRole('navigation',{name:'组织功能'}).getByRole('button',{name:'专家',exact:true}).click();
  await page.getByText('当前组织服务尚未启用专家库',{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'发布专家',exact:true}).count(),0);
  assert.deepEqual(await page.evaluate(()=>window.orgExpertCalls),[]);
  for(const [width,height] of [[390,620],[768,720]]) {
    const modalPage=await browser.newPage({viewport:{width,height}});
    activePage=modalPage;
    modalPage.setDefaultTimeout(15000);
    modalPage.setDefaultNavigationTimeout(45000);
    await modalPage.goto(`${base}&orgState=many&orgPending=1&collapsed=1`);
    await modalPage.locator('.org-resource-results').waitFor();
    await modalPage.addStyleTag({content:'html{font-size:22px!important}'});
    await modalPage.locator('.org-memory__nav button').filter({hasText:'经验'}).click();
    await modalPage.getByRole('button',{name:'新增经验',exact:true}).click();
    const form=modalPage.getByRole('dialog',{name:'提交经验',exact:true});
    const box=await form.locator('.org-editor-dialog').boundingBox();
    assert(box.x>=0&&box.y>=0&&box.x+box.width<=width+1&&box.y+box.height<=height+1,`${width}: memory editor exceeds viewport`);
    assert(await form.getByRole('button',{name:'提交',exact:true}).isVisible());
    await modalPage.screenshot({path:join(output,`memory-editor-${width}.png`)});
    await modalPage.keyboard.press('Escape');
    await form.waitFor({state:'hidden'});
    await modalPage.locator('.org-memory__nav button').filter({hasText:'Skill'}).click();
    await modalPage.getByRole('button',{name:'新增 Skill',exact:true}).click();
    const skillDialog=modalPage.getByRole('dialog',{name:'提交 Skill',exact:true});
    const skillBox=await skillDialog.locator('.org-document-modal__confirm').boundingBox();
    assert(skillBox.x>=0&&skillBox.y>=0&&skillBox.x+skillBox.width<=width+1&&skillBox.y+skillBox.height<=height+1,`${width}: skill scope dialog exceeds viewport`);
    await modalPage.screenshot({path:join(output,`skill-dialog-${width}.png`)});
    await modalPage.keyboard.press('Escape');
    for (const label of ['文档', 'Skill']) {
      await modalPage.locator('.org-memory__nav button').filter({hasText:label}).click();
      await modalPage.getByRole('button',{name:'我的提交',exact:true}).click();
      await modalPage.getByText('检查通过，待组织处理',{exact:true}).waitFor();
      assert.equal(await modalPage.getByRole('note').count(),1,'pending publication guidance should appear once');
      assert(await modalPage.getByRole('note').innerText().then(text=>text.includes('请联系组织管理员')));
      assert.equal(await modalPage.getByText('安全检查与发布中',{exact:true}).count(),0);
      assert(await modalPage.locator('.org-workspace').evaluate(root=>root.scrollWidth<=root.clientWidth+2),`${width} ${label}: pending states overflow`);
      await modalPage.getByText('检查通过，待组织处理',{exact:true}).scrollIntoViewIfNeeded();
      const stateBox=await modalPage.getByText('检查通过，待组织处理',{exact:true}).boundingBox();
      assert(stateBox.y>=0&&stateBox.y+stateBox.height<=height,`${width} ${label}: pending state is not readable`);
      await modalPage.screenshot({path:join(output,`pending-${label==='Skill'?'skills':'documents'}-${width}.png`)});
    }
    await modalPage.close();
  }
  for (const mode of [
    { parameter: 'orgKeywordOnly', filter: 'keywordOnly', label: '可检索 · 关键词模式', note: '语义检索暂不可用' },
    { parameter: 'orgSemanticPartial', filter: 'semanticPartial', label: '可检索 · 部分语义可用', note: '部分内容支持语义检索' },
  ]) for (const [width,height] of [[390,760],[1440,900]]) {
    const degradedPage=await browser.newPage({viewport:{width,height}});
    activePage=degradedPage;
    degradedPage.setDefaultTimeout(15000);
    await degradedPage.goto(`${base}&orgState=many&${mode.parameter}=1&collapsed=1`);
    await degradedPage.locator('.org-memory__nav button').filter({hasText:'文档'}).click();
    await degradedPage.getByRole('note').filter({hasText:mode.note}).waitFor();
    await degradedPage.getByText(mode.label,{exact:true}).waitFor();
    await degradedPage.getByRole('combobox',{name:'文档状态'}).selectOption(mode.filter);
    await degradedPage.getByText('共 1 项',{exact:true}).waitFor();
    assert.equal(await degradedPage.getByRole('button',{name:'查看',exact:true}).count(),1);
    assert.equal(await degradedPage.getByRole('button',{name:'下载',exact:true}).count(),1);
    assert(await degradedPage.locator('.org-workspace').evaluate(root=>root.scrollWidth<=root.clientWidth+2),`${width}: ${mode.filter} overflows`);
    await degradedPage.screenshot({path:join(output,`${mode.filter}-${width}.png`)});
    await degradedPage.close();
  }
  for (const [width,height,theme] of [[1440,900,'light'],[1100,760,'dark'],[390,760,'light']]) {
    const foldersPage=await browser.newPage({viewport:{width,height}});
    activePage=foldersPage;
    foldersPage.setDefaultTimeout(15000);
    foldersPage.on('pageerror',error=>errors.push(error.message));
    await foldersPage.goto(`${base}&orgFolders=1&collapsed=1&theme=${theme}`);
    await foldersPage.locator('.org-resource-results').waitFor();
    await foldersPage.locator('.org-memory__nav button').filter({hasText:'文档'}).click();
    await foldersPage.getByRole('button',{name:/项目资料.*文件夹/}).waitFor();
    assert(await foldersPage.getByText('已有文档.xlsx',{exact:true}).isVisible());
    assert(await foldersPage.locator('.org-workspace').evaluate(root=>root.scrollWidth<=root.clientWidth+2),`${width}: folder root overflows`);
    const header=await foldersPage.locator('.org-workspace__page-header').boundingBox();
    const before=await foldersPage.locator('.org-resource-scroll').boundingBox();
    await foldersPage.getByRole('button',{name:'更多上传方式',exact:true}).click();
    const menu=await foldersPage.getByRole('menu',{name:'上传方式',exact:true}).boundingBox();
    const trigger=await foldersPage.getByRole('button',{name:'更多上传方式',exact:true}).boundingBox();
    assert.equal((await foldersPage.locator('.org-resource-scroll').boundingBox()).y,before.y,'upload menu moved the list');
    assert(Math.abs(menu.x+menu.width-trigger.x-trigger.width)<2,'upload menu is not right aligned');
    assert(menu.width<=200,'one-item upload menu is too wide');
    assert.equal((await foldersPage.locator('.org-workspace__page-header').boundingBox()).height,header.height);
    await foldersPage.screenshot({path:join(output,`folders-upload-${width}-${theme}.png`)});
    await foldersPage.keyboard.press('Escape');
    await foldersPage.getByRole('button',{name:/项目资料.*文件夹/}).click();
    await foldersPage.getByRole('button',{name:/设计.*文件夹/}).waitFor();
    await foldersPage.getByRole('button',{name:/设计.*文件夹/}).click();
    await foldersPage.getByText('需求说明.docx',{exact:true}).waitFor();
    const breadcrumbs=foldersPage.getByRole('navigation',{name:'文档目录'});
    assert(await breadcrumbs.getByRole('button',{name:'项目资料',exact:true}).isVisible());
    assert.equal(await breadcrumbs.getByRole('button',{name:'设计',exact:true}).getAttribute('aria-current'),'page');
    await foldersPage.screenshot({path:join(output,`folders-nested-${width}-${theme}.png`)});
    await foldersPage.getByRole('searchbox',{name:'搜索文档'}).fill('需求');
    await foldersPage.getByRole('button',{name:'打开所在目录：项目资料/设计',exact:true}).waitFor();
    await foldersPage.getByRole('button',{name:'打开所在目录：项目资料/设计',exact:true}).click();
    assert.equal(await foldersPage.getByRole('searchbox',{name:'搜索文档'}).inputValue(),'');
    await breadcrumbs.getByRole('button',{name:'产品研发团队',exact:true}).click();
    await foldersPage.getByText('已有文档.xlsx',{exact:true}).waitFor();
    await foldersPage.close();
  }
  assert.deepEqual(errors,[]);
  writeFileSync(join(output,'evidence.json'),JSON.stringify(evidence,null,2));
  console.log(JSON.stringify({output,layouts:evidence.length,flows:'resource navigation, search, pagination, upload, retry and focus; expert preview, versions, download, summon, publication and withdrawal'}));
} catch(error) { if(activePage&&!activePage.isClosed()){await activePage.screenshot({path:join(output,'failure.png')});writeFileSync(join(output,'failure.txt'),await activePage.locator('body').innerText());}console.log(JSON.stringify({output}));throw error;} finally {await browser?.close();await server.close();}
