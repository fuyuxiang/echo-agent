// Run with a local Vite dev server. The mock implements only the native receipt/state boundary.
import assert from "node:assert/strict";
import { chromium } from "playwright";
const origin = process.env.GENUI_TEST_ORIGIN || "http://127.0.0.1:1420";
const browser = await chromium.launch({ executablePath: process.env.GENUI_CHROMIUM });
const page = await browser.newPage();
page.setDefaultTimeout(15000);
page.on("console", (msg) => {
  if (msg.type() === "error") console.error(msg.text().slice(0, 500));
});
page.on("pageerror", (err) => console.error(err));
const remote = [];
page.on("request", (r) => {
  if (r.url().startsWith("http") && !r.url().startsWith(origin)) remote.push(r.url());
});
try {
  await page.route(origin + "/genui-test", (route) =>
    route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
  );
  await page.goto(origin + "/genui-test");
  await page.evaluate(async () => {
    const refresh = await import("/@react-refresh");
    refresh.default.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => (type) => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { createElement: h } = (await import("/node_modules/.vite/deps/react.js")).default;
    const { createRoot } = (await import("/node_modules/.vite/deps/react-dom_client.js")).default;
    const { GenUI } = await import("/src/components/genui/GenUI.tsx");
    const { offlineHtml } = await import("/src/components/genui/export.ts");
    const root = createRoot(document.getElementById("root"));
    const records = {};
    window.__TAURI_INTERNALS__ = {
      invoke: async (name, { sessionId, receipt, update }) => {
        if (name !== "session_genui") throw Error(name);
        const record = records[sessionId];
        if (record.receipt.widgetId !== receipt.widgetId) throw Error("wrong session");
        if (update) {
          if (record.stateVersion !== update[0]) throw Error("stale state");
          record.state = update[1];
          record.stateVersion++;
        }
        return structuredClone(record);
      },
    };
    window.render = (id, mode, content) => {
      const receipt = {
        widgetId: crypto.randomUUID(),
        revision: 1,
        title: "参数对比",
        mode,
        schemaVersion: 1,
        toolCallId: id,
        promptId: id,
        fallbackText: "文字摘要",
      };
      records[id] = {
        receipt,
        stateVersion: 0,
        state: { n: 3 },
        spec: { ...receipt, initialState: { n: 3 }, content },
      };
      root.render(h(GenUI, { key: id, receipt, sessionId: id, onQuote: (q) => (window.quote = q) }));
      window.html = () => offlineHtml(records[id]);
    };
    window.render("echo", "declarative", {
      type: "column",
      children: [
        { type: "number", key: "n", label: "输入" },
        { type: "metric", value: ["mul", "$n", 3], label: "结果" },
        { type: "table", rows: [{ name: "a" }, { name: "b" }] },
      ],
    });
  });
  await page.locator("input[type=number]").fill("9");
  await page.getByText("27", { exact: true }).waitFor();
  await page.getByLabel("筛选表格").fill("b");
  assert.equal(await page.locator("tbody tr").count(), 1);
  await page.getByText("已保存").waitFor();
  await page.getByRole("button", { name: "重新加载" }).click();
  await page.getByText("27", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("筛选表格").inputValue(), "b");
  assert.equal(await page.locator("tbody tr").count(), 1);
  await page.getByText("引用当前参数").click();
  assert.match(await page.evaluate(() => window.quote), /"n":9/);
  await page.getByLabel("全屏查看").click();
  await page.keyboard.press("Escape");
  await page.getByLabel("重置", { exact: true }).click();
  await page.getByText("9", { exact: true }).waitFor();
  console.log("PASS declarative: input, expression, filter, reload, quote, fullscreen, reset");
  const sandbox =
    '<html><body><button id="inc">累加</button><p id="sum"></p><canvas width="120" height="70"></canvas><script>' +
    'let n=echo.widgetState.n; const sum=document.getElementById("sum");sum.textContent=n;' +
    'echo.requestResize(320);if(!echo.getTheme()||!echo.getWidgetState())throw Error("bridge");' +
    'document.getElementById("inc").onclick=()=>{sum.textContent=++n;echo.setWidgetState({n});echo.requestFullscreen();echo.requestFollowUp("继续");};' +
    'const ctx=document.querySelector("canvas").getContext("2d");ctx.fillStyle="red";ctx.fillRect(1,1,10,10);' +
    'if(typeof fetch!=="undefined" || window.__TAURI_INTERNALS__ || typeof XMLHttpRequest!=="undefined") throw Error("unexpected host API")' +
    '</script><svg viewBox="0 0 100 40"><text x="0" y="20"></text></svg>' +
    '<select><option value="a">A</option><option value="b">B</option></select>' +
    '<script>document.querySelector("select").value="b";' +
    'document.querySelector("svg > text").textContent=document.querySelector("option[value=b]").textContent;</script>' +
    '<iframe src="https://example.invalid"></iframe><img src="https://example.invalid"></body></html>';
  async function checkDom(frame) {
    await frame.locator("svg > text").waitFor();
    assert.equal(await frame.locator("svg > text").textContent(), "B");
    assert.equal(await frame.locator("select").inputValue(), "b");
  }
  await page.evaluate((source) => window.render("echo-sandbox", "sandbox", source), sandbox);
  await checkDom(page.frameLocator("iframe"));
  await page.evaluate((source) => window.render("task", "sandbox", source), sandbox);
  const frame = page.frameLocator("iframe");
  await checkDom(frame);
  await frame.getByText("累加").click();
  await frame.getByText("4", { exact: true }).waitFor();
  assert.equal(await frame.locator("iframe,img,script").count(), 0);
  assert.equal(
    await frame.locator("canvas").evaluate((c) => c.getContext("2d").getImageData(3, 3, 1, 1).data[0]),
    255,
  );
  await page.getByText("已保存").waitFor();
  await page.getByLabel("还原").click();
  assert.equal(await page.locator("iframe").evaluate((el) => el.style.height), "320px");
  await page.getByText("加入引用").click();
  assert.match(await page.evaluate(() => window.quote), /继续/);
  await page.getByText("停止运行", { exact: true }).click();
  assert.equal(await page.locator("iframe").count(), 0);
  await page.getByText("恢复运行").click();
  await frame.getByText("4", { exact: true }).waitFor();
  await page.getByLabel("重新加载").click();
  await frame.getByText("4", { exact: true }).waitFor();
  console.log("PASS sandbox: virtual DOM, JS, canvas, state, isolation");
  const offline = await browser.newPage();
  await offline.context().setOffline(true);
  offline.setDefaultTimeout(12000);
  offline.on("console", (msg) => console.log("offline", msg.text().slice(0, 300)));
  offline.on("pageerror", (err) => console.error(err));
  try {
    await offline.setContent(await page.evaluate(() => window.html()));
    const detached = offline.frameLocator("iframe");
    await checkDom(detached);
    await detached.getByText("累加").click();
    await detached.getByText("5", { exact: true }).waitFor();
  } catch (e) {
    console.log(await offline.locator("body").innerText());
    throw e;
  }
  console.log("PASS standalone HTML: offline replay and interaction");
  await page.evaluate(() => window.render("slow", "sandbox", "<script>while(true){}</script>"));
  await page.getByRole("alert").waitFor();
  assert.match(await page.locator("body").innerText(), /文字摘要/);
  assert.deepEqual(remote, []);
  console.log("PASS blocked resources and timeout fallback");
} catch (e) {
  console.error((await page.locator("body").innerText()).slice(0, 1000));
  throw e;
} finally {
  await browser.close();
}
