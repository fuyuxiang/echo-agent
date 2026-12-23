import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";
import { openWorkspaceView } from "./session-review-navigation.mjs";
const output=reviewOutput(mkdtempSync(join(tmpdir(),"echo-unified-tool-modes-")));
console.log(`Unified tool modes evidence: ${output}`);
const server=await createUiReviewServer(0),base=`http://127.0.0.1:${server.httpServer.address().port}/__ui-review`;
let browser,page;const evidence=[],errors=[];
try {
  browser=await(await reviewChromium()).launch({headless:true,executablePath:process.env.CHROME_BIN});
  page=await browser.newPage();page.setDefaultTimeout(15000);page.setDefaultNavigationTimeout(60000);page.on("pageerror",error=>errors.push(error.message));
  await page.addInitScript(()=>{localStorage.removeItem("echoagent.drafts.v1");localStorage.removeItem("echoagent.session-controls.v1");});
  for(const [width,height,theme] of [[1440,900,"light"],[390,844,"dark"]]) for(const mode of ["default","browser_use","computer_use"]) for(const state of ["running","paused","complete","approval"]) {
    await page.setViewportSize({width,height});await page.goto(`${base}?surface=workbench&state=${state==="approval"?"running":state}&automationMode=${mode}&theme=${theme}${state==="approval"?"&automationApproval=1":""}`);
    await page.locator(".session-header").waitFor();
    if(width<720) await page.getByRole("button",{name:"收起侧边栏",exact:true}).click();
    const composer=page.locator(".echo-composer");await composer.waitFor();
    assert.equal(await page.locator(".task-execution-status, .automation-control").count(),0);
    assert.equal(await page.locator(".chatview__footer .session-turn-feedback").count(),0);
    assert.equal(await page.getByText(/正在处理任务，可随时说|可继续补充任务要求|浏览器数据与访问范围/).count(),0);
    if(state==="running") {
      const stop = composer.getByRole("button",{name:"停止任务",exact:true});
      const pause = composer.getByRole("button",{name:"暂停当前任务",exact:true});
      await stop.waitFor();
      assert.equal(await pause.count(),0);
      assert.equal(await page.locator(".session-turn-feedback").count(),0);
      await page.locator(".echo-composer__input").fill("运行期间继续补充的要求");
      await page.getByRole("button",{name:"加入队列",exact:true}).waitFor();
      await stop.waitFor();
      assert.equal(await pause.count(),0);
    }
    if(state==="paused") {
      const feedback=page.locator(".chatview__scroll .session-turn-feedback");
      await feedback.waitFor();
      assert.equal(await page.locator(".session-turn-feedback").count(),1);
      await feedback.scrollIntoViewIfNeeded();
      const resume=feedback.getByRole("button",{name:"继续任务",exact:true});
      if(mode==="default"){
        await resume.click({trial:true});
      }else{
        assert.equal(await resume.count(),0,"tool modes require explicit instructions to resume");
        assert.match(await feedback.textContent(), /可(?:直接)?发送(?:新)?消息/);
        await page.screenshot({path:join(output,`${mode}-${state}-${width}-${theme}.png`)});
        const text="继续当前任务，操作前请按原权限确认";
        await composer.getByRole("textbox",{name:"输入问题或任务"}).fill(text);
        await composer.getByRole("button",{name:"发送",exact:true}).click();
        await feedback.waitFor({state:"detached"});
        const sends=await page.evaluate(()=>window.workbenchCalls.filter(call=>call.command==="review_send"));
        assert.equal(sends.length,1);
        assert.equal(sends[0].args.sessionId,"review-conversation");
        assert.equal(sends[0].args.text,text);
      }
    }
    if(state==="approval") {
      const card=page.getByRole("region",{name:"操作授权"});await card.waitFor();
      assert.equal(await card.getAttribute("class"),"perm-inline");
      assert.equal(await card.locator("details[open]").count(),0);
      assert.ok(!(await card.textContent()).includes("hidden-token"));
      assert.equal(await card.getByText("https://example.com/send",{exact:true}).isVisible(),true,"approval destination is visible before expanding technical details");
      assert.equal(await card.getByText("发送",{exact:true}).isVisible(),true,"approval target is visible");
      const geometry=await card.evaluate(el=>{const r=el.getBoundingClientRect();const c=document.querySelector(".echo-composer").getBoundingClientRect();return{width:r.width,composerWidth:c.width,overflow:el.scrollWidth>el.clientWidth+1};});
      assert.ok(Math.abs(geometry.width-geometry.composerWidth)<1);assert.equal(geometry.overflow,false);
      await page.screenshot({path:join(output,`${mode}-${state}-${width}-${theme}.png`)});
      await card.getByRole("button",{name:"允许一次",exact:true}).click();await card.waitFor({state:"hidden"});
    } else if(state!=="paused"||mode==="default") await page.screenshot({path:join(output,`${mode}-${state}-${width}-${theme}.png`)});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
    evidence.push({width,height,theme,mode,state});
  }
  for(const [width,theme] of [[1280,"light"],[390,"dark"]]) {
    await page.setViewportSize({width,height:900});
    await page.goto(`${base}?surface=workbench&state=empty&noNativeTask=1&theme=${theme}&networkApproval=1`,{waitUntil:"domcontentloaded"});
    await page.waitForFunction(() => {
      const panel = document.querySelector("#session-workspace");
      const header = document.querySelector(".session-header");
      return (panel && !panel.hidden) || (header && getComputedStyle(header).visibility !== "hidden");
    });
    const narrow = width < 720;
    if (narrow) await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
    await openWorkspaceView(page,"网页");
    const tools=page.getByRole("button",{name:"网页工具",exact:true});
    await tools.click();
    const controls=page.getByRole("region",{name:"当前任务的浏览器",exact:true});
    const checkbox=controls.getByRole("checkbox",{name:"允许访问本机与内网",exact:true});await checkbox.waitFor();
    const browserCalls=()=>page.evaluate(()=>window.workbenchCalls.filter(c=>["automation_set_private_network","automation_clear_browser_data"].includes(c.command)));
    assert.equal(await checkbox.isChecked(),false);await checkbox.click();
    const approval=page.getByRole("region",{name:"操作授权"});await approval.waitFor();
    if (narrow) {
      // A full-width workspace closes to reveal its decision in the main conversation.
      assert(await page.locator(".chatview__main").getByRole("region", { name: "操作授权" }).isVisible());
      assert(await controls.isHidden());
      const status = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("automation_status", { sessionId: "review-conversation" }));
      assert.equal(status.allowPrivateNetwork, false, "network access remains disabled until explicit approval");
    } else {
      assert.equal(await checkbox.isChecked(),false,"network access remains disabled until explicit approval");
      assert.equal(await controls.getByRole("region",{name:"操作授权"}).count(),1);
      await tools.click();
      assert.equal(await approval.isVisible(),true,"the pending approval remains accessible with browser tools collapsed");
    }
    await approval.getByRole("button",{name:"允许一次",exact:true}).click();await approval.waitFor({state:"hidden"});
    if (narrow) await openWorkspaceView(page, "网页");
    if (!await controls.isVisible()) await tools.click();
    await page.waitForFunction(()=>document.querySelector(".browser-preview__task-access input[type=checkbox]")?.checked===true);
    assert.deepEqual((await browserCalls()).map(c=>c.args),[{sessionId:"review-conversation",allowed:true}]);
    const clear=controls.getByRole("button",{name:"清除任务浏览器数据",exact:true});
    await clear.click();
    const dialog=page.getByRole("alertdialog",{name:"清除该任务的浏览器数据？"});await dialog.waitFor();
    await dialog.getByRole("button",{name:"取消",exact:true}).click();
    assert.equal((await browserCalls()).length,1);
    await clear.click();await dialog.getByRole("button",{name:"清除",exact:true}).click();
    await page.getByText("该任务的浏览器数据已清除。",{exact:true}).waitFor();
    assert.deepEqual((await browserCalls())[1].args,{sessionId:"review-conversation"});
    assert.equal(await clear.isEnabled(),false);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
    await page.screenshot({path:join(output,`browser-tools-${width}-${theme}.png`)});
    evidence.push({width,theme,state:"browser-tools"});
  }
  assert.deepEqual(errors,[]);writeFileSync(join(output,"evidence.json"),JSON.stringify({layouts:evidence,errors},null,2));
  console.log(JSON.stringify({ok:true,output,layouts:evidence.length,errors},null,2));
} catch(error) { if(page)await page.screenshot({path:join(output,"failure.png")}).catch(()=>{});throw error; }
finally {await browser?.close();await server.close();}
