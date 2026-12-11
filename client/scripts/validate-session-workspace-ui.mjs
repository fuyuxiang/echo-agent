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
    const warning = page.locator(".toast").filter({ hasText: "此对话的工作目录可能已被重命名或删除" });
    await warning.waitFor();
    await warning.hover();
    if (width < 900) await page.getByRole("button", {name:"收起侧边栏",exact:true}).click();
    await warning.hover();
    assert.equal(await warning.locator(".toast__message").textContent(), "此对话的工作目录可能已被重命名或删除");
    assert.equal(await warning.locator("details,.toast__actions").count(), 0, "Missing directory feedback must stay one sentence");
    assert.equal(await page.locator(".session-workspace-warning").count(), 0, "The large inline warning must be removed");
    const toastBounds = await warning.boundingBox();
    assert.ok(toastBounds.x >= 0 && toastBounds.x + toastBounds.width <= width + 1 && toastBounds.y > 750,
      "The ordinary bottom toast must fit desktop and narrow windows");
    await page.screenshot({path:join(output, `missing-toast-${width}-${theme}.png`)});
    await warning.getByRole("button", { name: "关闭提示", exact: true }).click();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForFunction(() => window.workbenchCalls.filter(c => c.command === "agent_session_workspace_status").length >= 2);
    assert.equal(await page.evaluate(() => window.workbenchCalls.filter(c => c.command === "review_toast").length), 1,
      "A repeated workspace check must not resurface the dismissed warning");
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
    await directory.getByRole("button", { name: "恢复连接", exact: true }).click();
    assert.equal(await page.evaluate(() => window.workbenchCalls.filter(c => c.command === "review_toast").length), 1);
    await page.screenshot({path:join(output, `missing-${width}-${theme}.png`)});
    await page.evaluate(() => { window.workspaceReady = true; });
    await page.getByRole("button", {name:"恢复连接",exact:true}).click();
    await page.waitForFunction(() => window.workspaceReloaded);
    await directory.getByRole("button", { name: "恢复连接", exact: true }).waitFor({ state: "detached" });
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
  await page.setViewportSize({width:1280, height:900});
  await page.goto(`${base}?surface=home&automaticWorkspace=1`);
  const picker = page.getByRole("button", {name:/工作目录：默认任务目录/});
  await picker.click();
  await page.getByRole("menuitemradio", {name:/review\/Other/}).click();
  await page.getByRole("button", {name:/工作目录：\/review\/Other/}).click();
  await page.getByRole("menuitemradio", {name:"默认任务目录",exact:true}).click();
  await picker.waitFor();
  await page.screenshot({path:join(output, "new-task.png")});
  await page.goto(`${base}?surface=home&automaticWorkspace=1&state=loading`);
  assert.ok(await page.getByRole("button", {name:/工作目录：默认任务目录/}).isDisabled());
  assert.deepEqual(errors, []);
  console.log(`Session workspace UI passed: creation, fixed directory, recovery, long paths, desktop/mobile, light/dark. Evidence: ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
