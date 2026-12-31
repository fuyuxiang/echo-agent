import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUiReviewServer, reviewChromium } from './ui-review-runtime.mjs';
const output=process.env.UI_REVIEW_OUTPUT || mkdtempSync(join(tmpdir(),'echo-expert-project-ui-'));
const server=await createUiReviewServer(0,{fixture:'/scripts/fixtures/expert-project-review.tsx'});
let browser;
async function openProject(page, id) {
 await page.evaluate(async id => {
  const { useProjectsStore } = await import('/src/stores/projects-store.ts');
  useProjectsStore.getState().setActiveProjectId(id, false, 'overview');
 }, id);
 const name = id.startsWith('shared:') ? '客户交付' : '产品需求梳理';
 await page.locator('.project-surface-heading').getByRole('heading', { name, exact: true }).waitFor();
 await page.getByRole('textbox', { name: '输入问题或任务' }).waitFor();
}
async function projectAction(page,name) {
 await page.locator('.project-surface-heading').getByRole('button',{name:/更多操作$/}).click();
 await page.getByRole('menuitem',{name,exact:true}).click();
}
async function openParticipants(page) {
 if (!(await page.getByRole('button',{name:'邀请同事',exact:true}).isVisible())) {
  await page.getByRole('button',{name:'项目群',exact:true}).click();
  await page.getByRole('button',{name:'项目成员',exact:true}).click();
 }
 await page.getByRole('button',{name:'邀请同事',exact:true}).click();
}
async function closeParticipants(page) {
 await page.getByRole('button',{name:'关闭参与者'}).click();
 for (const name of ['关闭项目成员','关闭项目群']) {
  const close=page.getByRole('button',{name,exact:true});
  if(await close.isVisible()) await close.click();
 }
}
try {
 browser=await(await reviewChromium()).launch({headless:true,executablePath:process.env.CHROME_BIN});
 for(const width of [420,1280])for(const theme of ['light','dark']){
  const page=await browser.newPage({viewport:{width,height:1000}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultNavigationTimeout(90000);
  const base=`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?theme=${theme}`;
  await page.goto(base+'&surface=expert');
  await page.getByRole('button',{name:'查看专家 业务分析师 详情'}).click();await page.getByRole('button',{name:'编辑',exact:true}).click();
  await page.getByRole('combobox',{name:'专家默认模型'}).selectOption('organization/model');
  await page.getByRole('button',{name:'选择技能',exact:true}).click();await page.getByRole('checkbox',{name:/数据分析/}).check();
  await page.getByRole('button',{name:'选择技能',exact:true}).click();
  await page.getByRole('button',{name:'选择连接器',exact:true}).click();await page.getByRole('checkbox',{name:/代码仓库/}).check();
  assert(await page.getByRole('checkbox',{name:/企业邮箱/}).isDisabled());await page.getByRole('button',{name:'选择连接器',exact:true}).click();
  assert.equal(await page.locator('.expert-capability-advanced').getAttribute('open'),null);
  await page.locator('.expert-capabilities').scrollIntoViewIfNeeded();
  await page.screenshot({path:join(output,`${width}-${theme}-expert.png`),fullPage:true});
  await page.getByRole('button',{name:'保存',exact:true}).click();
  await page.getByRole('dialog').waitFor({state:'hidden'});
  assert(await page.evaluate(()=>window.reviewCalls.some(call=>call.command==='agents_configure_definition'&&call.args.settings.skills.includes('analysis')&&call.args.settings.model==='organization/model')));
  await page.goto(base+'&surface=projects&discussionScopes=1&groupSettings&documentPlan');
  await page.getByRole('heading',{name:'项目',exact:true}).waitFor();
  await page.getByText('从侧边栏打开或新建项目。', {exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'新建团队项目'}).count(),0);
  await page.screenshot({path:join(output,`${width}-${theme}-projects.png`),fullPage:true});
  await openProject(page, 'review-local-project');
  await page.locator('.project-surface-heading').getByRole('button',{name:/更多操作$/}).click();
  await page.getByRole('menuitem',{name:'项目设置',exact:true}).waitFor();
  assert.equal(await page.getByRole('menuitem',{name:'项目进展',exact:true}).count(),0);
  assert.equal(await page.getByRole('menuitem',{name:'活动记录',exact:true}).count(),0);
  await page.keyboard.press('Escape');
  await openParticipants(page);
  await page.getByRole('button',{name:'开启协作并选择共享内容'}).click();
  await page.getByRole('checkbox',{name:'任务：梳理需求'}).check();await page.getByRole('checkbox',{name:'需求说明.md'}).check();
  await page.getByRole('button',{name:'确认共享',exact:true}).click();
  await page.getByRole('searchbox',{name:'搜索组织成员'}).waitFor();
  await page.getByRole('searchbox',{name:'搜索组织成员'}).fill('李明');await page.getByRole('button',{name:/李明.*@liming/}).click();
  await page.getByRole('combobox',{name:'邀请成员权限'}).selectOption('viewer');await page.getByRole('button',{name:'邀请加入项目'}).click();
  await page.getByRole('combobox',{name:'李明的项目权限'}).waitFor();
  await page.screenshot({path:join(output,`${width}-${theme}-participants.png`),fullPage:true});
  await closeParticipants(page);
  await page.getByRole('textbox',{name:'输入问题或任务'}).waitFor();
  await page.locator('.project-home-composer .echo-composer--compact').getByRole('textbox',{name:'输入问题或任务'}).waitFor();
  assert.equal(await page.getByRole('button',{name:'添加待办',exact:true}).count(),0);
  await page.screenshot({path:join(output,`${width}-${theme}-task-home.png`),fullPage:true});
  await projectAction(page,'活动记录');
  await page.getByRole('button',{name:'关闭活动记录',exact:true}).click();
  await projectAction(page,'项目进展');
  await page.locator('.project-progress-row').filter({hasText:'梳理需求'}).waitFor();
  const teamProgress = page.getByRole('dialog', {name:'项目进展',exact:true});
  assert.equal(await teamProgress.getByRole('progressbar').getAttribute('aria-valuenow'), '0');
  assert.ok(await teamProgress.evaluate(panel => panel.scrollWidth <= panel.clientWidth + 1), 'Progress fits drawer width');
  assert.equal(await page.locator('.project-progress-row').filter({hasText:'梳理需求'}).count(),1);
  assert.equal(await page.getByRole('button',{name:'共享工作区',exact:true}).count(),0);
  assert.equal(await page.getByRole('button',{name:'我的工作',exact:true}).count(),0);
  assert.equal(await page.getByRole('tablist',{name:'项目内容'}).count(),0);
  await page.screenshot({path:join(output,`${width}-${theme}-progress.png`),fullPage:true});
  await page.locator('.project-progress-row').filter({hasText:'梳理需求'}).click();
  await page.getByRole('region',{name:'任务：梳理需求'}).waitFor();
  await page.screenshot({path:join(output,`${width}-${theme}-task-detail.png`),fullPage:true});
  await page.getByRole('button',{name:'关闭任务详情'}).click();
  await page.getByRole('button',{name:'项目群',exact:true}).click();
  await page.getByRole('button',{name:'项目成员',exact:true}).click();
  const members=page.getByRole('dialog',{name:'项目成员',exact:true});
  await members.getByRole('searchbox').fill('owner');
  await members.getByRole('button',{name:/项目负责人/}).click();
  await page.getByRole('button',{name:'分配任务',exact:true}).click();
  const newTask=page.getByRole('dialog',{name:'新建任务',exact:true});
  assert.equal(await newTask.getByRole('combobox',{name:'负责人'}).inputValue(),'a');
  await newTask.getByRole('textbox',{name:'任务名称',exact:true}).fill('后续协作任务');
  await newTask.getByRole('button',{name:'创建任务',exact:true}).click();
  await page.getByRole('region',{name:'任务：后续协作任务'}).waitFor();
  await page.getByRole('button',{name:'关闭任务详情'}).click();
  await page.getByRole('button',{name:'关闭项目群'}).click();
  await openParticipants(page);
  await page.getByRole('button',{name:'共享更多内容',exact:true}).click();
  const selection=page.getByRole('dialog',{name:'共享项目内容',exact:true});
  assert(await selection.getByRole('checkbox',{name:/任务：后续协作任务/}).isDisabled());
  const taskCreatesBefore=await page.evaluate(()=>window.reviewCalls.filter(c=>c.command==='org_project_request'&&c.args.action==='createTask').length);
  await selection.getByRole('button',{name:'确认共享',exact:true}).click();
  await selection.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>window.reviewCalls.filter(c=>c.command==='org_project_request'&&c.args.action==='createTask').length),taskCreatesBefore);
  await closeParticipants(page);
  await page.getByRole('button',{name:'项目文件',exact:true}).click();
  assert.equal(await page.locator('.project-library-row').filter({hasText:'需求说明.md'}).count(),1);
  await page.locator('.project-library-row').filter({hasText:'需求说明.md'}).getByText(/项目成员可见.*v1.*已就绪/).waitFor();
  await page.screenshot({path:join(output,`${width}-${theme}-materials.png`),fullPage:true});
  await page.getByRole('button',{name:'工作文件',exact:true}).click();
  await page.getByRole('region',{name:'本机工作目录'}).getByRole('button',{name:'打开目录'}).waitFor();
  assert.equal(await page.locator('.project-files-dialog').evaluate(el=>el.scrollWidth>el.clientWidth+1),false,`${width} ${theme}: workspace files overflow`);
  await page.getByRole('button',{name:'关闭项目文件'}).click();
  await page.locator('.project-surface-heading').getByRole('button',{name:'产品需求梳理 更多操作',exact:true}).click();
  assert.equal(await page.getByRole('menuitem',{name:'我的工作目录',exact:true}).count(),0);
  await page.getByRole('menuitem',{name:'项目设置',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'项目设置',exact:true});
  await settings.getByRole('button',{name:'更换本机文件夹'}).waitFor();
  assert.equal(await settings.locator('.project-settings-advanced').first().getAttribute('open'),null);
  for(const name of ['添加连接器','添加专家','添加技能']) await settings.getByRole('button',{name,exact:true}).waitFor();
  assert.ok(await settings.locator('.create-colleague-body').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.screenshot({path:join(output,`${width}-${theme}-project-settings.png`),fullPage:true});
  await page.getByRole('button',{name:'关闭项目设置'}).click();
  await openProject(page, 'shared:00000000-0000-4000-8000-000000000002');
  const group=page.getByRole('button',{name:'项目群',exact:true});
  assert.equal(await group.getAttribute('aria-expanded'),'false');
  await group.click();
  await page.getByText('这条消息只在组织讨论中显示。',{exact:true}).first().waitFor();
  await page.getByRole('button',{name:'项目成员',exact:true}).click();
  const panel=page.getByRole('dialog',{name:'项目成员',exact:true});
  await panel.getByRole('heading',{name:/项目成员/}).waitFor();
  await page.screenshot({path:join(output,`${width}-${theme}-viewer-project-details.png`),fullPage:true});
  assert.equal(await panel.getByRole('button',{name:'邀请同事'}).count(),0);
  await panel.getByRole('button',{name:'关闭项目成员',exact:true}).click();
  await page.getByRole('button',{name:'群设置',exact:true}).click();
  const viewerSettings=page.getByRole('dialog',{name:'群设置',exact:true});
  assert.ok(await viewerSettings.getByRole('combobox',{name:'共享对话模型'}).isDisabled());
  assert.ok(await viewerSettings.getByRole('checkbox',{name:'团队设计规范'}).isDisabled());
  assert.equal(await viewerSettings.getByRole('button',{name:'保存'}).count(),0);
  await page.keyboard.press('Escape');
  await viewerSettings.waitFor({state:'hidden'});
  await page.getByRole('button',{name:'关闭项目群'}).click();
  await projectAction(page,'项目进展');
  const progress=page.getByRole('dialog',{name:'项目进展',exact:true});
  await progress.waitFor();
  assert.equal(await progress.getByRole('button',{name:'发起团队任务',exact:true}).count(),0);
  await progress.getByRole('button',{name:'关闭项目进展'}).click();
  await projectAction(page,'问项目');
  const questions=page.getByRole('dialog',{name:'问项目',exact:true});
  await questions.getByRole('button',{name:'新成员快速了解项目',exact:true}).click();
  await questions.getByLabel('项目问答结果').waitFor();
  await questions.getByRole('button',{name:'来源1 · 项目规范',exact:true}).click();
  await questions.getByLabel('项目来源原文').getByText(/项目规范原文/).waitFor();
  await page.screenshot({path:join(output,`${width}-${theme}-viewer-project-questions.png`),fullPage:true});
  assert(await page.evaluate(()=>window.reviewCalls.some(c=>c.command==='org_fetch_document'&&c.args.docId==='shared-document'&&c.args.expectedGeneration===1)));
  await questions.getByRole('button',{name:'关闭项目问答',exact:true}).click();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,`${width} ${theme}: overflow`);
  assert.deepEqual(errors,[]);await page.close();
 }
 const offline=await browser.newPage({viewport:{width:1280,height:1000}});
 const offlineErrors=[];offline.on('pageerror',error=>offlineErrors.push(error.message));
 await offline.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=projects&service=unsupported`);
 await offline.getByRole('heading',{name:'项目',exact:true}).waitFor();
 await offline.locator('.project-connection-notice').waitFor();
 await offline.evaluate(async () => {
        const { useProjectsStore } = await import("/src/stores/projects-store.ts");
        useProjectsStore.getState().setPanelRequest({ kind: "create" });
      });
 await offline.getByRole('textbox',{name:'项目名称',exact:true}).fill('离线个人项目');
 await offline.getByRole('button',{name:'创建项目',exact:true}).click();
 await offline.getByRole('textbox',{name:'输入问题或任务'}).waitFor();
 await offline.getByRole('button',{name:'邀请同事',exact:true}).waitFor();
 assert(await offline.evaluate(()=>window.reviewCalls.some(call=>call.command==='projects_save'&&call.args.projects.some(project=>project.name==='离线个人项目'))));
 assert.deepEqual(offlineErrors,[]);await offline.close();
 console.log(`Expert choices and unified collaboration verified at 420/1280px in light/dark: ${output}`);
}finally{await browser?.close();await server.close();}
