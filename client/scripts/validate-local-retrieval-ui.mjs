// Production knowledge and memory pages with controlled retrieval status.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-local-retrieval-ui-")));
const server = await createUiReviewServer(0);
const base = `http://127.0.0.1:${server.httpServer.address().port}/__ui-review`;
let browser;

try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  const errors = [];
  let layouts = 0;

  for (const [width, theme] of [[1024, "light"], [768, "dark"]]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultNavigationTimeout(60_000);
    page.setDefaultTimeout(60_000);
    const go = query => page.goto(`${base}?${query}`, { waitUntil: "commit" });
    await go(`surface=personal-memory&theme=${theme}&retrievalModels=ready`);
    const memory = page.getByRole("region", { name: "个人记忆管理", exact: true });
    await memory.getByRole("button", { name: "查看状态", exact: true }).click();
    await memory.getByRole("heading", { name: "记忆状态与排查", exact: true }).waitFor();
    assert(await memory.getByRole("button", { name: "刷新状态", exact: true }).isEnabled());
    assert.equal(await memory.getByRole("region", { name: "本地语义检索", exact: true }).count(), 0);
    const settingsSearch = page.getByRole("combobox", { name: "搜索设置", exact: true });
    await settingsSearch.fill("本地检索模型维护");
    await page.getByText(/没有找到相关设置/).waitFor();
    await settingsSearch.press("Escape");
    await settingsSearch.fill("");
    await memory.screenshot({ path: join(output, `memory-status-${theme}-${width}.png`) });
    layouts++;

    await go(`surface=management-knowledge&theme=${theme}&retrievalModels=ready`);
    const knowledge = page.getByRole("region", { name: "知识库", exact: true });
    await knowledge.getByRole("heading", { name: "还没有添加知识源" }).waitFor();
    assert.equal(await knowledge.getByRole("status", { name: "本地检索状态", exact: true }).count(), 0);

    for (const [state, notice] of [
      ["missing", "本地语义检索暂不可用"],
      ["error", "本地语义检索暂不可用"],
      ["unsupported", "此设备不支持本地语义检索"],
      ["verifying", "正在准备本地检索模型"],
    ]) {
      await go(`surface=management-knowledge&theme=${theme}&knowledgeSources=1&retrievalModels=${state}`);
      const status = knowledge.getByRole("status", { name: "本地检索状态", exact: true });
      await status.filter({ hasText: notice }).waitFor();
      assert.match(await status.innerText(), /仍可使用关键词搜索/);
      assert.equal(await status.getByRole("button").count(), 0);
      const search = knowledge.getByRole("textbox", { name: "搜索知识库", exact: true });
      await search.fill("差旅");
      await knowledge.getByRole("button", { name: "打开知识条目：差旅政策", exact: true }).waitFor();
      assert(await knowledge.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
      await knowledge.screenshot({ path: join(output, `knowledge-${state}-${theme}-${width}.png`) });
      layouts++;

      if (state === "verifying") {
        await page.evaluate(() => { window.__retrievalModelState = "ready"; });
        await status.waitFor({ state: "hidden" });
        assert.equal(await search.inputValue(), "差旅");
      }
    }
    await page.close();
  }

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ layouts, output, errors, flows: ["memory status and knowledge keyword fallback"] }));
} finally {
  await browser?.close();
  await server.close();
}
