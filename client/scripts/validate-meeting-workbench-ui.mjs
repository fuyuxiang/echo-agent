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

const history = page => page.getByRole("region", { name: "会议记录" });

async function openMeeting(page, title = "产品评审周会") {
  await history(page).getByText(title, { exact: true }).click();
  await page.getByRole("region", { name: "会议详情" }).getByRole("heading", { name: title, exact: true }).waitFor();
}

async function selectMixedAudio(page) {
  await page.getByRole("button", { name: /^录音来源/ }).click();
  await page.getByRole("menuitemradio", { name: /麦克风和电脑声音/ }).click();
  await page.getByRole("button", { name: "录音来源：麦克风和电脑声音" }).waitFor();
}
try {
  for (const { platform, scenario, userAgent } of [
    { platform: "macos", scenario: "empty", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
    { platform: "windows", scenario: "completed", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
  ]) {
    const viewport = { width: 1440, height: 900 };
    const page = await browser.newPage({ viewport, userAgent });
    await page.goto(`${base}?windowChrome=1&platform=${platform}&scenario=${scenario}`);
    const workbench = page.getByRole("region", { name: "会议纪要" });
    const library = history(page);
    const toolbar = workbench.locator(".management-toolbar");
    await toolbar.getByRole("heading", { name: "会议纪要", exact: true }).waitFor();
    if (scenario === "empty") await library.getByRole("heading", { name: "暂无会议纪要" }).waitFor();
    else await library.getByText("产品评审周会", { exact: true }).waitFor();
    const [libraryBox, toolbarBox, titleBox, startBox, headingBox] = await Promise.all(
      [library, toolbar, toolbar.getByRole("heading"), toolbar.getByRole("button", { name: "开始录音" }),
        library.getByRole("heading", { level: 2 })].map(locator => locator.boundingBox()),
    );
    assert(libraryBox && toolbarBox && titleBox && startBox && headingBox);
    const { gutter, height, divider } = await toolbar.evaluate(element => {
      const style = getComputedStyle(element);
      return { gutter: parseFloat(style.getPropertyValue("--echo-page-gutter")), height: parseFloat(style.minHeight), divider: style.borderBottomWidth };
    });
    assert.equal(toolbarBox.y, platform === "windows" ? 32 : 0, `${platform}: the page header follows window chrome`);
    assert.equal(toolbarBox.height, height, "the desktop toolbar uses the shared row height");
    assert.equal(divider, "1px", "the divider belongs to the full-width toolbar");
    assert.equal(titleBox.x - toolbarBox.x, gutter, "the title uses the shared left gutter");
    assert.equal(toolbarBox.x + toolbarBox.width - startBox.x - startBox.width, gutter, "the recording action uses the shared right gutter");
    assert.equal(libraryBox.y, toolbarBox.y + toolbarBox.height);
    assert.equal(headingBox.x, titleBox.x, "the history and empty state align with the page title");
    assert.equal(await workbench.getByRole("region", { name: "会议详情" }).count(), 0);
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
    assert((await library.boundingBox()).x >= collapsedGlobalSide.x + collapsedGlobalSide.width);
    assert.equal((await library.boundingBox()).y, libraryBox.y, "collapsing the global sidebar keeps the meeting content vertically pinned");
    await page.screenshot({ path: join(output, `platform-collapsed-${platform}.png`) });
    await expandSidebar.click();
    await brand.waitFor();
    await page.close();
  }

  for (const viewport of [{ width: 1440, height: 900 }, { width: 1024, height: 680 }, { width: 360, height: 680 }]) {
    const page = await browser.newPage({ viewport });
    await page.goto(`${base}?scenario=empty`);
    await page.addStyleTag({ content: ".meeting-review-sidebar { width: 248px; }" });
    const library = history(page);
    await library.getByRole("heading", { name: "暂无会议纪要" }).waitFor();
    assert(await library.getByText("录音结束后，纪要和转写原文会出现在这里。", { exact: true }).isVisible());
    assert.equal(await library.getByRole("searchbox").count(), 0);
    assert.equal(await page.getByRole("button", { name: "导入音频", exact: true }).count(), 0);
    const toolbar = page.locator(".meeting-workbench__toolbar");
    const source = toolbar.getByRole("button", { name: "录音来源：麦克风" });
    const start = toolbar.getByRole("button", { name: "开始录音", exact: true });
    await start.click({ trial: true });
    await page.screenshot({ path: join(output, `meeting-empty-${viewport.width}.png`) });

    await source.press("Enter");
    const options = page.getByRole("menuitemradio");
    assert.equal(await options.count(), 3);
    assert.equal(await options.first().getAttribute("aria-checked"), "true");
    const popup = await page.getByRole("menu", { name: "录音来源" }).boundingBox();
    assert(popup && popup.x >= 0 && popup.x + popup.width <= viewport.width, "source menu fits the window");
    await page.getByRole("menuitemradio", { name: /麦克风和电脑声音/ }).click();
    assert(await toolbar.getByRole("button", { name: "录音来源：麦克风和电脑声音" }).isVisible());
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.close();
  }

  const scrollingPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await scrollingPage.goto(`${base}?scenario=library-scroll`);
  const scrollingLibrary = history(scrollingPage);
  const search = scrollingLibrary.getByRole("searchbox", { name: "搜索会议名称" });
  await search.fill("产品评审");
  assert.equal(await scrollingLibrary.getByRole("listitem").count(), 40);
  const row = scrollingLibrary.getByText("产品评审记录 20", { exact: true });
  await row.scrollIntoViewIfNeeded();
  const scrollOffset = await scrollingLibrary.evaluate(element => element.scrollTop);
  assert(scrollOffset > 0, "the fixture must have enough recordings to scroll");
  await openMeeting(scrollingPage, "产品评审记录 20");
  await scrollingPage.getByRole("button", { name: "返回会议列表" }).click();
  assert.equal(await search.inputValue(), "产品评审");
  assert.equal(await scrollingLibrary.evaluate(element => element.scrollTop), scrollOffset);
  await scrollingPage.close();

  for(const width of [1440,1024,720,360]) for(const theme of ["light","dark"]) for(const font of [13,18]) {
    const page=await browser.newPage({viewport:{width,height:800}}), errors=[];
    page.on("pageerror",error=>errors.push(error.message));
    await page.goto(`${base}?theme=${theme}&font=${font}&platform=${theme==="dark"?"macos":"windows"}&collapsed=${width===1024?1:0}`);
    const library = history(page);
    if (width === 1440 && theme === "light" && font === 13) {
      await library.getByRole("heading", { name: "最近会议" }).waitFor();
      await page.screenshot({ path: join(output, "workbench-initial.png") });
      const search = library.getByRole("searchbox", { name: "搜索会议名称" });
      await search.fill("没有这一条录音");
      assert(await library.getByText("没有找到匹配的会议", { exact: true }).isVisible());
      await search.clear();
    }
    await openMeeting(page);
    await page.waitForFunction(()=>document.querySelector("audio")?.readyState>=1);
    assert.equal(await page.getByRole("combobox",{name:"本次处理模型"}).count(),0);
    assert.equal(await page.getByRole("button",{name:"导入音频",exact:true}).count(),0);
    assert.equal(await page.getByRole("button",{name:"系统播放器",exact:true}).count(),0);
    assert.equal(await page.getByRole("region",{name:"会议纪要",exact:true}).count(),1);
    assert.equal(await page.getByRole("button",{name:"更多录音操作",exact:true}).count(),0);
    assert(await page.getByRole("button",{name:"删除录音",exact:true}).isEnabled());
    assert(await page.getByRole("button",{name:"重新生成纪要",exact:true}).isEnabled());
    assert.equal(await page.getByRole("button",{name:"恢复上次纪要",exact:true}).count(),0);
    const appearance = await page.locator(".meeting-workbench").evaluate(element => ({
      canvas: getComputedStyle(element).getPropertyValue("--echo-surface-canvas").trim(),
      background: getComputedStyle(element).backgroundColor,
      font: parseFloat(getComputedStyle(element.querySelector(".meeting-minutes .markdown-body")).fontSize),
    }));
    assert.equal(appearance.background, await page.evaluate(canvas => {
      const swatch = document.createElement("span");
      swatch.style.color = canvas;
      document.body.append(swatch);
      const color = getComputedStyle(swatch).color;
      swatch.remove();
      return color;
    }, appearance.canvas));
    assert(Math.abs(appearance.font - 15 * font / 13) < .02, "minutes text uses the shared reading size and scales with the preference");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    const playerBox = await page.locator(".meeting-player").boundingBox();
    assert(playerBox && playerBox.y + playerBox.height <= 801);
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
  await openMeeting(title);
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
    await openMeeting(failed);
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
      await selectMixedAudio(page);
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
      await page.getByRole("button", { name: "返回会议列表" }).click();
      await history(page).getByText("录音中", { exact: true }).waitFor();
      await page.getByRole("button", { name: "返回正在录音" }).click();
      assert(await page.getByRole("log", { name: "实时转写" }).isVisible());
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
  await openMeeting(page);
  await page.getByRole("button",{name:"系统播放器",exact:true}).click();
  assert.equal(await page.evaluate(()=>window.__meetingWorkbench.calls.filter(call=>call.command==="meeting_open_audio").length),1);
  await page.close();
  const imported = await browser.newPage({ viewport: { width: 360, height: 680 } });
  await imported.goto(`${base}?scenario=previously-imported&theme=dark`);
  await openMeeting(imported, "客户访谈");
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
  await selectMixedAudio(save);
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
  const conflict=await browser.newPage({viewport:{width:1024,height:800},permissions:["clipboard-read","clipboard-write"]});
  await conflict.goto(base);
  await openMeeting(conflict);
  await conflict.getByRole("tab",{name:"转写原文"}).click();
  const passage=conflict.locator(".meeting-transcript__passage p").first();
  await passage.waitFor();
  const passageStart=await passage.evaluate(node=>{
    const range=document.createRange();
    range.selectNodeContents(node);
    const first=range.getClientRects()[0];
    return {x:first.left+18,y:first.top+first.height/2};
  });
  await conflict.mouse.dblclick(passageStart.x,passageStart.y);
  const selectedPassage=await conflict.evaluate(()=>getSelection().toString());
  assert(selectedPassage.trim(),"transcript text must remain selectable");
  await conflict.keyboard.press("ControlOrMeta+c");
  assert.equal(await conflict.evaluate(()=>navigator.clipboard.readText()),selectedPassage);
  await conflict.getByRole("button",{name:"校对原文",exact:true}).click();
  const draft=conflict.getByRole("textbox",{name:"第 1 段转写",exact:true});
  await draft.fill("尚未保存的人工校对");
  await draft.press("ControlOrMeta+a");
  await draft.press("ControlOrMeta+c");
  assert.equal(await conflict.evaluate(()=>navigator.clipboard.readText()),"尚未保存的人工校对");
  await conflict.evaluate(()=>window.__meetingWorkbench.replaceTranscript());
  await conflict.getByRole("button",{name:"保存校对",exact:true}).click();
  await conflict.getByText(/最新转写与原校对草稿有冲突/).waitFor();
  assert.equal(await conflict.getByRole("textbox",{name:"第 1 段转写",exact:true}).inputValue(),"尚未保存的人工校对");
  await conflict.getByRole("button",{name:"舍弃校对，使用最新转写",exact:true}).click();
  assert.equal(await conflict.getByRole("textbox",{name:"第 1 段转写",exact:true}).inputValue(),"服务端更正后的原文");
  await conflict.close();
  const long=await browser.newPage({viewport:{width:1024,height:800}});
  await long.goto(`${base}?scenario=long`);
  await openMeeting(long);await long.getByRole("tab",{name:"转写原文"}).click();
  assert.equal(await long.locator(".meeting-transcript__passage").count(),1800);
  await long.getByRole("textbox",{name:"查找原文"}).fill("第 1800 段");
  assert.equal(await long.locator(".meeting-transcript__passage").count(),1);
  await long.close();
  console.log(`Passed ${layouts} meeting layouts, macOS sidebar and Windows window bars, desktop and narrow recording setup, grouped history, search and return navigation, inline rename/cancel, direct delete confirmation, regenerate/restore, short-window failure recovery, actual WAV playback/seeking/speed, draft retention, incremental updates, local transcription retry, automatic minutes, 1800 passages and fallback. Evidence: ${output}`);
} finally {await browser.close();await server.close();}
