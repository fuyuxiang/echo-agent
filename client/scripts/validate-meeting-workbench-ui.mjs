import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output=reviewOutput(mkdtempSync(join(tmpdir(),"echo-meeting-workbench-")));
const server=await createUiReviewServer(0,{fixture:"/scripts/fixtures/meeting-workbench-review.tsx"});
const base=`http://127.0.0.1:${server.httpServer.address().port}/__ui-review`;
const browser=await(await reviewChromium()).launch({headless:true,executablePath:process.env.CHROME_BIN});
let layouts=0;
try {
  for (const { platform, scenario, userAgent } of [
    { platform: "macos", scenario: "empty", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
    { platform: "windows", scenario: "completed", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
  ]) {
    const viewport = { width: 1440, height: 900 };
    const page = await browser.newPage({ viewport, userAgent });
    await page.goto(`${base}?windowChrome=1&platform=${platform}&scenario=${scenario}`);
    const workbench = page.getByRole("region", { name: "会议纪要" });
    const library = workbench.getByRole("complementary", { name: "纪要列表" });
    const toggle = library.getByRole("button", { name: "收起纪要列表" });
    const detail = workbench.getByRole("region", { name: "会议详情" });
    const toolbar = workbench.locator(".management-toolbar");
    await toolbar.getByRole("heading", { name: "会议纪要", exact: true }).waitFor();
    const create = toolbar.getByRole("button", { name: "新建纪要", exact: true });
    await detail.getByRole("heading", { name: scenario === "empty" ? "新建纪要" : "产品评审周会", exact: true }).waitFor();
    const [toggleBox, createBox, libraryBox, detailBox, toolbarBox] = await Promise.all(
      [toggle, create, library, detail, toolbar].map(locator => locator.boundingBox()),
    );
    assert(toggleBox && createBox && libraryBox && detailBox && toolbarBox);
    assert.equal(toolbarBox.y, platform === "windows" ? 32 : 0, `${platform}: the page header follows window chrome`);
    assert.equal(libraryBox.y, toolbarBox.y + toolbarBox.height, `${platform}: recording list starts beneath the page header`);
    assert.equal(libraryBox.width, 232, "the expanded library uses the 232px desktop width");
    assert.deepEqual([toggleBox.width, toggleBox.height], [32, 32]);
    assert.equal(toggleBox.x - libraryBox.x, 12, "the list toggle belongs to the library header");
    assert.equal(detailBox.x, libraryBox.x + libraryBox.width);
    assert.equal(detailBox.y, libraryBox.y);
    assert.equal(toolbarBox.x + toolbarBox.width - createBox.x - createBox.width, 32,
      "New Recording stays at the right gutter of the shared header");
    assert.equal(await workbench.locator(".page-toolbar").count(), 1);
    assert.equal(await page.getByText("我的工作空间", { exact: true }).count(), 0);

    const windowActions = page.getByRole("group", { name: "侧边栏工具" });
    const brand = windowActions.getByText("EchoPilot", { exact: true });
    const sidebarToggle = windowActions.getByRole("button", { name: "收起侧边栏" });
    const [brandBox, sidebarToggleBox] = await Promise.all([brand.boundingBox(), sidebarToggle.boundingBox()]);
    assert(brandBox && sidebarToggleBox);
    assert.equal(await brand.evaluate(element => getComputedStyle(element).fontSize), "15px");
    assert.equal(sidebarToggleBox.x, 12);
    assert.equal(brandBox.x, sidebarToggleBox.x + sidebarToggleBox.width + 8);
    assert(Math.abs(brandBox.y + brandBox.height / 2 - sidebarToggleBox.y - sidebarToggleBox.height / 2) < 1,
      `${platform}: sidebar toggle and wordmark share a centerline`);

    await page.screenshot({ path: join(output, `platform-header-${platform}.png`) });
    const caption = page.locator(".titlebar");
    if (platform === "macos") {
      assert.equal(await caption.count(), 0, "macOS retains its native window controls");
      assert.equal(sidebarToggleBox.y, 50, "the brand row is below the native window controls");
    } else {
      assert.deepEqual(await caption.boundingBox(), { x: 0, y: 0, width: viewport.width, height: 32 });
      assert(sidebarToggleBox.y >= 32, "the Windows sidebar starts below the window bar");
      const features = caption.getByRole("button", { name: "功能", exact: true });
      assert((await features.boundingBox()).x <= 16, "the feature menu starts on the left of the window bar");
      const controls = ["最小化", "最大化", "关闭窗口"].map(name => caption.getByTitle(name, { exact: true }));
      const controlBoxes = await Promise.all(controls.map(control => control.boundingBox()));
      assert(controlBoxes.every(Boolean));
      assert.deepEqual(controlBoxes.map(box => box.x), [viewport.width - 138, viewport.width - 92, viewport.width - 46]);
      assert(controlBoxes.every(box => box.y === 0 && box.y + box.height <= 32));
      assert.equal(await caption.getByRole("button").count(), 4, "the window bar has one menu trigger and three window actions");
      await features.focus();
      await features.press("ArrowDown");
      const menu = caption.getByRole("menu");
      await menu.waitFor();
      assert(await menu.getByRole("menuitem").first().evaluate(element => element === document.activeElement));
      assert((await menu.boundingBox()).y >= 32, "the Windows feature menu opens beneath the window bar");
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
      assert(await features.evaluate(element => element === document.activeElement));
      await features.click();
      await menu.getByRole("menuitem", { name: "关于 EchoPilot" }).click();
      await page.locator(".meeting-review-feedback").filter({ hasText: "关于 EchoPilot" }).waitFor();
      for (const control of controls) await control.click();
      const windowCommands = await page.evaluate(() => window.__meetingWorkbench.calls
        .filter(call => ["plugin:window|minimize", "plugin:window|toggle_maximize", "plugin:window|close"].includes(call.command))
        .map(call => [call.command, call.args.label]));
      assert.deepEqual(windowCommands, [
        ["plugin:window|minimize", "main"], ["plugin:window|toggle_maximize", "main"], ["plugin:window|close", "main"],
      ]);
    }
    await sidebarToggle.click();
    await brand.waitFor({ state: "hidden" });
    const expandSidebar = windowActions.getByRole("button", { name: "展开侧边栏" });
    const collapsedGlobalSide = await page.locator(".sidebar").boundingBox();
    assert(collapsedGlobalSide && collapsedGlobalSide.width === (platform === "macos" ? 88 : 56),
      `${platform}: the global sidebar shrinks to its window rail`);
    assert.equal((await expandSidebar.boundingBox()).y, sidebarToggleBox.y, "the global sidebar toggle keeps its top position");
    assert.equal((await library.boundingBox()).x, collapsedGlobalSide.x + collapsedGlobalSide.width);
    assert.equal((await detail.boundingBox()).y, detailBox.y, "collapsing the global sidebar keeps the meeting content vertically pinned");
    await toggle.click();
    const expandLibrary = library.getByRole("button", { name: "展开纪要列表" });
    const [compactLibrary, expandBox, expandedDetail] = await Promise.all(
      [library, expandLibrary, detail].map(locator => locator.boundingBox()),
    );
    assert(compactLibrary && expandBox && expandedDetail);
    assert.equal(compactLibrary.width, 48, "the collapsed library retains only its 48px rail");
    assert.equal(expandBox.x - compactLibrary.x, 8);
    assert.equal(expandBox.y, toggleBox.y);
    assert.equal(expandedDetail.x, compactLibrary.x + compactLibrary.width);
    assert.equal(expandedDetail.x, platform === "macos" ? 136 : 104, "the detail sits directly after both collapsed rails");
    assert.equal(expandedDetail.y, detailBox.y);
    assert.equal(await library.getByRole("button").count(), 1, "the toggle is the only visible control in the collapsed library");
    assert.equal(await library.getByRole("textbox", { name: "搜索会议名称" }).count(), 0);
    await page.screenshot({ path: join(output, `platform-collapsed-${platform}.png`) });
    await expandLibrary.click();
    await library.getByRole("heading").waitFor();
    await expandSidebar.click();
    await brand.waitFor();
    await page.close();
  }

  for (const viewport of [{ width: 1440, height: 900 }, { width: 1024, height: 680 }]) {
    const page = await browser.newPage({ viewport });
    await page.goto(`${base}?scenario=empty`);
    // The fixture uses a smaller navigation than the default desktop sidebar.
    await page.addStyleTag({ content: ".meeting-review-sidebar { width: 248px; }" });
    const library = page.getByRole("complementary", { name: "纪要列表" });
    const form = page.getByRole("region", { name: "会议详情" });
    const start = form.getByRole("button", { name: "开始录音", exact: true });
    const create = page.getByRole("button", { name: "新建纪要", exact: true });
    await form.getByText("录音结束后自动生成会议纪要，并保留转写原文。", { exact: true }).waitFor();
    assert(await library.getByRole("heading").isVisible(), `the recording list must start open at ${viewport.width}px`);
    assert.equal(await library.getByText("纪要列表(0)", { exact: true }).count(), 1, "the list title must include its total");
    assert(await library.getByText("暂无会议纪要", { exact: true }).isVisible());
    assert(await library.getByText("新建纪要后，可在这里查看转写原文和纪要。", { exact: true }).isVisible());
    assert.equal(await form.getByRole("checkbox").count(), 0);
    assert.equal(await page.getByRole("button", { name: "导入音频", exact: true }).count(), 0);

    const libraryBox = await library.boundingBox();
    const detailBox = await form.boundingBox();
    assert(libraryBox && detailBox && libraryBox.x + libraryBox.width <= detailBox.x + 1,
      `the recording list must sit beside the form at ${viewport.width}px`);
    const sourceBoxes = await Promise.all([/麦克风/, /电脑声音/, /两者都录/].map(name =>
      form.getByRole("button", { name }).boundingBox(),
    ));
    assert(sourceBoxes.every(Boolean));
    if (viewport.width === 1440) {
      assert(sourceBoxes.every(box => box.y === sourceBoxes[0].y), "the desktop sources must share a row");
    } else {
      assert(sourceBoxes.every((box, index) => index === 0 || box.y > sourceBoxes[index - 1].y),
        "the sources must stack in the minimum desktop window");
    }
    const [startBox, createBox] = await Promise.all([start.boundingBox(), create.boundingBox()]);
    assert(startBox && createBox && startBox.height > createBox.height,
      "starting a recording remains the larger action on the setup form");
    await start.click({ trial: true });
    await page.screenshot({ path: join(output, `new-recording-${viewport.width}.png`) });

    await create.click();
    assert(await library.getByRole("heading").isVisible(), "opening the new recording form must keep an expanded list open");
    await library.getByRole("button", { name: "收起纪要列表" }).click();
    assert.equal(await library.getByRole("heading").count(), 0);
    await create.click();
    assert.equal(await library.getByRole("heading").count(), 0, "opening the form must respect a manually collapsed list");
    if (viewport.width === 1440) await page.screenshot({ path: join(output, "new-recording-collapsed.png") });
    await library.getByRole("button", { name: "展开纪要列表" }).click();
    await library.getByRole("heading").waitFor();
    if (viewport.width === 1440) {
      await page.setViewportSize({ width: 1024, height: 680 });
      await start.click({ trial: true });
      assert(await library.getByRole("heading").isVisible(), "resizing must respect an expanded recording list");
    }
    await page.close();
  }

  const scrollingPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await scrollingPage.goto(`${base}?scenario=library-scroll`);
  const scrollingLibrary = scrollingPage.getByRole("complementary", { name: "纪要列表" });
  const listItems = scrollingLibrary.locator(".meeting-library__items");
  const search = scrollingLibrary.getByRole("textbox", { name: "搜索会议名称" });
  const selectedTitle = scrollingPage.getByRole("heading", { name: "产品评审周会", exact: true });
  await selectedTitle.waitFor();
  await scrollingLibrary.getByRole("heading", { name: "纪要列表(40)" }).waitFor();
  await search.fill("产品评审");
  const scrollOffset = await listItems.evaluate(element => { element.scrollTop = 400; return element.scrollTop; });
  assert(scrollOffset > 0, "the fixture must have enough recordings to scroll");
  await scrollingLibrary.getByRole("button", { name: "收起纪要列表" }).click();
  assert(await selectedTitle.isVisible(), "collapsing the library keeps the selected recording open");
  await scrollingLibrary.getByRole("button", { name: "展开纪要列表" }).click();
  assert.equal(await search.inputValue(), "产品评审");
  assert.equal(await listItems.evaluate(element => element.scrollTop), scrollOffset);
  assert.equal(await scrollingLibrary.getByRole("button", { name: /产品评审周会/ }).getAttribute("aria-current"), "true");
  await scrollingPage.close();

  for(const width of [1440,1024,720,360]) for(const theme of ["light","dark"]) for(const font of [13,18]) {
    const page=await browser.newPage({viewport:{width,height:800}}), errors=[];
    page.on("pageerror",error=>errors.push(error.message));
    await page.goto(`${base}?theme=${theme}&font=${font}&platform=${theme==="dark"?"macos":"windows"}&collapsed=${width===1024?1:0}`);
    await page.getByRole("heading",{name:"产品评审周会",exact:true}).waitFor();
    await page.waitForFunction(()=>document.querySelector("audio")?.readyState>=1);
    assert.equal(await page.getByRole("combobox",{name:"本次处理模型"}).count(),0);
    assert.equal(await page.getByRole("button",{name:"导入音频",exact:true}).count(),0);
    assert.equal(await page.getByRole("button",{name:"系统播放器",exact:true}).count(),0);
    assert.equal(await page.getByRole("region",{name:"会议纪要",exact:true}).count(),1);
    assert.equal(await page.getByRole("button",{name:"更多录音操作",exact:true}).count(),0);
    assert(await page.getByRole("button",{name:"删除录音",exact:true}).isEnabled());
    assert(await page.getByRole("button",{name:"重新生成纪要",exact:true}).isEnabled());
    assert.equal(await page.getByRole("button",{name:"恢复上次纪要",exact:true}).count(),0);
    const appearance=await page.locator(".meeting-workbench").evaluate(element=>{
      const css=getComputedStyle(element), selected=element.querySelector(".meeting-library__item.is-selected");
      return {background:css.backgroundColor,surface:css.getPropertyValue("--echo-search-surface").trim(),selected:selected?getComputedStyle(selected).backgroundColor:null,selectedToken:css.getPropertyValue("--echo-search-selected").trim(),font:parseFloat(getComputedStyle(element.querySelector(".meeting-minutes .markdown-body")).fontSize)};
    });
    assert.equal(appearance.background,theme==="light"?"rgb(255, 255, 255)":"rgb(32, 32, 32)");
    if(appearance.selected) assert.equal(appearance.selected,theme==="light"?"rgb(232, 232, 232)":"rgb(48, 48, 48)");
    assert(Math.abs(appearance.font - 15 * font / 13) < .02, "minutes text uses the shared reading size and scales with the preference");
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    const playerBox=await page.locator(".meeting-player").boundingBox();assert(playerBox.y+playerBox.height<=801);
    if (width === 1440 && theme === "light" && font === 13) {
      await page.screenshot({ path: join(output, "workbench-initial.png") });
      const library = page.getByRole("complementary", { name: "纪要列表" });
      await library.getByText("纪要列表(1)", { exact: true }).waitFor();
      const search = library.getByRole("textbox", { name: "搜索会议名称" });
      await search.fill("没有这一条录音");
      assert(await library.getByText("没有找到匹配的会议", { exact: true }).isVisible());
      assert(await library.getByText("纪要列表(1)", { exact: true }).isVisible());
      await search.clear();
      await page.getByRole("button", { name: "新建纪要", exact: true }).click();
      await library.getByRole("button", { name: /产品评审周会/ }).click();
      await page.getByRole("heading", { name: "产品评审周会", exact: true }).waitFor();
      assert(await library.getByRole("heading").isVisible(), "opening a recording must keep the expanded list open");
    }
    await page.getByRole("link",{name:"00:00:08",exact:true}).click();
    assert.equal(await page.getByRole("tab",{name:"转写原文"}).getAttribute("aria-selected"),"true");
    assert.equal(await page.locator("audio").evaluate(audio=>audio.paused),true);
    await page.getByRole("button",{name:"播放 00:00:16 的原文",exact:true}).click();
    await page.getByRole("button",{name:"暂停播放",exact:true}).waitFor();
    assert(await page.locator("audio").evaluate(audio=>audio.currentTime>=16&&audio.currentTime<19));
    await page.getByRole("button",{name:"暂停播放",exact:true}).click();
    await page.getByRole("combobox",{name:"播放速度"}).selectOption("1.5");
    assert.equal(await page.getByText("暂时无法播放，请点击播放按钮重试",{exact:true}).count(),0);
    assert.equal(await page.locator("audio").evaluate(audio=>audio.playbackRate),1.5);
    await page.getByRole("textbox",{name:"查找原文"}).fill("第 3 段");
    assert.equal(await page.locator(".meeting-transcript__passage").count(),1);
    await page.screenshot({path:join(output,`original-${width}-${theme}-${font}.png`)});
    await page.getByRole("tab",{name:"会议纪要"}).click();
    await page.getByRole("button",{name:"编辑纪要",exact:true}).click();
    await page.getByRole("textbox",{name:"编辑会议纪要"}).fill("## 人工校对\n\n这条修改不能丢失。");
    await page.getByRole("button",{name:"返回阅读（保留草稿）",exact:true}).click();
    await page.getByRole("button",{name:"编辑纪要",exact:true}).click();
    assert((await page.getByRole("textbox",{name:"编辑会议纪要"}).inputValue()).includes("不能丢失"));
    await page.getByRole("button",{name:"保存纪要",exact:true}).click();
    await page.getByRole("heading",{name:"人工校对",exact:true}).waitFor();
    await page.screenshot({path:join(output,`minutes-${width}-${theme}-${font}.png`)});
    assert.deepEqual(errors,[]);layouts+=1;await page.close();
  }
  const title=await browser.newPage({viewport:{width:1440,height:900}});
  await title.goto(base);
  await title.getByRole("heading",{name:"产品评审周会",exact:true}).waitFor();
  const rename=title.getByRole("button",{name:"重命名录音",exact:true});
  await rename.hover();
  assert.equal(await rename.locator("svg").evaluate(element=>getComputedStyle(element).opacity),"1");
  await rename.click();
  const name=title.getByRole("textbox",{name:"录音名称",exact:true});
  await name.fill("   ");
  assert(await title.getByRole("button",{name:"保存录音名称",exact:true}).isDisabled());
  await name.press("Enter");
  await title.getByRole("alert").filter({hasText:"录音名称不能为空"}).waitFor();
  await name.press("Escape");
  assert.equal(await title.evaluate(()=>window.__meetingWorkbench.calls.filter(call=>call.command==="meeting_update").length),0);
  await rename.click();
  await name.fill("  交互验收会议  ");
  await name.press("Enter");
  await title.getByRole("heading",{name:"交互验收会议",exact:true}).waitFor();
  const titleCalls=await title.evaluate(()=>window.__meetingWorkbench.calls.filter(call=>call.command==="meeting_update"));
  assert.equal(titleCalls.length,1);assert.equal(titleCalls[0].args.title,"交互验收会议");
  title.once("dialog",dialog=>dialog.dismiss());
  await title.getByRole("button",{name:"删除录音",exact:true}).click();
  assert.equal(await title.evaluate(()=>window.__meetingWorkbench.calls.filter(call=>call.command==="meeting_delete").length),0);
  title.once("dialog",async dialog=>{assert.match(dialog.message(),/review\.example/);assert.match(dialog.message(),/恢复上次纪要/);await dialog.accept();});
  await title.getByRole("button",{name:"重新生成纪要",exact:true}).click();
  await title.getByRole("heading",{name:"更新后的纪要",exact:true}).waitFor();
  await title.getByRole("button",{name:"恢复上次纪要",exact:true}).click();
  await title.getByRole("heading",{name:"会议摘要",exact:true}).waitFor();
  assert.equal(await title.evaluate(()=>window.__meetingWorkbench.calls.filter(call=>call.command==="meeting_restore_minutes").length),1);
  await title.screenshot({path:join(output,"direct-title-and-minutes-actions.png")});
  await title.close();
  for(const theme of ["light","dark"]) {
    const failed=await browser.newPage({viewport:{width:640,height:480}});
    await failed.goto(`${base}?scenario=failed&theme=${theme}&font=18`);
    await failed.getByRole("button",{name:"重试生成纪要",exact:true}).waitFor();
    await failed.getByText("错误详情",{exact:true}).click();
    await failed.getByText("服务连接暂时中断",{exact:true}).waitFor();
    const player=await failed.locator(".meeting-player").boundingBox();
    assert(player&&player.y>=0&&player.y+player.height<=481,"player must remain inside a short window");
    assert.equal(await failed.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    await failed.screenshot({path:join(output,`failure-short-${theme}.png`)});
    failed.once("dialog",dialog=>dialog.accept());
    await failed.getByRole("button",{name:"重试生成纪要",exact:true}).click();
    await failed.getByRole("heading",{name:"更新后的纪要",exact:true}).waitFor();
    assert.equal(await failed.evaluate(()=>window.__meetingWorkbench.calls.filter(call=>call.command==="meeting_regenerate_minutes").length),1);
    await failed.close();
  }
  const repair=await browser.newPage({viewport:{width:720,height:800}});
  await repair.goto(`${base}?scenario=recording-retry`);
  await repair.getByText(/本地短句转写暂不可用/).waitFor();
  await repair.evaluate(() => window.__meetingWorkbench.repairSpeech());
  await repair.getByRole('button',{name:'重试转写',exact:true}).click();
  await repair.getByText(/增量转写 \d+/).first().waitFor();
  assert.equal(await repair.locator('.meeting-recording-controls').count(),1,'local retry must keep the active recording');
  assert.equal(await repair.evaluate(()=>window.__meetingWorkbench.calls.filter(call=>call.command==='meeting_capture_stop').length),0);
  assert.equal(await repair.evaluate(()=>window.__meetingWorkbench.calls.filter(call=>call.command==='meeting_set_transcription_connection').length),0);
  await repair.screenshot({path:join(output,'local-inference-retried.png')});
  await repair.getByRole('button',{name:'结束录音',exact:true}).click();
  await repair.getByRole('heading',{name:'会议摘要',exact:true}).waitFor();
  await repair.close();

  const live = await browser.newPage({ viewport: { width: 1024, height: 640 } });
  await live.goto(`${base}?scenario=recording&windowChrome=1&platform=macos`);
  const transcript = live.getByRole("log");
  const passages = transcript.locator(".meeting-transcript__passage");
  const jumpToLatest = live.getByRole("button", { name: "回到最新", exact: true });
  const waitForLatest = () => live.waitForFunction(() => {
    const viewport = document.querySelector(".meeting-tab-content[role=log]");
    if (!viewport) return false;
    const bottom = viewport.scrollHeight - viewport.clientHeight;
    return bottom > 0 && Math.abs(bottom - viewport.scrollTop) <= 2;
  });
  const waitForMorePassages = count => live.waitForFunction(previousCount =>
    document.querySelectorAll("[role=log] .meeting-transcript__passage").length > previousCount, count);

  await passages.first().waitFor();
  await waitForLatest();
  await transcript.hover();
  await live.mouse.wheel(0, -10000);
  await jumpToLatest.waitFor();
  await live.waitForFunction(() => document.querySelector(".meeting-tab-content[role=log]")?.scrollTop === 0);
  await waitForMorePassages(await passages.count());
  assert.equal(await transcript.evaluate(element => element.scrollTop), 0, "new passages preserve the reader's position");
  const [jumpBox, transcriptBox] = await Promise.all([jumpToLatest.boundingBox(), transcript.boundingBox()]);
  assert(jumpBox && transcriptBox);
  assert.deepEqual([jumpBox.width, jumpBox.height], [36, 36]);
  assert.equal(await jumpToLatest.evaluate(element => getComputedStyle(element).borderRadius), "50%");
  assert(Math.abs(jumpBox.x + jumpBox.width / 2 - (transcriptBox.x + transcriptBox.width / 2)) <= 1);
  assert(Math.abs(transcriptBox.y + transcriptBox.height - (jumpBox.y + jumpBox.height) - 14) <= 1);
  await jumpToLatest.click();
  await waitForLatest();
  await jumpToLatest.waitFor({ state: "hidden" });
  await waitForMorePassages(await passages.count());
  await waitForLatest();
  assert.equal(await jumpToLatest.count(), 0, "following stays enabled as new passages arrive");
  await live.close();

  for (const theme of ["light", "dark"]) {
    const quality = await browser.newPage({ viewport: { width: 360, height: 800 } });
    await quality.goto(`${base}?scenario=recording-quality&theme=${theme}&font=18`);
    await quality.getByRole("status").filter({ hasText: "系统声音曾多次出现采集异常" }).waitFor();
    assert(await quality.getByRole("button", { name: "暂停录音", exact: true }).isEnabled());
    await quality.screenshot({ path: join(output, `capture-quality-${theme}-live.png`) });
    await quality.getByRole("button", { name: "结束录音", exact: true }).click();
    await quality.getByText("可能缺少部分声音 · 查看片段").click();
    await quality.waitForFunction(() => document.querySelector("audio")?.readyState >= 1);
    await quality.getByRole("button", { name: /回听 系统声音/ }).click();
    await quality.getByRole("button", { name: "暂停播放", exact: true }).waitFor();
    assert(await quality.locator("audio").evaluate(audio => audio.currentTime >= 8 && audio.currentTime < 11));
    assert.equal(await quality.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await quality.screenshot({ path: join(output, `capture-quality-${theme}-saved.png`) });
    await quality.close();
  }
  for(const scenario of ["empty","recording-error","local-only"]) {
    const page=await browser.newPage({viewport:{width:1024,height:800}});
    await page.goto(`${base}?scenario=${scenario}`);
    if(scenario==="empty" || scenario==="local-only") {
      const both=page.getByRole("button",{name:/两者都录/});await both.waitFor();await both.click();
      if (scenario === "empty") {
        page.once("dialog", async dialog => {
          assert.match(dialog.message(), /review\/chat.*review\.example/);
          await dialog.accept();
        });
      } else {
        await page.getByText(/当前可录音并在本机转写/).waitFor();
      }
      await page.getByRole("button",{name:"开始录音",exact:true}).click();
    }
    if(scenario==="recording-error") {
      await page.getByText(/短句转写暂不可用/).waitFor();
      await page.getByRole("button", { name: "重试转写", exact: true }).click();
    }
    await page.getByText(/增量转写 \d+/).first().waitFor();
    if (scenario === "empty") {
      const creation = await page.evaluate(() => window.__meetingWorkbench.calls.find(call => call.command === "meeting_create"));
      assert.deepEqual(creation.args.autoMinutesTarget, { modelId: "review/chat", recipient: "https://review.example", revision: "fixture" });
      const library = page.getByRole("complementary", { name: "纪要列表" });
      assert(await library.isVisible(), "starting a recording must keep the expanded list open");
      await library.getByText("纪要列表(1)", { exact: true }).waitFor();
    }
    await page.getByRole("button",{name:"暂停录音",exact:true}).click();
    await page.getByRole("button",{name:"继续录音",exact:true}).click();
    await page.screenshot({path:join(output,`${scenario}-live.png`)});
    await page.getByRole("button",{name:"结束录音",exact:true}).click();
    if(scenario==="local-only") {
      await page.getByRole("region", { name: "会议详情" }).getByText("转写已完成", { exact: true }).waitFor();
      await page.getByRole("tab",{name:"会议纪要"}).click();
      const calls=await page.evaluate(()=>window.__meetingWorkbench.calls.filter(call=>call.command==="meeting_process"||call.command==="meeting_regenerate_minutes"));
      assert.deepEqual(calls.map(call=>[call.command,Boolean(call.args.autoMinutes)]),[["meeting_process",false]]);
      page.once("dialog",async dialog=>{assert.match(dialog.message(),/review\.example/);await dialog.accept();});
      await page.getByRole("button",{name:"生成会议纪要",exact:true}).click();
      await page.getByRole("heading",{name:"更新后的纪要",exact:true}).waitFor();
    } else {
      await page.getByRole("heading",{name:"会议摘要",exact:true}).waitFor();
      assert.equal(await page.getByRole("tab",{name:"会议纪要"}).getAttribute("aria-selected"),"true");
    }
    assert.equal(await page.locator(".meeting-recording-controls").count(),0);
    assert.equal(await page.evaluate(()=>window.__meetingWorkbench.calls.filter(call=>call.command==="meeting_process").length),1);
    await page.close();
  }
  const page=await browser.newPage({viewport:{width:720,height:680}});
  await page.goto(`${base}?scenario=audio-error`);
  await page.getByRole("button",{name:"系统播放器",exact:true}).click();
  assert.equal(await page.evaluate(()=>window.__meetingWorkbench.calls.filter(call=>call.command==="meeting_open_audio").length),1);
  await page.close();
  const imported = await browser.newPage({ viewport: { width: 360, height: 680 } });
  await imported.goto(`${base}?scenario=previously-imported&theme=dark`);
  await imported.getByRole("heading", { name: "客户访谈", exact: true }).waitFor();
  assert.equal(await imported.getByRole("button", { name: "导入音频", exact: true }).count(), 0);
  await imported.getByRole("button", { name: "开始本地转写" }).press("Enter");
  await imported.getByRole("region", { name: "会议详情" }).getByText("转写已完成", { exact: true }).waitFor();
  const importCalls = await imported.evaluate(() => window.__meetingWorkbench.calls.filter(call =>
    ["meeting_import_audio", "meeting_process", "meeting_regenerate_minutes"].includes(call.command)));
  assert.deepEqual(importCalls.map(({ command }) => command), ["meeting_process"]);
  assert.equal(Boolean(importCalls[0].args.autoMinutes), false);
  assert.equal(await imported.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await imported.screenshot({ path: join(output, "imported-audio-narrow.png") });
  await imported.close();
  const save=await browser.newPage({viewport:{width:1024,height:800}});
  await save.goto(`${base}?scenario=save-error`);
  await save.getByRole("button",{name:"新建纪要",exact:true}).click();
  await save.getByRole("button",{name:/两者都录/}).click();
  save.once("dialog", async dialog => {
    assert.match(dialog.message(), /review\.example/);
    await dialog.accept();
  });
  await save.getByRole("button",{name:"开始录音",exact:true}).click();
  await save.getByText(/增量转写 \d+/).first().waitFor();
  await save.getByRole("button",{name:"结束录音",exact:true}).click();
  await save.getByRole("button",{name:"重试保存",exact:true}).click();
  await save.getByRole("heading",{name:"会议摘要",exact:true}).waitFor();
  assert.equal(await save.evaluate(()=>window.__meetingWorkbench.calls.filter(call=>call.command==="meeting_capture_stop").length),2);
  await save.close();
  const conflict=await browser.newPage({viewport:{width:1024,height:800}});
  await conflict.goto(base);await conflict.getByRole("tab",{name:"转写原文"}).click();
  await conflict.getByRole("button",{name:"校对原文",exact:true}).click();
  await conflict.getByRole("textbox",{name:"第 1 段转写",exact:true}).fill("尚未保存的人工校对");
  await conflict.evaluate(()=>window.__meetingWorkbench.replaceTranscript());
  await conflict.getByRole("button",{name:"保存校对",exact:true}).click();
  await conflict.getByText(/最新转写与原校对草稿有冲突/).waitFor();
  assert.equal(await conflict.getByRole("textbox",{name:"第 1 段转写",exact:true}).inputValue(),"尚未保存的人工校对");
  await conflict.getByRole("button",{name:"舍弃校对，使用最新转写",exact:true}).click();
  assert.equal(await conflict.getByRole("textbox",{name:"第 1 段转写",exact:true}).inputValue(),"服务端更正后的原文");
  await conflict.close();
  const long=await browser.newPage({viewport:{width:1024,height:800}});
  await long.goto(`${base}?scenario=long`);await long.getByRole("tab",{name:"转写原文"}).click();
  assert.equal(await long.locator(".meeting-transcript__passage").count(),1800);
  await long.getByRole("textbox",{name:"查找原文"}).fill("第 1800 段");
  assert.equal(await long.locator(".meeting-transcript__passage").count(),1);
  await long.close();
  console.log(`Passed ${layouts} meeting layouts, macOS sidebar and Windows window bars, desktop and narrow recording setup, manual list visibility and totals, inline rename/cancel, direct delete confirmation, regenerate/restore, short-window failure recovery, actual WAV playback/seeking/speed, draft retention, incremental updates, local transcription retry, automatic minutes, 1800 passages and fallback. Evidence: ${output}`);
} finally {await browser.close();await server.close();}
