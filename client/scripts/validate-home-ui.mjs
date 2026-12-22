import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-home-review-")));
const server = await createUiReviewServer(0);
const base = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review`;
const initialHint = "描述你的任务，/ 查找命令，@ 引用文件";
const workspaceLabel = "选择工作区";
const evidence = [];

async function verifyHomeMentions(page, input, width, theme) {
  // Recreate the recording: root files are selectable while nested paths
  // that sort ahead of them are still being scanned.
  const scan = await page.evaluateHandle(() => {
    const transport = window.__TAURI_INTERNALS__;
    const original = transport.invoke;
    const workspace = "/review/EchoAgent";
    const folder = "01-原始资料";
    const rootFiles = ["README.md", "已落地.docx", ...Array.from({ length: 10 }, (_, index) => `root-${index}.md`)];
    const nestedFiles = ["Report.md", ...Array.from({ length: 12 }, (_, index) => `原文-${index}.md`)];
    const entry = (parent, name, kind = "file") => ({
      name, kind, path: `${parent}/${name}`, size: 0, modifiedAt: 0, isLarge: false, isBinary: false,
    });
    const listing = (entries) => ({ entries, truncated: false, unreadable: false });
    let releaseRoot;
    let releaseNested;
    const rootReady = new Promise((resolve) => { releaseRoot = resolve; });
    const nestedReady = new Promise((resolve) => { releaseNested = resolve; });
    transport.invoke = async (command, args = {}) => {
      if (command !== "list_dir_for_index") return original(command, args);
      if (args.path === workspace) {
        await rootReady;
        return listing([entry(workspace, folder, "directory"), ...rootFiles.map((name) => entry(workspace, name))]);
      }
      if (args.path === `${workspace}/${folder}`) {
        await nestedReady;
        return listing(nestedFiles.map((name) => entry(args.path, name)));
      }
      return listing([]);
    };
    return { releaseRoot, releaseNested };
  });

  const menu = page.getByTestId("at-menu");
  const list = menu.getByRole("listbox", { name: "引用工作区文件" });
  const file = list.getByRole("option", { name: "已落地.docx", exact: true });
  const filenames = () => list.locator(".at-menu__label").allTextContents();
  const isUncovered = (locator) => locator.evaluate((element) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  });
  await input.fill("@");
  const loading = menu.getByRole("status").filter({ hasText: "正在扫描工作区文件" });
  await loading.waitFor();
  assert.ok(await isUncovered(loading), "Loading feedback must not be clipped by the workspace");
  await input.press("Enter");
  assert.equal(await input.inputValue(), "@", "Enter while loading must keep the draft");
  await scan.evaluate(({ releaseRoot }) => releaseRoot());
  await file.waitFor();
  const before = await filenames();
  assert.deepEqual(before.slice(0, 2), ["README.md", "已落地.docx"]);

  const box = await list.boundingBox();
  assert.ok(box && box.y >= 0 && box.x >= 0 && box.x + box.width <= width, "Mention results should fit the window");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 320);
  await page.waitForFunction(() => document.querySelector(".at-menu__list").scrollTop > 0);
  await page.mouse.wheel(0, -320);
  await page.waitForFunction(() => document.querySelector(".at-menu__list").scrollTop === 0);
  await file.hover();
  assert.equal(await file.getAttribute("aria-selected"), "true");
  await scan.evaluate(({ releaseNested }) => releaseNested());
  await menu.getByRole("status").waitFor({ state: "detached" });
  assert.deepEqual(await filenames(), before);
  assert.equal(await list.evaluate((element) => element.scrollTop), 0);
  assert.equal(await file.getAttribute("aria-selected"), "true");
  assert.ok(await isUncovered(menu.getByText("输入文件名或路径搜索")), "The search hint must stay visible in narrow windows");
  await menu.screenshot({ path: join(output, `home-${width}-${theme}-mentions.png`) });
  await input.press("Enter");
  assert.equal(await input.inputValue(), "@/review/EchoAgent/已落地.docx ");
  await menu.waitFor({ state: "detached" });

  await input.fill("@");
  await menu.getByRole("button", { name: "显示更多（17）" }).waitFor();
  await input.press("End");
  await input.press("ArrowDown");
  assert.equal(await list.getByRole("option").count(), 16);
  const selectionIsInView = await list.getByRole("option", { selected: true }).evaluate((option) => {
    const row = option.getBoundingClientRect();
    const bounds = option.closest('[role="listbox"]').getBoundingClientRect();
    return row.top >= bounds.top - 1 && row.bottom <= bounds.bottom + 1;
  });
  assert.ok(selectionIsInView, "Keyboard selection must scroll into the list's viewport");
  await menu.getByRole("button", { name: "显示更多（9）" }).click();
  assert.equal(await list.getByRole("option").count(), 24);

  await input.fill("@rpt");
  await list.getByRole("option", { name: "Report.md 01-原始资料", exact: true }).waitFor();
  await input.press("Escape");
  await menu.waitFor({ state: "detached" });
  assert.equal(await input.inputValue(), "@rpt");
  assert.ok(await input.evaluate((element) => element === document.activeElement));
  await input.fill("@zzzz");
  await menu.getByRole("status").filter({ hasText: "没有匹配的文件" }).waitFor();
  await scan.dispose();
}

let browser;
try {
  browser = await (await reviewChromium()).launch({
    headless: true,
    executablePath: process.env.CHROME_BIN,
  });
  for (const [width, height, theme, font] of [
    [1440, 900, "light", 13],
    [1280, 800, "dark", 13],
    [1024, 680, "light", 13],
    [1024, 680, "dark", 18],
    [768, 720, "light", 18],
    [360, 640, "dark", 13],
  ]) {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "userAgent", { value: `${navigator.userAgent} Macintosh` });
    });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultNavigationTimeout(60000);
    const url = `${base}?${new URLSearchParams({ surface: "home", platform: "mac", theme, font: String(font) })}`;
    await page.goto(url, { waitUntil: "networkidle" });
    const input = page.getByRole("textbox", { name: "输入问题或任务", exact: true });
    await input.waitFor();
    await page.waitForFunction(() => document.activeElement?.matches(".echo-composer__input"),
      null, { timeout: 5000 });
    assert.ok(await page.getByRole("button", { name: workspaceLabel, exact: true }).isVisible());
    assert.equal(await page.getByRole("button", { name: "取消选择工作目录", exact: true }).count(), 0);
    const applyFont = () => page.evaluate(font => {
      document.documentElement.style.fontSize = `${16 * font / 13}px`;
    }, font);
    await applyFont();
    if (width < 1024) await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();

    const inspect = async state => {
      const geometry = await page.evaluate(() => {
        const title = document.querySelector(".home__title");
        const composer = document.querySelector(".home .echo-composer");
        const workspaceHeader = document.querySelector(".echo-composer__workspace-header");
        const workspace = document.querySelector(".workspace-picker__trigger");
        const home = document.querySelector(".home");
        const rect = element => {
          const { x, y, width, height, bottom, right } = element.getBoundingClientRect();
          return { x, y, width, height, bottom, right };
        };
        return {
          title: rect(title), composer: rect(composer), home: rect(home),
          workspace: rect(workspace), workspaceHeader: rect(workspaceHeader),
          titleAlign: getComputedStyle(title).textAlign,
          titleFamily: getComputedStyle(title).fontFamily,
          inputAlign: getComputedStyle(composer.querySelector("textarea")).textAlign,
          inputFamily: getComputedStyle(composer.querySelector("textarea")).fontFamily,
          descriptionCount: document.querySelectorAll(".home__description").length,
          rootFontSize: parseFloat(getComputedStyle(document.documentElement).fontSize),
          overflow: document.documentElement.scrollWidth > innerWidth + 1 || home.scrollWidth > home.clientWidth + 1,
        };
      });
      assert.equal(geometry.titleAlign, "center");
      assert.equal(geometry.titleFamily, geometry.inputFamily, `${width}/${theme}/${state}: title must share the UI font stack`);
      assert.ok(Math.abs(geometry.rootFontSize - 16 * font / 13) < 0.01, "Font preference must actually be applied");
      assert.equal(geometry.descriptionCount, 0);
      assert.equal(geometry.overflow, false, `${width}/${theme}/${state}: horizontal overflow`);
      assert.ok(["start", "left"].includes(geometry.inputAlign));
      assert.ok(Math.abs(geometry.title.x + geometry.title.width / 2 - geometry.composer.x - geometry.composer.width / 2) <= 1,
        `${width}/${theme}/${state}: title and composer must share a center line`);
      assert.ok(geometry.title.y >= geometry.home.y - 1, `${state}: title must remain reachable`);
      assert.ok(geometry.composer.x >= geometry.home.x && geometry.composer.right <= geometry.home.right + 1);
      const gap = geometry.workspaceHeader.y - geometry.title.bottom;
      assert.ok(gap >= 20 && gap <= 40, `${state}: unexpected title spacing ${gap}`);
      assert.ok(geometry.workspace.bottom <= geometry.composer.y, `${state}: workspace must sit above the composer`);
      assert.ok(await page.locator(".echo-composer__footer").getByRole("button", { name: /^请求批准/ }).isVisible());
      await page.screenshot({ path: join(output, `home-${width}-${theme}-${font}-${state}.png`) });
      evidence.push({ width, height, theme, font, state, geometry });
    };

    assert.equal(await input.getAttribute("placeholder"), initialHint);
    assert.equal(await input.inputValue(), "");
    assert.equal(await page.getByRole("button", { name: "发送", exact: true }).isEnabled(), false);
    await inspect("empty");

    await page.evaluate(async () => {
      const { installDesktopContextMenu } = await import("/src/lib/desktop-context-menu.ts");
      installDesktopContextMenu();
    });
    await input.click({ button: "right", position: { x: 40, y: 24 } });
    const editMenu = page.getByRole("menu", { name: "编辑文本" });
    const paste = editMenu.getByRole("menuitem", { name: "粘贴", exact: true });
    await paste.waitFor();
    assert.equal(await editMenu.getByRole("menuitem", { name: "复制", exact: true }).isEnabled(), false);
    const menuGeometry = await paste.evaluate(item => {
      const rect = item.closest('[role="menu"]').getBoundingClientRect();
      const label = document.createRange();
      label.selectNodeContents(item);
      return { width: rect.width, right: rect.right, bottom: rect.bottom, labelWidth: label.getBoundingClientRect().width };
    });
    assert.ok(menuGeometry.width - menuGeometry.labelWidth <= 36, "the four short edit labels should not leave an empty column");
    assert.ok(menuGeometry.right <= width - 8 && menuGeometry.bottom <= height - 8, "the menu should fit inside the viewport");
    await editMenu.screenshot({ path: join(output, `text-menu-${width}-${theme}-${font}.png`) });
    await page.keyboard.press("ArrowDown");
    assert.ok(await paste.evaluate(item => item === document.activeElement));
    await page.keyboard.press("Escape");
    await editMenu.waitFor({ state: "detached" });
    assert.ok(await input.evaluate(item => item === document.activeElement));

    if (width === 360) {
      await input.fill("展开编辑草稿\n".repeat(10));
      await page.getByRole("button", { name: "展开编辑", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "编辑完整输入内容" });
      const expanded = dialog.getByRole("textbox", { name: "完整输入内容" });
      await expanded.press("Shift+F10");
      await dialog.getByRole("menu", { name: "编辑文本" }).waitFor();
      await page.keyboard.press("Escape");
      await editMenu.waitFor({ state: "detached" });
      assert.ok(await expanded.evaluate(item => item === document.activeElement));
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      await input.fill("");
    }

    // Replace only file-selection IPC; the actual HomePage, admission logic,
    // attachment chips, draft storage and Composer all remain in use.
    const mockAttachmentPicker = () => page.evaluate(() => {
      const original = window.__TAURI_INTERNALS__.invoke;
      let selection = 0;
      window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
        if (command === "filesystem_pick_files") return selection++ === 0
          ? ["/review/项目资料.txt"]
          : ["/review/项目资料.txt", "/review/会议纪要.md"];
        if (command === "filesystem_attachment_stats") return {
          files: args.paths.map(path => ({ inputPath: path, path, sizeBytes: 32 })), rejected: [],
        };
        return original(command, args);
      };
    });
    const addFile = async hint => {
      await page.getByRole("button", { name: "添加", exact: true }).click();
      await page.getByRole("menuitem", { name: "添加文件", exact: true }).click();
      await page.waitForFunction(hint => document.querySelector(".echo-composer__input").placeholder === hint, hint);
    };
    await mockAttachmentPicker();
    await addFile("如何处理此文件？");
    await inspect("one-file");
    await input.fill("整理成项目要点，保留我的原始要求。");
    await addFile("这些文件用来做什么？");
    assert.equal(await page.getByRole("button", { name: "移除附件", exact: true }).count(), 2);
    assert.equal(await input.inputValue(), "整理成项目要点，保留我的原始要求。");
    await inspect("multiple-files");

    // Reloading restores both text and admitted files, without writing hint
    // text into the draft. Removal reverses the hint and returns input focus.
    await page.reload({ waitUntil: "networkidle" });
    await applyFont();
    assert.equal(await input.inputValue(), "整理成项目要点，保留我的原始要求。");
    assert.equal(await input.getAttribute("placeholder"), "这些文件用来做什么？");
    await page.getByRole("button", { name: "移除附件", exact: true }).last().click();
    assert.equal(await input.getAttribute("placeholder"), "如何处理此文件？");
    await page.getByRole("button", { name: "移除附件", exact: true }).click();
    assert.equal(await input.getAttribute("placeholder"), initialHint);
    assert.ok(await input.evaluate(element => element === document.activeElement));
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".echo-composer__input").value === "");
    assert.equal(await input.getAttribute("placeholder"), initialHint);
    assert.equal(await page.getByRole("button", { name: "发送", exact: true }).isEnabled(), false);

    if (width === 1440 || width === 360) {
      await page.goto(`${url}&state=deferred-send`, { waitUntil: "networkidle" });
      if (width === 360) await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
      if (width === 1440) {
        await mockAttachmentPicker();
        await addFile("如何处理此文件？");
      }
      const prompt = "整理项目资料并提取下一步";
      await input.fill(prompt);
      await input.press("Enter");
      const preview = page.locator(".chatview .msg__bubble");
      await preview.waitFor({ state: "visible" });
      assert.ok((await preview.innerText()).includes(prompt));
      if (width === 1440) assert.ok(await preview.getByRole("button", { name: "打开附件 项目资料.txt" }).isVisible());
      assert.equal(await page.getByRole("heading", { name: "今天想完成什么？" }).count(), 0);
      assert.equal(await page.getByText("正在创建任务…", { exact: true }).count(), 0);
      assert.ok(await page.getByRole("status").filter({ hasText: "正在准备对话" }).isVisible());
      assert.equal(await page.getByRole("button", { name: "取消创建", exact: true }).count(), 0);
      const bounds = await preview.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
      await page.screenshot({ path: join(output, `home-${width}-${theme}-pending-conversation.png`) });

      await page.evaluate(() => window.failHomeReviewSend());
      await input.waitFor({ state: "visible" });
      assert.equal(await input.inputValue(), prompt);
      if (width === 1440) assert.ok(await page.getByRole("button", { name: "预览附件 项目资料.txt" }).isVisible());
      await page.waitForFunction(() => document.activeElement?.matches(".echo-composer__input"));
      assert.ok(await page.getByRole("alert").filter({ hasText: "创建任务失败" }).isVisible());
      assert.ok(await page.getByRole("button", { name: "发送", exact: true }).isEnabled());

      // A timed-out retry also returns to the editor with the original draft.
      await input.press("Enter");
      await preview.waitFor({ state: "visible" });
      assert.ok((await preview.innerText()).includes(prompt));
      if (width === 1440) assert.ok(await preview.getByRole("button", { name: "打开附件 项目资料.txt" }).isVisible());
      const timeout = "创建 Agent 会话超时（45 秒），请重试";
      await page.evaluate(error => window.failHomeReviewSend(error), timeout);
      await input.waitFor({ state: "visible" });
      assert.equal(await input.inputValue(), prompt);
      if (width === 1440) assert.ok(await page.getByRole("button", { name: "预览附件 项目资料.txt" }).isVisible());
      await page.waitForFunction(() => document.activeElement?.matches(".echo-composer__input"));
      const timeoutAlert = page.getByRole("alert").filter({ hasText: "创建任务失败" });
      await timeoutAlert.locator("summary").click();
      assert.ok(await timeoutAlert.getByText(timeout, { exact: true }).isVisible());
      assert.ok(await page.getByRole("button", { name: "发送", exact: true }).isEnabled());
    }

    if (width === 1024 && font === 18) {
      await page.goto(`${url}&state=no-model`, { waitUntil: "networkidle" });
      await applyFont();
      await page.getByRole("button", { name: "打开模型设置", exact: true }).waitFor();
      assert.equal(await page.locator(".echo-composer__input").isVisible(), false);
      assert.equal(await page.locator(".model-selector__trigger").count(), 0);
      assert.ok(await page.getByRole("button", { name: workspaceLabel, exact: true }).isDisabled());
      assert.ok(await page.getByRole("button", { name: "请求批准", exact: true }).isDisabled());
      await inspect("no-model");

      await page.goto(url, { waitUntil: "networkidle" });
      await applyFont();
      await input.fill("会话创建失败后保留的任务草稿");
      await page.goto(`${url}&state=error`, { waitUntil: "networkidle" });
      await applyFont();
      assert.equal(await input.inputValue(), "会话创建失败后保留的任务草稿");
      const alert = page.getByRole("alert").filter({ hasText: "创建任务失败" });
      await alert.waitFor();
      const detail = alert.locator("summary");
      await detail.focus();
      await page.keyboard.press("Enter");
      assert(await alert.locator("details").evaluate(element => element.open));
      assert(await alert.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
      assert(await page.getByRole("button", { name: "发送", exact: true }).isEnabled());
      await inspect("long-error");

      await page.goto(`${url}&state=no-model`, { waitUntil: "networkidle" });
      assert.equal(await input.inputValue(), "会话创建失败后保留的任务草稿");
      assert(await input.isDisabled());
    }
    if ([1440, 1280, 360].includes(width)) {
      await page.goto(`${url}&automaticWorkspace`, { waitUntil: "networkidle" });
      await applyFont();
      const collapse = page.getByRole("button", { name: "收起侧边栏", exact: true });
      if (width === 360 && await collapse.isVisible()) await collapse.click();
      await verifyHomeMentions(page, input, width, theme);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  const windows = await browser.newPage({ viewport: { width: 1024, height: 680 } });
  const windowsErrors = [];
  windows.on("pageerror", error => windowsErrors.push(error.message));
  await windows.goto(`${base}?${new URLSearchParams({ surface: "home", platform: "other", windowChrome: "1", theme: "light" })}`, { waitUntil: "networkidle" });
  const windowsChrome = await windows.evaluate(() => {
    const box = selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, height: rect.height };
    };
    return { titlebar: box(".titlebar"), controls: box(".main-page-controls"), home: box(".home") };
  });
  assert.ok(windowsChrome.titlebar.height >= 31 && windowsChrome.titlebar.height <= 33, "Windows title bar stays 32px");
  assert.equal(windowsChrome.controls.height, 0, "Empty page controls row collapses under the Windows title bar");
  assert.ok(Math.abs(windowsChrome.home.top - windowsChrome.titlebar.bottom) <= 1, "Home content starts directly below the Windows title bar");
  assert.deepEqual(windowsErrors, []);
  await windows.screenshot({ path: join(output, "home-windows-1024.png") });
  await windows.close();
  writeFileSync(join(output, "review.json"), JSON.stringify(evidence, null, 2));
  console.log(`Passed ${evidence.length} home layouts, attachment and draft interactions, pending submission recovery and @ mention interactions in 3 layouts. Evidence: ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
