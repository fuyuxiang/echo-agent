// Serve built assets only: a Vite dev server cannot reproduce chunk initialization failures.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { reviewChromium } from "./ui-review-runtime.mjs";

assert.ok(process.argv.length <= 3, "Usage: node scripts/validate-production-startup.mjs [dist-directory]");
const output = process.env.PRODUCTION_SMOKE_OUTPUT
  ? resolve(process.env.PRODUCTION_SMOKE_OUTPUT)
  : await mkdtemp(join(tmpdir(), "echo-production-startup-"));
await mkdir(output, { recursive: true });
const report = { passed: false, pageErrors: [], consoleErrors: [], expectedNativeIpcErrors: [], resourceErrors: [] };
// The static browser intentionally has no native host. Keep this allowlist narrow;
// renderer/module failures and every other console error must fail the check.
const missingNativeIpc = [
  /^\[EchoAgent\] Failed to hydrate projects: TypeError: Cannot read properties of undefined \(reading 'invoke'\)/,
  /^list pending folder trust requests failed TypeError: Cannot read properties of undefined \(reading 'invoke'\)/,
];
const contentTypes = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".ico": "image/x-icon", ".wasm": "application/wasm",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
};
let server, browser, page;
function assertNoErrors() {
  assert.equal(report.pageErrors.length + report.consoleErrors.length + report.resourceErrors.length, 0,
    `Production startup reported errors: ${JSON.stringify(report)}`);
}

function assertFontSize(actual, expected, label) {
  assert.ok(Math.abs(parseFloat(actual) - expected) < 0.02, `${label}: expected ${expected}px, got ${actual}`);
}

