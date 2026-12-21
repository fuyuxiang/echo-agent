import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";
import { openWorkspaceView } from "./session-review-navigation.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-session-workspace-")));
const server = await createUiReviewServer(0);
const base = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review`;
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true,
    executablePath: process.env.CHROME_BIN });
  const page = await browser.newPage();
  const composer = page.locator(".echo-composer");
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(60000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  for (const width of [1440, 1024, 390]) for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${base}?surface=workbench&theme=${theme}`);
    await page.locator(".session-header").waitFor();
    if (width < 900) await page.getByRole("button", {name:"收起侧边栏",exact:true}).click();
    assert.equal(await page.locator(".session-header").getByRole("button", {name:"打开工作目录"}).count(), 0);
    await composer.waitFor();
    assert.equal(await composer.getByRole("button", {name:/^打开工作目录/}).count(), 0);
    await openWorkspaceView(page, "文件");
    const directory = page.getByRole("region", {name:"本任务工作目录"});
    await directory.waitFor();
    await directory.getByRole("button", { name: "打开文件夹", exact: true }).click();
    await page.waitForFunction(() => window.workbenchCalls.some(c => c.command === "open_path" && c.args.path.includes("desktop-client")));
    const fits = await directory.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return rect.x >= 0 && rect.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1;
    });
    assert.ok(fits, `long directory path overflow at ${width}`);
    await page.screenshot({path:join(output, `files-${width}-${theme}.png`)});
    await page.getByRole("button", {name:"关闭面板",exact:true}).click();

    await page.goto(`${base}?surface=workbench&workspace=missing&theme=${theme}`);
    const workspaceNotice = page.getByRole("region", { name: "工作目录状态" });
    await workspaceNotice.waitFor();
    if (width < 900) await page.getByRole("button", {name:"收起侧边栏",exact:true}).click();
    assert.ok(await workspaceNotice.getByText("此对话的工作目录可能已被重命名或删除", { exact: true }).isVisible());
    assert.ok(await workspaceNotice.getByRole("button", { name: "在新目录继续", exact: true }).isVisible());
    assert.ok(await workspaceNotice.getByText("在新目录继续会创建新的接续对话，只保留对话记录，不会迁移原目录中的文件或成果。").isVisible());
    assert.equal(await page.locator(".toast").filter({ hasText: "此对话的工作目录可能已被重命名或删除" }).count(), 0,
      "Workspace state must stay beside the composer instead of timing out as a toast");
    assert.equal(await page.locator(".session-workspace-warning").count(), 0, "The large inline warning must be removed");
    const noticeBounds = await workspaceNotice.boundingBox();
    assert.ok(noticeBounds.x >= 0 && noticeBounds.x + noticeBounds.width <= width + 1,
      "The persistent workspace notice must fit desktop and narrow windows");
    await page.screenshot({path:join(output, `missing-notice-${width}-${theme}.png`)});
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForFunction(() => window.workbenchCalls.filter(c => c.command === "agent_session_workspace_status").length >= 2);
    assert.equal(await page.evaluate(() => window.workbenchCalls.filter(c => c.command === "review_toast").length), 0,
      "A repeated workspace check must not raise a toast");
    const input = page.getByRole("textbox").last();
    await input.fill("保留这条草稿");
    await input.press("Enter");
    assert.equal(await page.evaluate(() => window.workbenchCalls.filter(c => c.command === "review_send").length), 0);
    const retry = page.getByRole("button", {name:"重新生成",exact:true}).last();
    assert.ok(await retry.isDisabled(), "an unavailable directory must block reply replacement too");
    assert.equal(await page.evaluate(() => window.workbenchCalls.filter(c => c.command === "rewind_execute").length), 0);
    assert.equal(await input.inputValue(), "保留这条草稿");
    await openWorkspaceView(page, "文件");
    const openFolder = directory.getByRole("button", {name:"打开文件夹",exact:true});
    assert.ok(await openFolder.isDisabled());
    if (await workspaceNotice.isVisible()) {
      assert.equal(await directory.getByRole("button", { name: "恢复连接", exact: true }).count(), 0,
        "The directory panel must not duplicate the composer notice actions while both are visible");
    } else {
      await directory.getByRole("button", { name: "恢复连接", exact: true }).waitFor();
    }
    await page.getByRole("button", {name:"关闭面板",exact:true}).click();
    await workspaceNotice.getByRole("button", { name: "恢复连接", exact: true }).click();
    assert.equal(await page.evaluate(() => window.workbenchCalls.filter(c => c.command === "review_toast").length), 0);
    await page.screenshot({path:join(output, `missing-${width}-${theme}.png`)});
    await page.evaluate(() => { window.workspaceReady = true; });
    await workspaceNotice.getByRole("button", { name: "恢复连接", exact: true }).click();
    await page.waitForFunction(() => window.workspaceReloaded);
    await page.locator(".chatview__workspace-notice").waitFor({ state: "detached" });
    await openWorkspaceView(page, "文件");
    await openFolder.click();
    await page.waitForFunction(() => window.workbenchCalls.some(c => c.command === "open_path" && c.args.path.includes("desktop-client")));
    await page.getByRole("button", {name:"关闭面板",exact:true}).click();
    assert.equal(await input.inputValue(), "保留这条草稿");
    assert.ok(await retry.isEnabled(), "restoring the directory must restore reply actions");
  }
  await page.goto(`${base}?surface=workbench&workspace=automatic`);
  await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
  await composer.waitFor();
  assert.equal(await composer.getByText("任务文件夹", {exact:true}).count(), 0);
  await openWorkspaceView(page, "文件");
  const taskDirectory = page.getByRole("region", {name:"本任务工作目录"});
  await taskDirectory.getByText("任务文件夹", {exact:true}).waitFor();
  assert.match(await taskDirectory.locator(".session-workspace-directory__path").getAttribute("title"), /\/Tasks\/c2856c21-0e33-43a3-8541-bc06cebcdc89$/);
  await taskDirectory.getByRole("button", {name:"打开文件夹",exact:true}).click();
  await page.waitForFunction(() => window.workbenchCalls.some(call => call.command === "open_path" && call.args.path.endsWith("/Tasks/c2856c21-0e33-43a3-8541-bc06cebcdc89")));
  await page.screenshot({ path: join(output, "automatic-task-folder.png") });
  await page.setViewportSize({width:1280,height:900});
  await page.goto(`${base}?surface=workbench&state=files`);
  await openWorkspaceView(page, "成果");
  await page.getByRole("menuitem", {name:/^report\.md/}).click();
  await page.getByRole("button", { name: "更多文件操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "在文件夹中显示", exact: true }).click();
  await page.waitForFunction(() => window.workbenchCalls.some(c => c.command === "reveal_in_folder" && c.args.path.endsWith("report.md")));
  await page.getByRole("button", { name: "更多文件操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "用系统应用打开", exact: true }).click();
  await page.waitForFunction(() => window.workbenchCalls.some(c => c.command === "open_path" && c.args.path.endsWith("report.md")));
  const deliveredHtmlPath = "/Users/review/项目/EchoAgent/一个很长的任务工作目录/desktop-client/site/index.html";
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    await page.setViewportSize({width, height:900});
    await page.goto(`${base}?surface=workbench&state=artifact-links&theme=${theme}`);
    if (width < 900) await page.getByRole("button", {name:"收起侧边栏",exact:true}).click();
    const html = page.getByRole("link", {name:"site/index.html", exact:true});
    assert.equal(await html.getAttribute("title"), "在右侧预览");
    await html.press("Enter");
    const panel = page.getByRole("complementary", {name:"工作区面板"});
    const webPreview = panel.getByRole("region", {name:"网页", exact:true});
    await panel.getByRole("tab", {name:"交付网页", exact:true}).waitFor();
    const requestedPath = await page.evaluate(() => window.workbenchCalls.find(call => call.command === "browser_panel" && call.args.action.kind === "artifact")?.args.action.path);
    assert.equal(requestedPath, deliveredHtmlPath);
    assert.equal(await page.evaluate(() => window.workbenchCalls.filter(call => ["open_path", "reveal_in_folder"].includes(call.command)).length), 0);
    await webPreview.getByRole("button", {name:"在系统浏览器中打开"}).click();
    await page.waitForFunction(path => window.workbenchCalls.some(call => call.command === "open_path" && call.args.path === path), deliveredHtmlPath);
    await panel.getByRole("button", {name:"关闭面板", exact:true}).click();

    const report = page.getByRole("link", {name:"使用说明", exact:true});
    assert.equal(await report.getAttribute("title"), "在右侧预览");
    await report.click();
    await panel.getByText("使用 说明.md", {exact:true}).last().waitFor();
    await panel.getByRole("button", {name:"关闭面板", exact:true}).click();
    const reference = page.getByRole("link", {name:"notes.md", exact:true});
    await reference.click();
    await page.waitForFunction(() => window.workbenchCalls.some(call => call.command === "reveal_in_folder" && call.args.path === "notes.md"));
    assert.ok(await panel.isHidden());
  }
  for (const width of [1280, 1024, 390]) for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width, height: 900 });
    const chosenPath = "/review/" + "用于检查长文件夹名称的交付资料".repeat(3);
    await page.goto(`${base}?surface=home&automaticWorkspace=1&pickedFolder=${encodeURIComponent(chosenPath)}&theme=${theme}`);
    if (width < 900) await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
    const picker = page.getByRole("button", { name: "自动工作区：点击为本次任务选择固定目录", exact: true });
    const draft = page.getByRole("textbox", { name: "输入问题或任务", exact: true });
    await draft.fill("保留目录选择前的任务草稿");
    assert.equal(await picker.getAttribute("data-tip"), "每个任务自动分配独立文件夹；点击为本次任务选择固定目录");
    assert.equal(await page.locator(".workspace-picker__arrow,.workspace-picker__menu").count(), 0);
    assert.equal(await picker.getAttribute("aria-haspopup"), null);
    assert.equal(await page.getByRole("button", { name: "取消选择工作目录", exact: true }).count(), 0);
    await page.screenshot({ path: join(output, `workspace-default-${width}-${theme}.png`) });
    await picker.click();
    const chosen = page.locator(".workspace-picker__trigger");
    await page.waitForFunction(path => document.querySelector(".workspace-picker__trigger")?.getAttribute("data-tip") === `${path}（点击更换）`, chosenPath);
    assert.equal(await chosen.innerText(), chosenPath.split("/").at(-1));
    assert.equal(await page.locator(".workspace-picker--selected").count(), 1);
    assert.equal(await page.getByRole("menu", { name: "选择工作目录", exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => window.workspacePickerCalls.length), 1, "The native dialog opens in one click");
    assert.equal(await page.evaluate(() => window.workspacePickerCalls[0].suggestedPath), "/review/EchoAgent");
    const bounds = await chosen.boundingBox();
    assert.ok(bounds.width <= 180 && bounds.x >= 0 && bounds.x + bounds.width <= width + 1, "Long folder names must fit the composer");
    assert.equal(await draft.inputValue(), "保留目录选择前的任务草稿");
    await page.mouse.move(20, 20);
    await chosen.hover();
    await page.getByRole("tooltip").filter({ hasText: chosenPath }).waitFor();
    await page.screenshot({ path: join(output, `workspace-selected-${width}-${theme}.png`) });
    const clear = page.getByRole("button", { name: "取消选择工作目录", exact: true });
    await clear.click();
    await picker.waitFor();
    assert.ok(await picker.evaluate(element => element === document.activeElement), "Cancelling selection restores trigger focus");
    assert.equal(await page.evaluate(() => window.workspacePickerCalls.length), 1, "Clearing selection does not open or delete a folder");
    assert.equal(await draft.inputValue(), "保留目录选择前的任务草稿");
    await page.keyboard.press("Enter");
    await clear.waitFor();
    await chosen.focus(); await page.keyboard.press("Space");
    await page.waitForFunction(() => window.workspacePickerCalls.length === 3);
    assert.equal(await page.evaluate(() => window.workspacePickerCalls[2].suggestedPath), chosenPath);
    assert.equal(await draft.inputValue(), "保留目录选择前的任务草稿");
    // Only relative references require confirmation, including clearing a binding.
    await draft.fill("请检查 @src/index.ts");
    await clear.click();
    const confirmation = page.getByRole("dialog", { name: "更改草稿的工作目录？", exact: true });
    await confirmation.waitFor();
    await confirmation.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal(await chosen.getAttribute("data-tip"), `${chosenPath}（点击更换）`);
    await clear.click();
    await confirmation.getByRole("button", { name: "切换目录", exact: true }).click();
    await picker.waitFor();
    assert.equal(await draft.inputValue(), "请检查 @src/index.ts");
  }
  await page.goto(`${base}?surface=home&automaticWorkspace=1&state=loading`);
  assert.ok(await page.getByRole("button", {name:"自动工作区：点击为本次任务选择固定目录",exact:true}).isDisabled());

  // With a wide sidebar and large text, selecting an expert must leave the
  // folder and permission controls in their original footer positions.
  const tight = await browser.newPage({ viewport: { width: 1024, height: 680 } });
  await tight.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: `${navigator.userAgent} Macintosh` });
    localStorage.setItem("app-sidebar-width", "400");
    localStorage.setItem("app-sidebar-width-version", "2");
  });
  const tightErrors = [];
  tight.on("pageerror", error => tightErrors.push(error.message));
  const tightPath = "/review/" + "用于检查长文件夹名称的交付资料".repeat(3);
  await tight.goto(`${base}?surface=home&automaticWorkspace=1&pickedFolder=${encodeURIComponent(tightPath)}&theme=light`);
  await tight.evaluate(() => { document.documentElement.style.fontSize = `${(16 * 18) / 13}px`; });
  await tight.locator(".workspace-picker__trigger").click();
  await tight.waitForFunction(path => document.querySelector(".workspace-picker__trigger")?.getAttribute("data-tip") === `${path}（点击更换）`, tightPath);
  const footerLayout = () => tight.evaluate(() => {
    const footer = document.querySelector(".echo-composer__footer").getBoundingClientRect();
    return [".workspace-picker__trigger", ".permission-picker__trigger"].map(selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return [rect.left - footer.left, rect.top - footer.top];
    });
  });
  const footerBeforeExpert = await footerLayout();
  await tight.evaluate(async () => {
    const { usePendingExpertStore } = await import("/src/stores/pending-expert-store.ts");
    usePendingExpertStore.getState().set({
      expertId: "review",
      name: "需求评审与跨部门协同交付专家",
      prompt: "Review the task",
      description: "Review",
      source: "local",
    });
  });
  const removeExpert = tight.locator(".echo-composer__expert-badge__remove");
  await removeExpert.waitFor();
  assert.equal(await removeExpert.count(), 1);
  assert.deepEqual(await footerLayout(), footerBeforeExpert);
  const tightLayout = await tight.evaluate(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const trigger = box(".workspace-picker__trigger");
    const label = box(".workspace-picker__label");
    const expert = box(".echo-composer__expert-badge");
    const remove = box(".echo-composer__expert-badge__remove");
    const composer = document.querySelector(".echo-composer");
    return {
      expertAboveInput: expert.bottom <= box(".echo-composer__input").top,
      triggerWidth: trigger.width,
      labelVisible: label.width > 0 && label.left >= trigger.left && label.right <= trigger.right,
      expertRemoveVisible: remove.left >= expert.left && remove.right <= expert.right,
      overflow: document.documentElement.scrollWidth > innerWidth + 1 || composer.scrollWidth > composer.clientWidth + 1,
    };
  });
  assert.ok(tightLayout.expertAboveInput, "Expert badge must appear above the editor");
  assert.ok(tightLayout.triggerWidth <= 180, "Long folder label must still cap within 180px");
  assert.ok(tightLayout.labelVisible, `Folder label must stay visible: ${JSON.stringify(tightLayout)}`);
  assert.ok(tightLayout.expertRemoveVisible, `Expert remove control must stay visible: ${JSON.stringify(tightLayout)}`);
  assert.equal(tightLayout.overflow, false, "Tight home composer must not overflow");
  await removeExpert.click({ trial: true });
  await tight.locator(".workspace-picker__trigger").click({ trial: true });
  assert.deepEqual(tightErrors, []);
  await tight.screenshot({ path: join(output, "home-tight-1024-400-18.png") });
  await tight.close();

  assert.deepEqual(errors, []);
  console.log(`Session workspace UI passed: creation, fixed directory, recovery, long paths, desktop/mobile, light/dark. Evidence: ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
