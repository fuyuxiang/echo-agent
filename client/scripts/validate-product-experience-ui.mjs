import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";
import { inspectRenderedColors } from "./ui-color-audit.mjs";

const baseline = process.argv.includes("--baseline");
const layoutOnly = process.argv.includes("--search-layout-only");
const output = reviewOutput(`/private/tmp/echo-product-${baseline ? "before" : "after"}`);
const baselineRevision = process.env.UI_REVIEW_BASELINE_REVISION || "f6ccbd59f0807113990222fd1cfab3f75276f376";
console.log(`Starting ${baseline ? "historical" : "current"} product acceptance; output: ${output}`);
const server = await createUiReviewServer(0, { baseline, baselineRevision, currentFixtures:true, fixture:"/scripts/fixtures/product-experience-review.tsx" });
const browser = await (await reviewChromium()).launch({headless:true, executablePath:process.env.CHROME_BIN});
const base = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review`;
const evidence = [], flows = [], errors = [];
const inspect = async (page, id, condition, contentSelector = ".conversation-search-modal__item-title") => {
  const geometry = await page.evaluate(() => {
    const selectors = [".conversation-search-modal", ".conversation-search-modal__footer", ".conversation-search-modal__close", ".conversation-search-modal__retry", ".kb-panel__head", ".kb-panel__search", '[role="alert"]'];
    return { overflow:document.documentElement.scrollWidth > innerWidth + 1,
      observations:{results:document.querySelectorAll(".conversation-search-modal__item").length,
        directories:document.querySelectorAll(".conversation-search-modal__item-cwd").length,
        alerts:[...document.querySelectorAll('[role="alert"]')].map(e=>e.textContent),
        sourceLabels:[...document.querySelectorAll(".kb-panel__row-source")].map(e=>e.textContent)},
      elements:selectors.flatMap(selector=>[...document.querySelectorAll(selector)].map(element=>{
        const r=element.getBoundingClientRect(); return {selector,x:r.x,y:r.y,right:r.right,bottom:r.bottom};
      })) };
  });
  assert.equal(geometry.overflow, false);
  assert(geometry.elements.every(r=>r.x>=0 && r.right<=condition.width+1 && r.y>=0 && r.bottom<=condition.height+1), JSON.stringify(geometry));
  const colors = await page.evaluate(inspectRenderedColors);
  const isKnowledge = geometry.elements.some(element => element.selector === ".kb-panel__head");
  const observedContent = colors.text.some(item => isKnowledge
    ? item.selector.startsWith("h1.") && item.text === "知识库"
    : item.selector.includes(contentSelector));
  assert(observedContent, "Color audit did not observe the actual page content");
  if (!baseline && id.startsWith("PX02")) assert(colors.text.some(item=>item.selector.includes("conversation-search-modal__item-cwd")), "Directory text was not measured");
  if (!baseline) assert.deepEqual([...colors.failures,...colors.controlFailures],[]);
  const filename = `${id}-${condition.width}-${condition.theme}-${condition.font}.png`;
  await page.screenshot({path:join(output, filename)});
  evidence.push({id,condition,filename,geometry,colors});
};

async function verifySearchLayout(page, condition, requireScroll = false) {
  await page.evaluate(() => document.fonts.ready);
  const layout = await page.locator(".conversation-search-modal").evaluate(panel => {
    const rect = element => {
      const box = element.getBoundingClientRect();
      return { x: box.x, y: box.y, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
    };
    const visible = element => {
      const box = element.getBoundingClientRect();
      return box.x >= 0 && box.y >= 0 && box.right <= innerWidth && box.bottom <= innerHeight
        && element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    };
    const body = panel.querySelector(".conversation-search-modal__body"), input = panel.querySelector("input");
    const title = panel.querySelector(".conversation-search-modal__item-title"), metadata = panel.querySelector(".conversation-search-modal__item-cwd");
    return { panel: rect(panel), body: rect(body), footer: rect(panel.querySelector(".conversation-search-modal__footer")),
      footerVisible: visible(panel.querySelector(".conversation-search-modal__footer")), closeVisible: visible(panel.querySelector(".conversation-search-modal__close")),
      bodyScrollable: body.scrollHeight > body.clientHeight, overflowY: getComputedStyle(body).overflowY,
      fontFamily: getComputedStyle(input).fontFamily, fontLoaded: document.fonts.check('14px "Noto Sans SC"', title.textContent),
      inputSize: parseFloat(getComputedStyle(input).fontSize), titleSize: parseFloat(getComputedStyle(title).fontSize), metadataSize: parseFloat(getComputedStyle(metadata).fontSize),
      searchIconSize: rect(panel.querySelector(".conversation-search-modal__icon")).width,
      closeIconSize: rect(panel.querySelector(".conversation-search-modal__close svg")).width,
      rowIcons: panel.querySelectorAll(".conversation-search-modal__item svg").length,
      shortcuts: [...panel.querySelectorAll(".conversation-search-modal__footer kbd")].map(element => element.textContent),
      horizontalOverflow: document.documentElement.scrollWidth > innerWidth || panel.scrollWidth > panel.clientWidth,
    };
  });
  assert.ok(layout.footerVisible && layout.closeVisible, "The shortcut footer and close button must remain visible inside the viewport");
  assert.equal(layout.horizontalOverflow, false);
  assert.equal(layout.overflowY, "auto");
  assert.ok(!requireScroll || layout.bodyScrollable, "Long results must scroll inside their own body");
  assert.ok(layout.fontFamily.includes("Noto Sans SC") && layout.fontLoaded, "Bundled Noto Sans SC must render the Chinese results");
  const scale = condition.font / 13;
  for (const [actual, expected] of [[layout.inputSize, 16 * scale], [layout.titleSize, 14 * scale], [layout.metadataSize, 12 * scale]]) {
    assert.ok(Math.abs(actual - expected) < .1, "Input, result title and metadata must retain the confirmed typography scale");
  }
  assert.equal(layout.searchIconSize, 18);
  assert.equal(layout.closeIconSize, 16);
  assert.equal(layout.rowIcons, 0, "Search results use titles and workspaces without leading row icons");
  assert.deepEqual(layout.shortcuts, ["↑ ↓", "Enter", "Esc"]);
  if (layout.bodyScrollable) {
    const footer = page.locator(".conversation-search-modal__footer"), close = page.locator(".conversation-search-modal__close");
    const fixed = { footer: await footer.boundingBox(), close: await close.boundingBox() };
    const body = page.locator(".conversation-search-modal__body");
    await body.evaluate(element => { element.scrollTop = element.scrollHeight; });
    assert.ok(await body.evaluate(element => element.scrollTop > 0));
    assert.deepEqual({ footer: await footer.boundingBox(), close: await close.boundingBox() }, fixed, "Only the result body scrolls; the input and shortcut footer stay fixed");
    await body.evaluate(element => { element.scrollTop = 0; });
  }
  flows.push({ id: "PX13-layout", condition, layout });
}

async function verifySearchSelection(page, condition) {
  const rows = page.locator(".conversation-search-modal__item"), first = rows.first(), second = rows.nth(1);
  const paint = row => row.evaluate(element => {
    const probe = document.createElement("span");
    element.append(probe);
    probe.style.backgroundColor = "var(--echo-search-selected)";
    const selected = getComputedStyle(probe).backgroundColor;
    probe.style.backgroundColor = "var(--echo-search-hover)";
    const hover = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { background: getComputedStyle(element).backgroundColor, selected, hover };
  });
  await page.mouse.move(condition.width - 1, condition.height - 1);
  const initial = await paint(first);
  assert.equal(initial.background, initial.selected, "The first result starts with a neutral default highlight");
  const channels = initial.selected.match(/[\d.]+/g).slice(0, 3).map(Number);
  assert.ok(channels.every(channel => channel === channels[0]), "Result selection must use neutral gray");
  await second.hover();
  assert.equal((await paint(first)).background, "rgba(0, 0, 0, 0)", "Hovering another result must remove the default first-row highlight");
  assert.equal((await paint(second)).background, initial.hover);
  await page.mouse.move(condition.width - 1, condition.height - 1);
  const input = page.getByRole("textbox", { name: "搜索会话标题或内容" });
  await input.focus();
  await input.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  assert.ok(await second.evaluate(element => element === document.activeElement));
  assert.equal((await paint(first)).background, "rgba(0, 0, 0, 0)", "Keyboard focus on another result must remove the default highlight");
  assert.equal((await paint(second)).background, initial.selected);
  await input.focus();
  await page.locator(".conversation-search-modal__body").evaluate(element => { element.scrollTop = 0; });
  flows.push({ id: "PX13-selection", condition, initial, hoverAndKeyboardNeutral: true });
}
try {
  for (const [width,height,theme,font] of (layoutOnly ? [] : [[1280,800,"light",13],[1024,680,"light",13],[1024,680,"dark",18],[1280,800,"dark",13]])) {
    const condition = {width,height,theme,font};
    console.log(`Checking ${width}×${height}, ${theme}, font ${font}`);
    let creationTimer;
    const page = await Promise.race([
      browser.newPage({viewport:{width,height}}),
      new Promise((_,reject)=>{ creationTimer=setTimeout(()=>reject(new Error("Browser page creation exceeded 60s")),60000); }),
    ]).finally(()=>clearTimeout(creationTimer));
    page.setDefaultTimeout(30000);
    page.setDefaultNavigationTimeout(60000);
    page.on("pageerror",error=>errors.push(error.message));
    const goto = async extra => { await page.goto(`${base}?${new URLSearchParams({theme,font:String(font),...extra})}`, {waitUntil:"networkidle"}); };
    await goto({surface:"search"});
    const input = page.getByRole("textbox",{name:"搜索会话标题或内容"});
    await input.waitFor();
    if (!baseline) {
      await verifySearchLayout(page, condition, true);
      await verifySearchSelection(page, condition);
    }
    await inspect(page,"PX01-recent",condition);
    const first = await page.locator(".conversation-search-modal__item").first().innerText();
    if (!baseline) {
      const media = await page.context().newCDPSession(page);
      try { for (const transparency of ["no-preference", "reduce"]) {
        await media.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: transparency }] });
        const panelPaint = await input.evaluate(element => {
          const panel = element.closest(".conversation-search-modal");
          const overlay = panel.closest(".conversation-search-modal__overlay");
          const panelStyle = getComputedStyle(panel), overlayStyle = getComputedStyle(overlay);
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 1;
          const context = canvas.getContext("2d");
          context.fillStyle = panelStyle.backgroundColor;
          context.fillRect(0, 0, 1, 1);
          const alpha = context.getImageData(0, 0, 1, 1).data[3];
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = overlayStyle.backgroundColor;
          context.fillRect(0, 0, 1, 1);
          const overlayAlpha = context.getImageData(0, 0, 1, 1).data[3];
          const rect = overlay.getBoundingClientRect();
          return { alpha, overlayAlpha, panelOpacity: panelStyle.opacity, overlayOpacity: overlayStyle.opacity,
            backdropFilter: panelStyle.backdropFilter,
            reducedTransparency: matchMedia("(prefers-reduced-transparency: reduce)").matches,
            overlayCoversViewport: rect.left === 0 && rect.top === 0 && rect.right === innerWidth && rect.bottom === innerHeight,
            backdropReceivesPointer: overlay === document.elementFromPoint(1, innerHeight - 1),
            focusStyle: getComputedStyle(element).outlineStyle };
        });
        assert.equal(panelPaint.reducedTransparency, transparency === "reduce");
        assert.equal(panelPaint.alpha, 255, "Search panel must remain opaque over the client content");
        assert.equal(panelPaint.panelOpacity, "1");
        assert.equal(panelPaint.overlayOpacity, "1");
        assert.equal(panelPaint.backdropFilter, "none", "Opaque search panels do not need a glass blur");
        assert.ok(panelPaint.overlayAlpha >= 64 && panelPaint.overlayAlpha < 255, "The backdrop must clearly dim the client content");
        assert.ok(panelPaint.overlayCoversViewport && panelPaint.backdropReceivesPointer, "Search backdrop must cover the window and receive outside clicks");
        assert.equal(panelPaint.focusStyle, "none", "Search focus uses the header divider");
        flows.push({ id: "PX01-opacity", condition, transparency, panelPaint });
      } } finally {
        await media.send("Emulation.setEmulatedMedia", { features: [] });
        await media.detach();
      }
      assert(first.includes("历史任务 65"), "Recent sessions are not sorted by activity");
      await page.getByRole("button",{name:/显示更多本地会话/}).click();
      assert.equal(await page.locator(".conversation-search-modal__item").count(),60);
      await page.getByRole("button",{name:/显示更多本地会话/}).click();
      assert.equal(await page.locator(".conversation-search-modal__item").count(),65);
    } else assert.equal(await page.locator(".conversation-search-modal__item").count(),30);
    await input.fill("交付复盘");
    await page.getByText("搜索中…",{exact:true}).waitFor({state:"hidden"});
    await inspect(page,"PX02-duplicate-titles",condition);
    if (baseline) assert.equal(await page.locator(".conversation-search-modal__item-cwd").count(),0);
    if (!baseline) {
      assert.equal(await page.locator(".conversation-search-modal__item-cwd").count(),2);
      await input.press("ArrowDown");
      assert(await page.locator(".conversation-search-modal__item").first().evaluate(e=>e===document.activeElement));
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.getByRole("dialog").waitFor({state:"hidden"});
      assert.equal(await page.locator("output").innerText(),"review-0 | /review/客户甲/资料");
      await page.getByRole("button",{name:"打开搜索",exact:true}).click();
      await input.waitFor();
      await input.fill("正文");
      await page.getByText("正文命中：已确认交付范围与后续行动。").waitFor();
      assert.equal(await page.locator(".conversation-search-modal__item").count(),1);
      await inspect(page,"PX05-full-text",condition);
      await input.fill("失败");
      await page.getByRole("alert").waitFor();
      assert(await page.getByRole("button",{name:"重试搜索",exact:true}).isEnabled());
      await inspect(page,"PX07-search-error",condition,".conversation-search-modal__error-title");
      await input.fill("不存在的词");
      await page.getByText("没有匹配的会话",{exact:true}).waitFor();
      await inspect(page,"PX09-empty",condition,".conversation-search-modal__description");
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({state:"hidden"});
      await goto({surface:"search",failure:"load"});
      await page.locator(".conversation-search-modal__item").first().click();
      await page.getByRole("alert").filter({hasText:"会话加载失败"}).waitFor();
      assert(await page.getByRole("dialog").isVisible());
      await page.getByRole("button",{name:"重试打开",exact:true}).click();
      await page.getByRole("dialog").waitFor({state:"hidden"});
      const selected=await page.locator("output").innerText();
      assert.equal(selected,"review-64 | /review/客户甲/资料");
      flows.push({id:"PX06",condition,errorKeptSearchOpen:true,retryClosedSearch:true,selected});
      await goto({surface:"search",delayedMatch:"1"});
      await input.fill("交付复盘");
      await input.press("ArrowDown");
      assert(await page.locator(".conversation-search-modal__item").first().evaluate(e=>e===document.activeElement));
      await page.waitForFunction(()=>window.productReview.searchPending());
      await page.getByText("正在检索对话内容…",{exact:true}).waitFor();
      await inspect(page,"PX08-search-loading",condition);
      await page.evaluate(()=>window.productReview.finishSearch());
      await page.getByText("延迟返回的正文命中",{exact:true}).waitFor();
      assert(await page.locator(".conversation-search-modal__item--remote").evaluate(e=>e===document.activeElement),"Async FTS merge lost the selected task's keyboard focus");
      await page.keyboard.press("Enter");
      await page.getByRole("dialog").waitFor({state:"hidden"});
      const mergedSelection=await page.locator("output").innerText();
      assert.equal(mergedSelection,"review-1 | /review/客户乙/资料");
      flows.push({id:"PX08",condition,focusPreserved:true,selected:mergedSelection});
      await goto({surface:"search",failure:"load",delayedMatch:"1"});
      // Send change + Enter in one event-loop task so this deterministically
      // exercises opening before the 250ms debounce, even on a busy machine.
      await input.evaluate(element => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(element,"交付复盘");
        element.dispatchEvent(new Event("input",{bubbles:true}));
        element.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));
      });
      await page.getByRole("alert").filter({hasText:"会话加载失败"}).waitFor();
      await page.waitForFunction(()=>window.productReview.searchPending());
      await page.evaluate(()=>window.productReview.finishSearch());
      await page.getByText("延迟返回的正文命中",{exact:true}).waitFor();
      assert(await page.getByRole("button",{name:"重试打开",exact:true}).isEnabled(),"Debounced search erased the task-open retry");
      await inspect(page,"PX10-search-open-error",condition);
      await page.getByRole("button",{name:"重试打开",exact:true}).click();
      await page.getByRole("dialog").waitFor({state:"hidden"});
      assert.equal(await page.locator("output").innerText(),"review-1 | /review/客户乙/资料");
      flows.push({id:"PX10",condition,openRetrySurvivedDebounce:true,retryOpenedOriginalTask:true});
      await goto({surface:"search",failure:"load",longError:"1"});
      await page.locator(".conversation-search-modal__item").first().click();
      await page.getByRole("alert").filter({hasText:"会话加载失败"}).waitFor();
      await inspect(page,"PX10-search-long-error",condition);
      const longErrorRetry=page.getByRole("button",{name:"重试打开",exact:true});
      assert(await longErrorRetry.isVisible());
      assert(await longErrorRetry.isEnabled());
      assert(await longErrorRetry.evaluate(element=>{
        const r=element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      }),"Long error text covered the retry button");
      await longErrorRetry.click();
      await page.getByRole("dialog").waitFor({state:"hidden"});
      assert.equal(await page.locator("output").innerText(),"review-64 | /review/客户甲/资料");
    }
    await goto({surface:"knowledge",failure:"picker"});
    const add = page.getByRole("button",{name:/添加本地文件夹/});
    await add.click();
    if (!baseline) await page.getByRole("alert").waitFor();
    else await page.waitForTimeout(150);
    await inspect(page,"PX03-picker-error",condition);
    if (baseline) assert.equal(await page.getByRole("alert").count(),0);
    if (!baseline) {
      await page.getByRole("button",{name:"重试操作",exact:true}).click();
      await page.getByRole("button",{name:"选择文件夹中…",exact:true}).waitFor();
      assert(await page.getByRole("button",{name:"选择文件夹中…",exact:true}).isDisabled());
      assert(await page.getByRole("button",{name:/刷新索引/}).isDisabled());
      await page.evaluate(()=>window.productReview.finishPick(null));
      await add.waitFor();
      assert.equal(await page.getByRole("alert").count(),0);
      assert.equal(await page.evaluate(()=>window.productReview.calls.filter(c=>c.command==="filesystem_pick_directory").length),2);
      await goto({surface:"knowledge",failure:"remove"});
      await page.getByRole("button",{name:"移除知识源 产品资料",exact:true}).click();
      await page.getByRole("alert").waitFor();
      assert(await page.getByRole("button",{name:"移除知识源 产品资料",exact:true}).isVisible());
      await page.getByRole("button",{name:"重试操作",exact:true}).click();
      await page.getByRole("heading",{name:"还没有添加知识源",exact:true}).waitFor();
      await goto({surface:"knowledge",failure:"open"});
    }
    await page.getByRole("textbox",{name:"搜索知识库",exact:true}).fill("交付");
    const doc = page.getByRole("button",{name:"打开知识条目：交付说明",exact:true});
    await doc.waitFor();
    await inspect(page,"PX04-readable-source",condition);
    if (baseline) assert.equal(await page.locator(".kb-panel__row-source").innerText(),"review-source");
    if (!baseline) {
      assert.equal(await page.locator(".kb-panel__row-source").innerText(),"产品资料");
      await doc.click();
      await page.getByRole("alert").filter({hasText:"文件暂时不可读"}).waitFor();
      await page.getByRole("button",{name:"重试操作",exact:true}).click();
      assert.equal(await page.locator("output").innerText(),"/review/产品资料/交付.md");
      assert.equal(await page.getByRole("alert").count(),0);
      await goto({surface:"knowledge",delayedRebuild:"1"});
      await page.getByRole("textbox",{name:"搜索知识库",exact:true}).fill("交付");
      await doc.waitFor();
      await page.getByRole("button",{name:/刷新索引/}).click();
      await page.waitForFunction(()=>window.productReview.rebuildPending());
      assert(await page.getByRole("button",{name:"刷新中…",exact:true}).isDisabled());
      assert(await doc.isEnabled(),"Semantic rebuild blocked an existing document");
      await doc.click();
      assert.equal(await page.locator("output").innerText(),"/review/产品资料/交付.md");
      await inspect(page,"PX11-rebuild-reading",condition);
      await page.getByRole("button",{name:"移除知识源 产品资料",exact:true}).click();
      await page.getByRole("heading",{name:"还没有添加知识源",exact:true}).waitFor();
      assert(await page.evaluate(()=>window.productReview.calls.some(c=>c.command==="org_local_kb_sources_set" && c.args.sources.length===0)),"Source removal was not persisted while rebuilding");
      await page.evaluate(()=>window.productReview.finishRebuild());
      await page.getByText("正在刷新索引，可继续查看资料和管理知识源。",{exact:true}).waitFor({state:"hidden"});
      assert.equal(await page.getByRole("alert").count(),0);
      assert.equal(await page.getByText("已移除知识源，原文件仍保留在原目录",{exact:true}).count(),1);
      assert.equal(await page.getByText("知识库已更新，可以搜索最新内容",{exact:true}).count(),0);
      flows.push({id:"PX11",condition,readDuringRebuild:true,removalPersisted:true,staleCompletionIgnored:true});
      await goto({surface:"knowledge",delayedOpen:"1"});
      const kbInput=page.getByRole("textbox",{name:"搜索知识库",exact:true});
      await kbInput.fill("交付");
      await doc.click();
      await page.waitForFunction(()=>window.productReview.openPending());
      await kbInput.fill("后续");
      const nextDoc=page.getByRole("button",{name:"打开知识条目：后续资料",exact:true});
      await nextDoc.waitFor();
      await page.evaluate(()=>window.productReview.failOpen());
      await nextDoc.waitFor({state:"visible"});
      assert(await nextDoc.isEnabled());
      assert.equal(await page.getByRole("alert").count(),0,"Old document error returned under a new query");
      assert.equal(await page.getByRole("button",{name:"重试操作",exact:true}).count(),0);
      await nextDoc.click();
      assert.equal(await page.locator("output").innerText(),"/review/产品资料/后续.md");
      flows.push({id:"PX12",condition,staleOpenFailureIgnored:true,newDocumentOpened:true});
    }
    await page.close();
  }
  if (!baseline) for (const [width,height,theme,font] of [[1440,900,"light",13],[1280,800,"dark",13],[390,700,"light",13],[640,480,"dark",18]]) {
    const condition = { width, height, theme, font };
    console.log(`Checking confirmed search layout ${width}×${height}, ${theme}, font ${font}`);
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(30000);
    page.setDefaultNavigationTimeout(60000);
    page.on("pageerror", error => errors.push(error.message));
    const goto = async extra => {
      await page.goto(`${base}?${new URLSearchParams({ surface: "search", design: "1", theme, font: String(font), ...extra })}`, { waitUntil: "networkidle" });
    };
    try {
      await goto({});
      const input = page.getByRole("textbox", { name: "搜索会话标题或内容" });
      await input.waitFor();
      const rows = page.locator(".conversation-search-modal__item");
      assert.equal(await rows.count(), 5, "The design sample must contain three tasks and two groups without changing the 65-task regression fixture");
      assert.deepEqual(await page.locator(".conversation-search-modal__item-title").allTextContents(), [
        "产品需求评审与迭代规划", "梳理组织知识库建设方案", "准备下周项目讨论要点", "产品体验评审组", "研发效率工作组",
      ]);
      assert.deepEqual(await page.locator(".conversation-search-modal__item-cwd").allTextContents(), ["EchoPilot", "默认工作区", "产品协作", "产品协作", "EchoPilot"]);
      await verifySearchLayout(page, condition, height <= 480);
      await verifySearchSelection(page, condition);
      await inspect(page, "PX13-design-recent", condition);
      await rows.nth(3).focus();
      await page.keyboard.press("Enter");
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      assert.equal(await page.locator("output").innerText(), "group:design-group-0", "Group result rows must preserve their original navigation callback");
      await page.getByRole("button", { name: "打开搜索", exact: true }).click();
      await input.waitFor();
      await input.fill("不存在的词");
      await page.getByText("没有匹配的会话", { exact: true }).waitFor();
      await inspect(page, "PX14-design-empty", condition, ".conversation-search-modal__description");
      if (height <= 480) {
        await goto({ failure: "load", longError: "1" });
        await rows.first().click();
        const retry = page.getByRole("button", { name: "重试打开", exact: true });
        await retry.waitFor();
        const retryVisibility = await retry.evaluate(element => {
          const box = element.getBoundingClientRect();
          const body = element.closest(".conversation-search-modal__body").getBoundingClientRect();
          const inside = Math.min(4, box.height / 4);
          return { button: { top: box.top, bottom: box.bottom, left: box.left, right: box.right },
            body: { top: body.top, bottom: body.bottom, left: body.left, right: body.right },
            fullyVisible: box.top >= body.top && box.bottom <= body.bottom && box.left >= body.left && box.right <= body.right,
            hits: [box.top + inside, box.y + box.height / 2, box.bottom - inside]
              .map(y => element.contains(document.elementFromPoint(box.x + box.width / 2, y))),
          };
        });
        assert.ok(retryVisibility.fullyVisible && retryVisibility.hits.every(Boolean),
          `A short window must reveal the complete retry button, including its top and bottom hit areas: ${JSON.stringify(retryVisibility)}`);
        flows.push({ id: "PX15-retry-visibility", condition, retryVisibility });
        await inspect(page, "PX15-short-long-error", condition, ".conversation-search-modal__error-title");
        await retry.click();
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        assert.equal(await page.locator("output").innerText(), "design-task-0 | /EchoPilot");
      }
    } finally { await page.close(); }
  }
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({baseline,captures:evidence.length,errors,output}));
} finally {
  writeFileSync(join(output,"evidence.json"),JSON.stringify({baseline,baselineRevision:baseline ? baselineRevision : null,evidence,flows,errors},null,2));
  await browser.close(); await server.close();
}
