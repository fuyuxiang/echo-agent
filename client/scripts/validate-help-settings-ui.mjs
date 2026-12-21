import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-help-settings-")));
const server = await createUiReviewServer(0);
const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
const layouts = [];
let browser;

async function showUpdate(page, state) {
  // Only the isolated UI fixture is running here; no native update is executed.
  await page.evaluate(async state => {
    const { useUpdateStore } = await import("/src/stores/update-store.ts");
    useUpdateStore.setState({ update: undefined, downloaded: 0, total: undefined,
      error: undefined, errorStage: undefined, ...state });
  }, state);
}

async function checkLayout(page, name) {
  for (const selector of [".settings-modal__panel", ".help-settings", ".update-dialog"]) {
    const panel = page.locator(selector);
    if (await panel.count()) {
      assert.equal(await panel.evaluate(element => element.scrollWidth > element.clientWidth + 1), false, `${name}: ${selector} overflow`);
    }
  }
  const actions = await page.locator(".help-settings button, .help-settings__website-link, .update-dialog button").evaluateAll(elements => elements.map(element => ({
    name: element.textContent.trim(), clipped: element.scrollWidth > element.clientWidth + 2,
  })));
  assert(actions.every(action => !action.clipped), `${name}: clipped action ${JSON.stringify(actions)}`);
  await page.screenshot({ path: join(output, `${name}.png`) });
  layouts.push(name);
}

try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  for (const [width, height, theme, font] of [[1440, 1000, "light", 13], [1024, 768, "dark", 13], [768, 900, "light", 18], [390, 844, "dark", 18]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(15000);
    page.setDefaultNavigationTimeout(60000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(font => {
      window.isTauri = true;
      localStorage.setItem("echoagent.fontSize", String(font));
      const observer = new MutationObserver(() => {
        if (document.documentElement) { document.documentElement.style.fontSize = `${16 * font / 13}px`; observer.disconnect(); }
      });
      observer.observe(document, { childList: true, subtree: true });
    }, font);
    await page.goto(`${origin}/__ui-review?surface=help&theme=${theme}`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "关于", level: 2, exact: true }).waitFor();
    assert.equal(await page.getByText("关于 EchoPilot", { exact: true }).count(), 1);
    assert.equal(await page.getByRole("link", { name: /前往官网/ }).getAttribute("href"), "https://www.ojlab.com/");
    const channels = page.getByRole("region", { name: "关注我们" });
    const codes = await channels.getByRole("img").evaluateAll(images => images.map(image => ({
      label: image.alt,
      loaded: image.complete && image.naturalWidth > 0,
    })));
    assert.deepEqual(codes, [
      { label: "微信公众号二维码", loaded: true },
      { label: "QQ 社群二维码", loaded: true },
      { label: "微信视频号二维码", loaded: true },
    ]);
    const updateButton = page.locator(".help-settings").getByRole("button", { name: "检查更新", exact: true });
    assert.equal(await page.locator(".help-settings").getByText(/上次检查|已是最新版本|www\.ojlab\.com|使用文档|问题排查/).count(), 0);
    assert.equal(await updateButton.getAttribute("aria-haspopup"), "dialog");
    assert(await page.locator(".help-settings").evaluate(element => element.getBoundingClientRect().width <= 841));
    await checkLayout(page, `overview-${width}-${theme}`);

    const search = page.getByRole("combobox", { name: "搜索设置" });
    await search.fill("官网");
    await search.press("Enter");
    await page.waitForFunction(() => document.activeElement?.matches('[data-setting-id="about-website"]'));
    await search.fill("视频号");
    await search.press("Enter");
    await page.waitForFunction(() => document.activeElement?.matches('[data-setting-id="about-social"] h3'));
    await search.fill("版本与更新");
    await search.press("Enter");
    await page.waitForFunction(() => document.activeElement?.matches('[data-setting-id="updates"] button'));

    const dialog = page.getByRole("dialog", { name: "软件更新" });
    const confirmation = dialog.getByRole("button", { name: "知道了" });
    await updateButton.press("Enter");
    await dialog.getByRole("heading", { name: /EchoPilot v.+ 已是最新版本/ }).waitFor();
    await checkLayout(page, `up-to-date-${width}-${theme}`);
    await confirmation.click();
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.matches('[data-setting-id="updates"] button'));
    await updateButton.click();
    await confirmation.waitFor();

    for (const state of [
      { status: "idle" },
      { status: "checking" },
      { status: "available", update: { version: "0.3.12", mandatory: false, notes: "改进任务处理与桌面体验。\n修复已知问题，提升使用稳定性。" } },
      { status: "downloading", update: { version: "0.3.12", mandatory: false }, downloaded: 45, total: 100 },
      { status: "ready", update: { version: "0.3.12", mandatory: false }, downloaded: 100, total: 100 },
      { status: "installing", downloaded: 100, total: 100 },
      { status: "error", errorStage: "check", error: "无法连接更新服务，请检查企业内网或 VPN 连接。" },
      { status: "error", errorStage: "download", error: "下载中断：https://example.invalid/" + "long-diagnostic-path/".repeat(12) },
      { status: "error", errorStage: "install", error: "无法写入应用目录，请确认当前用户有安装权限。" },
    ]) {
      await showUpdate(page, state);
      const text = state.status === "idle" ? "检查 EchoPilot 更新" : state.status === "checking" ? "正在检查更新" : state.status === "available" ? "发现 EchoPilot" : state.status === "downloading" ? "正在下载" : state.status === "ready" ? "已下载" : state.status === "installing" ? "正在安装" : state.errorStage === "check" ? "检查更新失败" : state.errorStage === "download" ? "下载更新失败" : "安装更新失败";
      await dialog.getByRole("heading").filter({ hasText: text }).waitFor();
      if (state.status === "installing") assert(await dialog.getByRole("button", { name: "关闭更新窗口" }).isDisabled());
      if (state.status === "downloading") assert.equal(await dialog.getByRole("progressbar", { name: "更新进度" }).getAttribute("aria-valuenow"), "45");
      if (state.status === "available") {
        await dialog.getByRole("button", { name: "在后台下载", exact: true }).waitFor();
        assert(await dialog.getByText(/改进任务处理与桌面体验/).isVisible());
      }
      if (state.status === "ready") {
        assert(await dialog.getByRole("button", { name: "安装并重启", exact: true }).isEnabled());
      }
      if (state.status === "error") {
        await dialog.getByRole("button", { name: "重新检查", exact: true }).waitFor();
        assert.equal(await dialog.getByRole("alert").textContent(), state.error);
      }
      await checkLayout(page, `${state.status}-${state.errorStage ?? "normal"}-${width}-${theme}`);
    }
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert(await updateButton.isVisible());
    assert.deepEqual(errors, []);
    console.log(`Help settings passed at ${width}×${height}, ${theme}, font ${font}`);
    await page.close();
  }
  writeFileSync(join(output, "evidence.json"), JSON.stringify({ layouts }, null, 2));
  console.log(JSON.stringify({ layouts: layouts.length, output }));
} finally { await browser?.close(); await server.close(); }
