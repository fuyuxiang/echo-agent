import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createUiReviewServer,reviewChromium,reviewOutput} from './ui-review-runtime.mjs';
const output=reviewOutput(mkdtempSync(join(tmpdir(),'echo-document-workspace-')));
const server=await createUiReviewServer(0,{fixture:'/scripts/fixtures/document-workspace-review.tsx'});
let browser, page;
try{
  browser=await(await reviewChromium()).launch({headless:true,executablePath:process.env.CHROME_BIN});
  page=await browser.newPage({viewport:{width:1536,height:960}});page.setDefaultTimeout(20000);page.setDefaultNavigationTimeout(60000);
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  const replaceCell = async (cell, text) => {
    const previous = await cell.innerText();
    await cell.click();
    await cell.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    await page.waitForFunction(value => window.getSelection()?.toString() === value, previous);
    await page.keyboard.insertText(text);
  };
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review`);
  await page.getByRole('button',{name:'编辑',exact:true}).waitFor();
  const preview=()=>page.frameLocator('.office-workbench__stage iframe');
  await preview().locator('table tr').nth(2).waitFor();
  assert.equal(await preview().locator('table tr').count(),3,'real DOCX table structure must be visible');
  await page.waitForTimeout(1800);
  assert.equal(await page.evaluate(()=>window.documentReview.calls.filter(call=>call.command==='document_workspace_save').length),0,'opening a read-only preview must never save an editor normalization');
  await page.screenshot({path:join(output,'document-preview.png')});
  await page.getByRole('button',{name:'编辑',exact:true}).click();
  const editor=page.getByRole('textbox',{name:'文档编辑区'});await editor.waitFor();
  const cell=editor.locator('td').filter({hasText:'6:30'}).locator('p');
  await replaceCell(cell,'7:30');
  await page.waitForFunction(()=>JSON.stringify(window.documentReview.records['/review/家庭亲子作息表.docx'].document).includes('7:30'));
  await page.getByText('已保存 · Word 已同步',{exact:true}).waitFor();
  assert(await editor.isVisible(),'publishing must not unmount the editor');
  assert(await editor.getByText('准备早餐',{exact:true}).isVisible(),'editing a cell must preserve neighboring cells');
  await page.getByRole('button',{name:'表格操作',exact:true}).click();
  await page.getByRole('menuitem',{name:'在下方添加行',exact:true}).click();
  assert.equal(await editor.locator('tr').count(),4);
  await page.getByRole('button',{name:'保存到 Word',exact:true}).click();
  await page.getByText('已保存 · Word 已同步',{exact:true}).waitFor();
  await page.screenshot({path:join(output,'document-editing.png')});
  await page.getByRole('button',{name:'完成编辑',exact:true}).click();
  await page.getByRole('button',{name:'让 Agent 修改',exact:true}).click();
  await page.getByTestId('document-context').waitFor();
  const context=await page.evaluate(()=>window.documentEditContext);
  assert.equal(context.path,'/review/家庭亲子作息表.docx');assert(context.revision>=2);
  await page.reload();await page.getByRole('button',{name:'编辑',exact:true}).waitFor();
  await preview().getByText('7:30',{exact:true}).waitFor();
  await page.evaluate(()=>window.documentReview.agentUpdate('/review/家庭亲子作息表.docx','8:00'));
  await preview().getByText('8:00',{exact:true}).waitFor();
  await page.getByRole('button',{name:'文档版本历史',exact:true}).click();
  await page.getByRole('button',{name:'恢复此版本',exact:true}).first().click();
  await page.getByText('已保存 · Word 已同步',{exact:true}).waitFor();
  await preview().getByText('7:30',{exact:true}).waitFor();
  await page.getByRole('button',{name:'文档版本历史',exact:true}).click();
  await page.getByRole('button',{name:'编辑',exact:true}).click();
  const again=page.getByRole('textbox',{name:'文档编辑区'});
  const localCell=again.locator('td').filter({hasText:'7:30'}).locator('p');await replaceCell(localCell,'9:00');
  await page.evaluate(()=>window.documentReview.agentUpdate('/review/家庭亲子作息表.docx','8:30'));
  await page.getByRole('alert').filter({hasText:'文档已有新修改'}).waitFor();
  assert(await again.getByText('9:00',{exact:true}).isVisible(),'conflict must preserve the local edit');
  await page.getByRole('button',{name:'将我的修改另存为副本',exact:true}).click();
  await page.getByText('已创建可编辑副本，原件已保留',{exact:true}).waitFor();
  await page.waitForFunction(()=>JSON.stringify(window.documentReview.records['/review/家庭亲子作息表-可编辑副本.docx']?.document).includes('9:00'));
  await page.setViewportSize({width:900,height:800});
  await page.screenshot({path:join(output,'document-narrow-copy.png')});
  const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1);assert.equal(overflow,false,'narrow window must not overflow');
  await page.setViewportSize({width:1536,height:960});
  await page.evaluate(()=>{document.documentElement.setAttribute('data-theme','dark');document.querySelector('.app').setAttribute('data-theme','dark');document.documentElement.style.fontSize='20px';});
  await page.getByRole('button',{name:'编辑',exact:true}).click();
  await page.getByRole('textbox',{name:'文档编辑区'}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,'dark theme with large type must not overflow');
  await page.screenshot({path:join(output,'document-dark-editing.png')});
  await page.getByRole('button',{name:'文档版本历史',exact:true}).click();
  // Create a saved revision in the copy so it has a real historical version.
  const edit=page.getByRole('textbox',{name:'文档编辑区'});
  const timeCell=edit.locator('td').filter({hasText:'9:00'}).locator('p');await replaceCell(timeCell,'10:00');await page.getByText('已保存 · Word 已同步',{exact:true}).waitFor();
  await page.evaluate(()=>window.documentReview.delayRestore=true);
  await page.getByRole('button',{name:'恢复此版本',exact:true}).first().click();
  await page.getByText('正在恢复历史版本…',{exact:true}).waitFor();
  assert.equal(await edit.getAttribute('contenteditable'),'false','the editor must be locked for the whole restore request');
  assert.equal(await page.getByRole('button',{name:'插入表格'}).isDisabled(),true);
  await page.evaluate(()=>{window.documentReview.delayRestore=false;window.documentReview.releaseRestore();});
  await page.getByText('已保存 · Word 已同步',{exact:true}).waitFor();
  assert.equal(await edit.getAttribute('contenteditable'),'true','editing must resume after restoring');
  await page.getByRole('button',{name:'文档版本历史',exact:true}).click();
  await page.evaluate(()=>window.documentReview.failPublication=true);
  const failingCell=edit.locator('td').filter({hasText:'9:00'}).locator('p');await replaceCell(failingCell,'11:00');
  await page.getByRole('alert').filter({hasText:'Word 文件尚未更新'}).waitFor();
  await page.waitForTimeout(3000);
  assert(await page.getByRole('alert').filter({hasText:'Word 文件尚未更新'}).isVisible(),'background refresh must retain the sync error');
  await page.evaluate(()=>window.documentReview.failPublication=false);
  await page.getByRole('button',{name:'重试同步 Word',exact:true}).click();
  await page.getByText('已保存 · Word 已同步',{exact:true}).waitFor();
  for(const scenario of ['markdown','markdown-simple']){
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?scenario=${scenario}`);
    const create=page.getByRole('button',{name:'创建可编辑副本',exact:true});await create.waitFor();
    if(scenario==='markdown'){
      await page.getByRole('button',{name:'放大预览：架构示意',exact:true}).waitFor();
      await page.locator('.katex').first().waitFor();
      await page.locator('.md-mermaid-diagram img').waitFor();
      assert(await create.isDisabled(),'lossy Markdown conversion must not silently drop images, math or diagrams');
      assert(await page.getByText(/暂不能完整转换为可编辑 Word 副本/).isVisible());
    }else{
      await create.click();await page.getByRole('button',{name:'编辑',exact:true}).waitFor();
      const bold=preview().getByText('保留格式',{exact:true});await bold.waitFor();
      assert.equal(await bold.evaluate(element=>getComputedStyle(element).fontWeight),'700');
    }
  }
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?scenario=markdown-simple`);
  const staleCopy=page.getByRole('button',{name:'创建可编辑副本',exact:true});
  await staleCopy.and(page.locator('button:enabled')).waitFor();
  await page.evaluate(() => {
    window.documentReview.failOpen = true;
    window.dispatchEvent(new Event('focus'));
  });
  const editingFailure = page.getByRole('alert').filter({ hasText: '编辑工作区暂不可用' });
  await editingFailure.waitFor();
  assert(await staleCopy.isDisabled());
  assert(await page.getByRole('heading', { name: '可编辑说明', exact: true }).isVisible());
  assert(await editingFailure.getByText('仍可阅读和复制原件内容。', { exact: true }).isVisible());
  await page.evaluate(() => { window.documentReview.failOpen = false; });
  await editingFailure.getByRole('button', { name: '重试加载编辑工作区', exact: true }).click();
  await editingFailure.waitFor({ state: 'hidden' });
  assert(await staleCopy.isEnabled());
  await page.evaluate(()=>window.documentReview.replaceMarkdown('# 外部已更新\n\n这里是重新读取后的内容。'));
  await staleCopy.click();
  await page.getByRole('alert').filter({hasText:'原文件已变化'}).waitFor();
  assert(await staleCopy.isDisabled());
  await page.getByRole('button',{name:'重新读取文件',exact:true}).click();
  await page.getByText('这里是重新读取后的内容。',{exact:true}).waitFor();
  await staleCopy.click();
  await page.getByRole('button',{name:'编辑',exact:true}).waitFor();
  await preview().getByText('这里是重新读取后的内容。',{exact:true}).waitFor();
  for(const [label,format] of [['Word','docx'],['PDF','pdf']]) {
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?scenario=missing-source`);
    await page.getByText('原件缺失 · 已恢复编辑稿 · 版本 2',{exact:true}).waitFor();
    await page.getByRole('heading',{name:'已从备份恢复的内容',exact:true}).waitFor();
    assert.equal(await page.getByRole('button',{name:'编辑',exact:true}).count(),0);
    assert.equal(await page.getByRole('button',{name:'保存到 Word',exact:true}).count(),0);
    await page.getByRole('button',{name:'导出文档',exact:true}).click();
    await page.getByRole('menuitem',{name:`另存为 ${label}`,exact:true}).click();
    await page.getByText('已导出恢复的编辑稿',{exact:true}).waitFor();
    const office = page.locator('.artifact-file-preview--office .office-workbench');
    await page.locator(`[role="tab"][title="/review/导出恢复稿.${format}"][aria-selected="true"]`).waitFor();
    if (format === 'pdf') {
      await office.locator('.office-page--pdf[data-page-rendered=true] canvas').waitFor();
    } else {
      await office.frameLocator('.office-workbench__stage iframe').getByText('已从备份恢复的内容', { exact: true }).waitFor();
    }
    const calls=await page.evaluate(()=>window.documentReview.calls);
    assert.equal(calls.filter(({command})=>command==='document_workspace_export').length,1);
    assert(calls.some(({command,args})=>command==='read_file_base64' && args.path===`/review/导出恢复稿.${format}`));
    assert(!calls.some(({command})=>command==='document_workspace_save'||command==='document_workspace_publish'));
  }
  assert.deepEqual(errors,[]);
  console.log(`Document preview/editing, durable saves, restore locking, sync recovery, Agent/history/conflict, faithful Markdown conversion and missing-source exports passed. Evidence: ${output}`);
}catch(error){
  if(page){await page.screenshot({path:join(output,'failure.png')});console.log('Failure evidence:',output);console.log(await page.locator('body').innerText());console.log(await page.evaluate(()=>({records:window.documentReview?.records,errors:window.documentReview?.calls.slice(-8)})));}
  throw error;
}finally{await browser?.close();await server.close();}
