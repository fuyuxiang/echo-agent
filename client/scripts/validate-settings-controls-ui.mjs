import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";
import { inspectButtonBackgrounds, assertButtonBackgrounds } from "./ui-button-audit.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-settings-controls-")));
const server = await createUiReviewServer(0);
const base = `http://127.0.0.1:${server.httpServer.address().port}`;
const evidence = [];
const surfaces = ["model", "notify-channels", "agent-mail", "weixin-unconnected", "weixin-connected", "general", "personalize", "shortcuts", "memory", "personal-memory", "usage", "data", "archived", "security", "help"];
const variants = [[1440,1000,"light",13], [1440,1000,"dark",13], [1024,680,"light",18], [1024,680,"dark",18]];
let browser;
function surfaceRoot(surface) {
  if (surface === "weixin-unconnected") return ".assistant-weixin-dialog";
  if (surface === "weixin-connected") return ".assistant-chat";
  return ".settings-modal";
}
async function inspect(page, context) {
  await page.mouse.move(0,0);
  const audit = await inspectButtonBackgrounds(page, context.theme);
  assertButtonBackgrounds(audit, JSON.stringify(context));
  const controls = await page.locator(surfaceRoot(context.surface)).evaluate(root => {
    const visible = element => element.getClientRects().length && getComputedStyle(element).visibility !== "hidden";
    const probe = document.createElement("span"); root.append(probe);
    const token = (property, value) => { probe.style[property] = value; return getComputedStyle(probe)[property]; };
    const palette = {
      disabled: token("backgroundColor", "var(--echo-control-disabled-bg)"),
      disabledForeground: token("color", "var(--echo-control-disabled-fg)"),
      disabledBorder: token("borderTopColor", "var(--echo-border-default)"),
      primary: token("backgroundColor", "var(--echo-button-primary-bg)"),
      secondary: token("backgroundColor", "var(--echo-button-secondary-bg)"),
      border: token("borderTopColor", "var(--echo-button-secondary-border)"),
      fieldBorder: token("borderTopColor", "var(--echo-border-control)"),
      foreground: token("color", "var(--echo-button-secondary-fg)"),
      danger: token("color", "var(--echo-button-danger-fg)"),
      selectedSurface: token("backgroundColor", "var(--echo-search-selected)"),
      selectedText: token("color", "var(--echo-search-text)"),
      actionRadius: token("borderTopLeftRadius", "var(--echo-radius-full)"),
      fieldRadius: token("borderTopLeftRadius", "var(--echo-radius-2xl)"),
      fontSize: token("fontSize", "var(--echo-control-font-size)"),
      bodySize: token("fontSize", "var(--echo-body-size)"),
      captionSize: token("fontSize", "var(--echo-caption-size)"),
      fontFamily: getComputedStyle(root).fontFamily,
    };
    probe.remove();
    const selections = [...root.querySelectorAll('.settings-navigation__item[aria-current],:is(.theme-toggle__btn,.notification-filter,.archived-settings__scope,.quota-panel__period-btn)[aria-pressed="true"]')].map(element => {
      const css = getComputedStyle(element);
      return { name: element.textContent.trim(), current: element.hasAttribute("aria-current"), background: css.backgroundColor, color: css.color, weight: Number(css.fontWeight) };
    });
    const buttons = [...root.querySelectorAll("button:is(.settings-btn,.form-button,.echo-button,.btn)")].filter(visible).map(element => {
      const css = getComputedStyle(element);
      const ghost = /(?:settings-btn|form-button|echo-button|btn)--ghost/.test(element.className);
      const primary = /(?:settings-btn|form-button|echo-button|btn)--primary/.test(element.className);
      const danger = /(?:settings-btn|form-button|echo-button|btn)--danger(?:\s|$)/.test(element.className);
      const selected = element.matches('.notify-panel__btn[aria-checked="true"],[aria-pressed="true"]');
      const expectedBackground = element.disabled ? palette.disabled : selected ? palette.selectedSurface : ghost ? "rgba(0, 0, 0, 0)" : primary ? palette.primary : palette.secondary;
      const expectedSize = element.matches(".provider-card__row-edit") ? palette.bodySize : element.matches(".provider-card__badge") ? palette.captionSize : palette.fontSize;
      return { name: (element.getAttribute("aria-label") || element.textContent).trim(), classes:element.className,
        background:css.backgroundColor, expectedBackground, border:css.borderTopColor,
        expectedBorder:element.disabled ? palette.disabledBorder : ghost || primary ? "rgba(0, 0, 0, 0)" : palette.border,
        color:css.color, danger, expectedDanger:palette.danger, radius:css.borderTopLeftRadius,
        fontSize:css.fontSize, expectedSize, fontFamily:css.fontFamily, height:element.getBoundingClientRect().height, opacity:css.opacity, disabled:element.disabled,
        clipped:element.scrollWidth > element.clientWidth + 2,
      };
    });
    const exceptions = ".settings-search__results > button,.personal-memory__toolbar [role=tab],.settings-navigation__item,.settings-modal__close,.provider-card__badge--error,.models-settings-panel__editor-close,.model-connection-editor__chips button,.model-provider-picker__option,.model-provider-picker__saved,.model-provider-picker__selected,.theme-toggle__btn,.resources-panel__tab,.memory-editor__close,.archived-settings__scope,.notification-filter,.notification-row__mark,.notification-row__session,.quota-panel__period-btn,.help-card";
    const primitives = '[data-slot="switch"][aria-checked],.settings-disclosure > [data-slot="collapsible-trigger"][aria-expanded],.data-settings__link[data-slot="button"]';
    const unmanaged = [...root.querySelectorAll("button")].filter(visible).filter(element => !element.matches(`.settings-btn,.form-button,.echo-button,.btn,${primitives},${exceptions}`)).map(element => ({name:element.textContent.trim(),classes:element.className}));
    const fields = [...root.querySelectorAll("input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=hidden]),select,textarea")].filter(visible).filter(element => !element.closest(".archived-settings__search")).map(element => {
      const css = getComputedStyle(element);
      return { name:element.getAttribute("aria-label") || element.id || element.getAttribute("placeholder"), classes:element.className,
        border:css.borderTopColor, radius:css.borderTopLeftRadius, disabled:element.matches(":disabled"),
        expectedRadius: element.matches("select.echo-select,.settings-search input") ? palette.actionRadius : palette.fieldRadius,
        focused:element === document.activeElement, invalid:element.getAttribute("aria-invalid") === "true",
      };
    });
    const overflow = root.scrollWidth > root.clientWidth + 1;
    return {palette,buttons,fields,selections,unmanaged,overflow};
  });
  evidence.push({context,...controls});
  writeFileSync(join(output,"controls.json"),JSON.stringify(evidence,null,2));
  assert.deepEqual(controls.unmanaged,[],`Unmanaged action: ${JSON.stringify(context)}`);
  assert(!controls.overflow, `Settings overflow: ${JSON.stringify(context)}`);
  if (surfaceRoot(context.surface) === ".settings-modal") {
    assert.equal(controls.selections.filter(item => item.current).length, 1, `Current settings category: ${context.surface}`);
    assert.equal(controls.palette.primary, controls.palette.selectedText, `Primary settings action: ${context.surface}`);
    for (const item of controls.selections) {
      const label = `${context.surface}/${context.theme} ${item.name}`;
      assert.equal(item.background, controls.palette.selectedSurface, `${label}: selected background`);
      assert.equal(item.color, controls.palette.selectedText, `${label}: selected text`);
      assert(item.weight >= 600, `${label}: selection needs a non-color cue`);
    }
  }
  for (const button of controls.buttons) {
    const label = `${JSON.stringify(context)} ${button.name}`;
    assert.equal(button.background,button.expectedBackground,`${label}: background`);
    assert.equal(button.border,button.expectedBorder,`${label}: border`);
    assert.equal(button.radius,controls.palette.actionRadius,`${label}: radius`);
    assert.equal(button.fontSize,button.expectedSize,`${label}: typography`);
    assert.equal(button.fontFamily,controls.palette.fontFamily,`${label}: font family`);
    if(button.danger && !button.disabled) assert.equal(button.color,button.expectedDanger,`${label}: danger foreground`);
    assert(!button.clipped,`${label}: clipped label`);
    assert(button.height >= 31.5, `${label}: insufficient target height`);
    if(button.disabled) {
      assert.equal(button.opacity,"1",`${label}: disabled state uses neutral colors without inherited fading`);
      assert.equal(button.color,controls.palette.disabledForeground,`${label}: neutral disabled foreground`);
    }
  }
  for (const field of controls.fields) {
    if(!field.focused && !field.invalid) assert.equal(field.border,field.disabled ? controls.palette.disabledBorder : controls.palette.fieldBorder,`${JSON.stringify(context)} ${field.name}: field border`);
    assert.equal(field.radius,field.expectedRadius,`${JSON.stringify(context)} ${field.name}: field radius`);
  }
}
try {
  browser = await (await reviewChromium()).launch({headless:true,executablePath:process.env.CHROME_BIN});
  for (const [width,height,theme,font] of variants) {
    const page = await browser.newPage({viewport:{width,height}});
    page.setDefaultNavigationTimeout(60000);
    const errors=[]; page.on("pageerror",error=>errors.push(error.message));
    await page.addInitScript(font=>{
      localStorage.setItem("echoagent.fontSize", String(font));
      const observer=new MutationObserver(()=>{if(document.documentElement){document.documentElement.style.fontSize=`${16*font/13}px`;observer.disconnect();}});
      observer.observe(document,{childList:true,subtree:true});
    },font);
    for(const surface of surfaces) {
      await page.goto(`${base}/__ui-review?surface=${surface}&theme=${theme}&settingsDesign=1&notificationState=records`,{waitUntil:"networkidle"});
      await page.locator(surfaceRoot(surface)).waitFor();
      if (surface === "weixin-connected") await page.getByRole("region", { name: "Echo 欢迎消息" }).getByText("微信已连接", { exact: true }).waitFor();
      assert(Math.abs(await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize)) - 16*font/13) < .01,`${surface}: requested reading size was reset`);
      await inspect(page,{surface,width,height,theme,font});
      if(width===1440 && ["model","agent-mail","weixin-unconnected","notify-channels","general","personalize","memory","usage","data","security","help","weixin-connected"].includes(surface)) {
        await page.evaluate(() => document.activeElement?.blur());
        await page.screenshot({path:join(output,`${surface}-${theme}.png`)});
      }
      if (width === 1024 && ["general", "usage", "security"].includes(surface)) await page.screenshot({path:join(output,`${surface}-${theme}-1024.png`)});
      if (surface === "data") {
        await page.locator('[data-setting-id="data-directory"] > summary').click();
        await page.getByRole("button", { name: "打开文件夹", exact: true }).waitFor();
        await inspect(page,{surface:"data-directory",width,height,theme,font});
        assert(await page.getByText("/Users/review/.echo-agent", { exact: true }).isVisible());
        assert.equal(await page.getByText("查看备份范围", { exact: true }).count(), 0);
        assert.equal(await page.getByText("旧版工作台资料", { exact: true }).count(), 0);
      }
      if (surface === "security") await page.locator(".permission-rule-builder").waitFor({state:"visible"});
      const secondarySelector = surface === "memory" ? ".personal-memory__legacy .resources-panel" : undefined;
      if (secondarySelector) assert.equal(await page.locator(secondarySelector).isVisible(),false,`${surface}: secondary details crowd the initial page`);
      if (surface === "memory") {
        await page.getByRole("button",{name:"管理",exact:true}).click();
        await page.getByRole("button",{name:"更多",exact:true}).click();
        await page.getByRole("menuitem",{name:"原有记忆文档",exact:true}).click();
      }
      const disclosures = page.locator(".settings-disclosure");
      for (let index = 0; index < await disclosures.count(); index += 1) {
        const details = disclosures.nth(index);
        const trigger = details.locator(":scope > [data-slot=collapsible-trigger]");
        if (await trigger.getAttribute("aria-expanded") === "false") await trigger.click();
        assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      }
      if (secondarySelector) await page.locator(secondarySelector).waitFor({state:"visible"});
      if (secondarySelector) assert.equal(await page.locator(secondarySelector).isVisible(),true,`${surface}: secondary controls cannot be reached`);
      if (await disclosures.count()) await inspect(page,{surface:`${surface}-details`,width,height,theme,font});
      if(surface==="model") {
        await page.getByRole("button",{name:"添加模型",exact:true}).click();
        const modelEditor = page.getByRole("dialog",{name:"添加模型",exact:true});
        const custom = modelEditor.getByRole("button",{name:"自定义接口",exact:true});
        await custom.waitFor();
        await inspect(page,{surface:"model-provider-select",width,height,theme,font});
        await custom.click();
        await modelEditor.getByLabel("接口地址",{exact:true}).waitFor();
        await inspect(page,{surface:"model-editor-new",width,height,theme,font});
        await modelEditor.getByText("高级配置",{exact:true}).click();
        await inspect(page,{surface:"model-editor-advanced",width,height,theme,font});
      }
      if(surface==="notify-channels") {
        await page.getByRole("button",{name:"添加渠道",exact:true}).click();
        await inspect(page,{surface:"notify-editor",width,height,theme,font});
      }
      if(surface==="personal-memory") {
        await page.getByRole("button",{name:"管理",exact:true}).click();
        await page.getByRole("button",{name:"更多",exact:true}).click();
        await page.getByRole("menuitem",{name:"添加记忆",exact:true}).click();
        await inspect(page,{surface:"memory-editor",width,height,theme,font});
        const key = page.getByLabel("记忆键名（选填）");
        assert.equal(await key.inputValue(), "", "New memories should derive a key until the user names them");
        await key.fill("年度「预算」");
        assert.equal(await key.inputValue(), "年度「预算」");
      }
    }
    assert.deepEqual(errors,[]);
    console.log(`Settings palette and controls passed at ${width}×${height}, ${theme}, font ${font}`);
    await page.close();
  }
  const stateChecks=[];
  for(const theme of ["light","dark"]) {
    const page=await browser.newPage({viewport:{width:1440,height:1000}});
    await page.goto(`${base}/__ui-review?surface=agent-mail&notificationState=records&theme=${theme}`,{waitUntil:"networkidle"});
    for(const name of ["刷新","清空"]) {
      const button=page.getByRole("button",{name,exact:true});
      await button.hover();
      const hovered=await button.evaluate(element=>{
        const css=getComputedStyle(element), probe=document.createElement("span");
        const danger=element.classList.contains("echo-button--danger");
        probe.style.backgroundColor=danger?"var(--echo-button-danger-bg-soft-hover)":"var(--echo-button-ghost-bg-hover)";
        element.append(probe); const expected=getComputedStyle(probe).backgroundColor; probe.remove();
        return {actual:css.backgroundColor,expected,border:css.borderTopColor};
      });
      assert.equal(hovered.actual,hovered.expected,`${theme} ${name}: hover drift`);
      await page.keyboard.press("Tab"); await button.focus();
      assert.equal(await button.evaluate(element=>getComputedStyle(element).outlineStyle),"solid",`${theme} ${name}: keyboard focus missing`);
      stateChecks.push({theme,name,hovered});
    }
    await page.goto(`${base}/__ui-review?surface=weixin-unconnected&theme=${theme}`,{waitUntil:"networkidle"});
    // The bind dialog requests the initial QR code automatically.
    const refresh=page.getByRole("button",{name:"刷新二维码",exact:true});
    await refresh.hover();
    const refreshHover=await refresh.evaluate(element=>{
      const probe=document.createElement("span");probe.style.backgroundColor="var(--echo-button-ghost-bg-hover)";element.append(probe);
      const expected=getComputedStyle(probe).backgroundColor;probe.remove();return {actual:getComputedStyle(element).backgroundColor,expected};
    });
    assert.equal(refreshHover.actual,refreshHover.expected,`${theme}: QR refresh hover drift`);
    const bounds=await refresh.boundingBox();
    await page.mouse.move(bounds.x+bounds.width/2,bounds.y+bounds.height/2);await page.mouse.down();
    const pressed=await refresh.evaluate(element=>{
      const probe=document.createElement("span");probe.style.backgroundColor="var(--echo-button-ghost-bg-active)";element.append(probe);
      const expected=getComputedStyle(probe).backgroundColor;probe.remove();return {actual:getComputedStyle(element).backgroundColor,expected};
    });
    assert.equal(pressed.actual,pressed.expected,`${theme}: QR refresh pressed drift`);
    await page.mouse.move(0,0);await page.mouse.up();
    await page.goto(`${base}/__ui-review?surface=general&theme=${theme}`,{waitUntil:"networkidle"});
    await page.keyboard.press("Tab");
    const field=page.getByRole("combobox",{name:"搜索设置",exact:true});
    await field.blur();
    const restingBorder=await field.evaluate(element=>getComputedStyle(element).borderTopColor);
    await field.focus();
    assert.notEqual(await field.evaluate(element=>getComputedStyle(element).borderTopColor),restingBorder,`${theme}: field focus missing`);
    assert.equal(await field.evaluate(element=>getComputedStyle(element).outlineStyle),"none",`${theme}: duplicate input outline`);
    await page.close();
  }
  // Settings overrides must not change the project palette.
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  await page.goto(`${base}/__ui-review?surface=projects`,{waitUntil:"networkidle"});
  assertButtonBackgrounds(await inspectButtonBackgrounds(page,"light"),"Project palette after settings changes");
  await page.close();
  writeFileSync(join(output,"states.json"),JSON.stringify(stateChecks,null,2));
  console.log(`Passed ${evidence.length} settings page/editor checks, hover/pressed/focus states and the project palette check; evidence: ${output}`);
} finally {await browser?.close();await server.close();}
