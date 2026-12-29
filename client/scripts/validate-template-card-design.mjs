import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output=reviewOutput(mkdtempSync(join(tmpdir(),"echo-template-cards-")));
const server=await createUiReviewServer(0);
const origin=`http://127.0.0.1:${server.httpServer.address().port}`;
const layouts=[];
let browser;
const presentation=async page=>page.locator(".template-card").first().evaluate(card=>{
  const style=(element,keys)=>{const css=getComputedStyle(element);return Object.fromEntries(keys.map(key=>[key,css[key]]));};
  const typography=["fontFamily","fontSize","fontWeight","lineHeight","color"];
  const grid=getComputedStyle(card.parentElement);
  return {
    card:style(card,["minHeight","padding","gap","borderRadius","borderColor","borderWidth","backgroundColor","boxShadow"]),
    icon:style(card.querySelector(".resource-icon"),["width","height","borderRadius","backgroundColor","color"]),
    iconGraphic:style(card.querySelector(".resource-icon svg"),["width","height","color"]),
    title:style(card.querySelector(".resource-template__title"),typography),
    description:style(card.querySelector(".resource-template__description"),typography),
    grid:{columns:grid.gridTemplateColumns.split(" ").length,gap:grid.gap},
  };
});
try {
  browser=await(await reviewChromium()).launch({headless:true,executablePath:process.env.CHROME_BIN});
  for(const [width,height] of [[1024,768],[1280,800],[1440,1080],[1920,1080]]) {
    for(const font of [13,18]) for(const theme of ["light","dark"]) {
      const page=await browser.newPage({viewport:{width,height}});
      page.setDefaultNavigationTimeout(60000);
      await page.addInitScript(font=>{
        const observer=new MutationObserver(()=>{if(document.documentElement){document.documentElement.style.fontSize=`${16*font/13}px`;observer.disconnect();}});
        observer.observe(document,{childList:true,subtree:true});
      },font);
      const errors=[];page.on("pageerror",error=>errors.push(error.message));
      await page.goto(`${origin}/__ui-review?surface=automation-templates&theme=${theme}`,{waitUntil:"networkidle"});
      await page.getByRole("heading",{name:"推荐模板",exact:true}).waitFor();
      assert.equal(await page.locator(".template-card").count(),6);
      for(const collapsed of [false,true]) {
        if(collapsed) await page.getByRole("button",{name:"收起侧边栏",exact:true}).click();
        const automation=await presentation(page);
        assert.ok(automation.grid.columns>=1,"Automation template grid remains available");
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),"Template grid causes horizontal overflow");
        layouts.push({width,height,font,theme,collapsed,presentation:automation});
        if(!collapsed && width===1440 && ((font===13 && theme==="light") || (font===18 && theme==="dark"))) await page.screenshot({path:join(output,`automation-templates-${font}-${theme}.png`)});
      }
      const first=page.locator(".template-card").first();
      await first.focus();
      await page.keyboard.press("Tab");
      const next=page.locator(".template-card").nth(1);
      assert(await next.evaluate(element=>element===document.activeElement),"Keyboard cannot move between template choices");
      assert.equal(await next.evaluate(element=>getComputedStyle(element).outlineStyle),"solid","Keyboard focus is missing from template choices");
      assert.deepEqual(errors,[]);
      await page.close();
    }
    console.log(`Template presentation passed at ${width}×${height}`);
  }
  // Exercise every real template against the production editor without saving.
  const page=await browser.newPage({viewport:{width:1280,height:800}});
  page.setDefaultNavigationTimeout(60000);
  await page.goto(`${origin}/__ui-review?surface=automation-templates`,{waitUntil:"networkidle"});
  const templates=await page.evaluate(async()=>{
    const {createAutomationTemplates}=await import("/src/components/automation/template-config.ts");
    return createAutomationTemplates().map(({title,prompt})=>({title,prompt}));
  });
  for(const [index,template] of templates.entries()) {
    await page.goto(`${origin}/__ui-review?surface=automation-templates`,{waitUntil:"networkidle"});
    if(index>=6) await page.getByRole("button",{name:"更多模板",exact:true}).click();
    await page.locator(".template-card").filter({has:page.getByText(template.title,{exact:true})}).click();
    await page.getByRole("button",{name:"查看示例",exact:true}).waitFor();
    assert.equal(await page.locator(".atm-template-form details").count(),0);
    assert.equal(await page.getByRole("textbox",{name:"任务要求",exact:true}).count(),0);
    assert(await page.getByRole("button",{name:"创建任务",exact:true}).isDisabled());
    if(index===6 || index===1 || index===9) await page.screenshot({path:join(output,index===6?"agenda-editor.png":"template-"+index+".png")});
    if(index===6) {
      await page.locator(".atm-custom-select-trigger").click();
      await page.getByRole("option",{name:"周一至周五",exact:true}).click();
      await page.locator(".atm-time-picker-trigger").click();
      await page.locator(".atm-time-picker-column").first().getByText("11",{exact:true}).click();
      await page.locator(".atm-time-picker-column").last().getByText("30",{exact:true}).click();
      await page.getByRole("heading",{name:template.title,exact:true}).click();
    }
    await page.getByRole("button",{name:"查看示例",exact:true}).click();
    await page.getByLabel("成果示例").waitFor();
    await page.getByRole("button",{name:"返回设置",exact:true}).click();
    await page.getByRole("button",{name:"任务设置",exact:true}).click();
    assert.equal(await page.locator(".atm-editor-dialog--template details").count(),0);
    if(index===6) await page.screenshot({path:join(output,"settings.png")});
    assert.equal(await page.getByRole("textbox",{name:"名称",exact:true}).inputValue(),template.title);
    assert.equal(await page.getByRole("textbox",{name:"任务要求",exact:true}).inputValue(),template.prompt);
    await page.getByRole("button",{name:"完成",exact:true}).click();
    await page.getByRole("button",{name:"创建任务",exact:true}).waitFor();
    if(index===6) {
      assert.equal(await page.locator(".atm-custom-select-trigger").innerText(),"周一至周五");
      assert.equal(await page.locator(".atm-time-picker-value").innerText(),"11:30");
      await page.setViewportSize({width:350,height:540});
      assert(await page.locator(".atm-template-form").evaluate(form => {
        const {top,left}=form.getBoundingClientRect();
        return form.clientWidth>=300 && form.contains(document.elementFromPoint(left+28,top+28));
      }));
      await page.setViewportSize({width:1280,height:800});
    }
  }
  writeFileSync(join(output,"presentation.json"),JSON.stringify(layouts,null,2));
  console.log(`Passed ${layouts.length} automation template layouts and ${templates.length} template editor prefills; evidence: ${output}`);
} finally {await browser?.close();await server.close();}