try {
  const root = await realpath(resolve(process.argv[2] || "dist"));
  report.dist = root;
  const html = await readFile(join(root, "index.html"), "utf8");
  assert.match(html, /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["'][^"']+\.js["']/,
    "Build the production assets with pnpm build before running this check");
  server = createServer(async (request, response) => {
    try {
      if (!["GET", "HEAD"].includes(request.method)) { response.writeHead(405).end(); return; }
      const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
      if (pathname === "/favicon.ico") { response.writeHead(204).end(); return; }
      const file = await realpath(resolve(root, "." + (pathname === "/" ? "/index.html" : pathname)));
      if (!file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
      const body = await readFile(file);
      response.writeHead(200, {
        "Content-Type": contentTypes[extname(file)] || "application/octet-stream",
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      }).end(request.method === "HEAD" ? undefined : body);
    } catch (error) {
      response.writeHead(error.code === "ENOENT" ? 404 : 500).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const chromium = await reviewChromium();
  const chrome = process.env.CHROME_BIN || (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : null);
  browser = await chromium.launch({ headless: true, ...(chrome && existsSync(chrome) ? { executablePath: chrome } : {}) });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on("pageerror", error => report.pageErrors.push({ message: error.message, stack: error.stack }));
  page.on("console", message => {
    if (message.type() !== "error") return;
    const text = message.text();
    (missingNativeIpc.some(pattern => pattern.test(text)) ? report.expectedNativeIpcErrors : report.consoleErrors).push(text);
  });
  page.on("requestfailed", request => report.resourceErrors.push({ url: request.url(), error: request.failure()?.errorText }));
  page.on("response", response => {
    if (response.status() >= 400) report.resourceErrors.push({ url: response.url(), status: response.status() });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load", timeout: 20000 });
  assertNoErrors();
  await page.waitForFunction(() => {
    const root = document.getElementById("root");
    const failure = [...(root?.querySelectorAll("h1") || [])]
      .find(heading => ["启动未完成", "界面启动失败"].includes(heading.textContent.trim()));
    if (failure) throw new Error(root.innerText);
    return !!root?.querySelector(".window-sidebar-brand") && !!root?.querySelector(".app__main");
  });
  await page.locator("#app-sidebar").waitFor({ state: "visible" });
  await page.locator(".app__main").waitFor({ state: "visible" });
  const brand = page.locator(".window-sidebar-brand");
  assert.equal(await brand.count(), 1, "Production shell must own exactly one window brand");
  assert.equal(await brand.innerText(), "EchoPilot");
  assert.equal(await page.title(), "EchoPilot");
  const toggle = page.locator(".window-sidebar-toggle");
  const anchor = await toggle.boundingBox();
  await toggle.click();
  const sidebar = page.locator("#app-sidebar");
  await sidebar.waitFor({ state: "visible" });
  await page.locator(".sidebar__content").waitFor({ state: "hidden" });
  const expectedRail = await page.locator(".app--macos").count() ? 88 : 56;
  const rail = await sidebar.boundingBox();
  assert.equal(rail.width, expectedRail, "Collapsed sidebar width");
  assert.equal((await page.locator(".app__main").boundingBox()).x, expectedRail, "Main pane sits against the compact rail");
  assert.equal(await brand.isVisible(), false, "Collapsing the sidebar hides the wordmark");
  const collapsed = await toggle.boundingBox();
  assert.deepEqual(collapsed, { ...anchor, x: rail.x + (rail.width - anchor.width) / 2 },
    "Collapsed navigation stays at the same height and centers on the rail");
  for (const name of ["搜索全部任务", "新建任务"]) {
    assert.ok(await sidebar.getByRole("button", { name, exact: true }).isVisible(), `Collapsed rail keeps ${name} available`);
  }
  assert(await toggle.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
  }), "Collapsed navigation must remain reachable");
  await toggle.click();
  await page.locator("#app-sidebar").waitFor({ state: "visible" });
  assert.ok(await brand.isVisible(), "Expanding restores the wordmark");
  assert.deepEqual(await toggle.boundingBox(), anchor, "Expanding restores the original toolbar position");
  await page.waitForLoadState("networkidle", { timeout: 10000 });
  assertNoErrors();
  // Hold the real built JavaScript while the actual HTML/CSS paints. This
  // Checks the saved appearance before the theme provider and bootstrap run.
  report.themeStartup = [];
  for (const [preference, system, expected, savedFont, size] of [
    ["light", "dark", "light", "11", 11],
    ["dark", "light", "dark", "18", 18],
    ["system", "light", "light", "21", 13],
    ["system", "dark", "dark", null, 13],
  ]) {
    const themed = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: system });
    await themed.addInitScript(({ preference, savedFont }) => {
      localStorage.setItem("echoagent.theme", preference);
      if (savedFont !== null) localStorage.setItem("echoagent.fontSize", savedFont);
    }, { preference, savedFont });
    let heldScripts = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await themed.route(/\.js(?:\?|$)/, async route => { heldScripts++; await gate; await route.continue(); });
    const startup = await themed.newPage();
    const startupErrors = [];
    startup.on("pageerror", error => startupErrors.push(error.message));
    try {
      await startup.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "commit" });
      const fallback = startup.locator(".echo-startup-fallback");
      await fallback.waitFor({ state: "attached" });
      assert.equal(await fallback.textContent(), "正在启动 EchoPilot…");
      const initial = await fallback.evaluate(element => ({
        theme: document.documentElement.dataset.theme, scheme: document.documentElement.style.colorScheme,
        background: getComputedStyle(document.body).backgroundColor, mounted: !!document.querySelector(".window-sidebar-brand"),
        font: getComputedStyle(element).fontSize,
      }));
      assert.equal(initial.theme, expected); assert.equal(initial.scheme, expected);
      assert.equal(initial.background, expected === "dark" ? "rgb(22, 23, 26)" : "rgb(248, 249, 251)");
      assertFontSize(initial.font, 14 * size / 13, "First frame");
      assert(heldScripts > 0, "The real module requests must be held before capturing the first frame");
      assert.equal(initial.mounted, false, "The first-frame assertion must run before React mounts");
      await startup.screenshot({ path: join(output, `first-frame-${preference}-${system}.png`) });
      release();
      await startup.locator(".window-sidebar-brand").waitFor();
      assert.equal(await startup.evaluate(() => document.documentElement.dataset.theme), expected);
      assertFontSize(await startup.locator("body").evaluate(element => getComputedStyle(element).fontSize), size, "Mounted UI");
      assert.deepEqual(startupErrors, []);
      report.themeStartup.push({ preference, system, expected, savedFont, initial });
    } finally { release(); await themed.close(); }
  }

  const recovery = await browser.newContext({ viewport: { width: 1024, height: 680 } });
  try {
    await recovery.addInitScript(() => {
      const attempts = "review.backupAckAttempts";
      if (!sessionStorage.getItem(attempts)) localStorage.setItem("echoagent.fontSize", "18");
      window.__TAURI_INTERNALS__ = {
        invoke: async (command) => {
          if (command === "backup_restored_ui") return { "echoagent.fontSize": "11" };
          if (command !== "backup_acknowledge_ui") throw new Error(`Unexpected recovery command: ${command}`);
          const attempt = 1 + Number(sessionStorage.getItem(attempts));
          sessionStorage.setItem(attempts, String(attempt));
          if (attempt === 1) throw new Error("隔离验收：确认恢复失败");
          delete window.__TAURI_INTERNALS__;
        },
      };
    });
    const startup = await recovery.newPage();
    const errors = [];
    startup.on("pageerror", error => errors.push(error.message));
    await startup.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "domcontentloaded" });
    const failure = startup.getByRole("heading", { name: "启动未完成", exact: true });
    await failure.waitFor();
    assert.ok(await failure.evaluate(element => element === document.activeElement), "Startup error heading receives focus");
    const detail = startup.getByText(/隔离验收：确认恢复失败/);
    const failureFont = await detail.evaluate(element => getComputedStyle(element).fontSize);
    assertFontSize(failureFont, 14 * 18 / 13, "Failed restore retains the previous text preference");
    assert.equal(await startup.evaluate(() => localStorage.getItem("echoagent.fontSize")), "18");
    const retry = startup.getByRole("button", { name: "重试", exact: true });
    await startup.keyboard.press("Tab");
    assert.ok(await retry.evaluate(element => element === document.activeElement &&
      getComputedStyle(element).outlineStyle === "solid"), "Retry is the next keyboard stop and shows its focus outline");
    await startup.screenshot({ path: join(output, "startup-restore-failure.png") });
    await startup.keyboard.press("Enter");
    await startup.locator(".window-sidebar-brand").waitFor();
    const restoredFont = await startup.locator("body").evaluate(element => getComputedStyle(element).fontSize);
    assertFontSize(restoredFont, 11, "Successful retry applies the restored text preference");
    assert.equal(await startup.evaluate(() => localStorage.getItem("echoagent.fontSize")), "11");
    assert.deepEqual(errors, []);
    report.fontRecovery = { failureFont, restoredFont, keyboardRetry: true };
  } finally { await recovery.close(); }
  report.passed = true;
} catch (error) {
  report.error = error.stack || String(error);
  process.exitCode = 1;
} finally {
  if (page && !page.isClosed()) {
    try {
      report.body = (await page.locator("body").innerText({ timeout: 5000 })).slice(0, 12000);
      await page.screenshot({ path: join(output, "startup.png"), timeout: 5000 });
    } catch (error) {
      report.captureError = String(error);
      report.passed = false;
      process.exitCode = 1;
    }
  }
  try { await browser?.close(); }
  finally {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    if (report.pageErrors.length + report.consoleErrors.length + report.resourceErrors.length > 0) {
      report.passed = false;
      report.error ||= "Unexpected browser errors occurred during production startup";
      process.exitCode = 1;
    }
    await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: report.passed, expectedNativeIpcErrors: report.expectedNativeIpcErrors.length, evidence: output, ...(report.error ? { error: report.error } : {}) }));
  }
}
