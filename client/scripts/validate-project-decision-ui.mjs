import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium } from "./ui-review-runtime.mjs";

const output = mkdtempSync(join(tmpdir(), "echo-project-decisions-"));
console.log(output);
const server = await createUiReviewServer(0, { fixture: "/scripts/fixtures/expert-project-review.tsx" });
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
  for (const width of [1280, 420]) {
    const page = await browser.newPage({ viewport: { width, height: 824 } });
    page.setDefaultTimeout(18000);
    page.setDefaultNavigationTimeout(90000);
    const failures = [];
    page.on("pageerror", error => failures.push(error.message));
    try {
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?surface=workspace&theme=light&remoteAdmin=1&discussionScopes=1`);
      await page.evaluate(async () => {
        const { useProjectsStore } = await import("/src/stores/projects-store.ts");
        const store = useProjectsStore.getState();
        store.saveDecision("review-local-project", { content:"[范围:批量查询] [约束] 单次批量查询最多 500 条记录", rationale:"原规范" });
        store.setActiveProjectId("review-local-project", false, "conversation");
      });
      const button = name => page.getByRole("button", { name, exact: true });
      const input = page.getByRole("textbox", { name: "项目消息" });
      await input.fill("刚和客户确认，单次批量查询从 500 条调到 1,000 条。超过上限时，要提示用户分批查询。");
      await button("发送项目消息").click();
      const message = page.getByRole("article").filter({ hasText: "单次批量查询从 500 条" });
      await message.waitFor();
      assert.equal(await button("核对变更").count(), 0);
      await page.screenshot({ path: join(output, `${width}-discussion.png`) });
      await message.hover();
      await message.locator(".project-conversation__actions-trigger").click();
      await page.getByRole("menuitem", { name: "提议为项目决定" }).click();
      const form = page.getByRole("dialog", { name: "核对项目变更" });
      await form.waitFor();
      await page.screenshot({ path: join(output, `${width}-edit.png`) });
      const before = await page.evaluate(async () => {
        const { useProjectsStore } = await import("/src/stores/projects-store.ts");
        return useProjectsStore.getState().projects.find(p => p.id === "review-local-project").decisions;
      });
      assert.equal(before[0].content.includes("500 条"), true);
      await form.getByRole("button", { name: "确认变更", exact: true }).click();
      await form.waitFor({ state: "hidden" });
      const after = await page.evaluate(async () => {
        const { useProjectsStore } = await import("/src/stores/projects-store.ts");
        return useProjectsStore.getState().projects.find(p => p.id === "review-local-project").decisions;
      });
      assert.equal(after.length, before.length);
      assert.equal(after[0].id, before[0].id);
      assert.match(after[0].content, /^\[范围:批量查询\] \[约束\] .*1,000 条/);
      assert.equal(after[0].history[0].content, before[0].content);
      assert.ok(after[0].sourceMessageId);
      await button("用于新任务").first().click();
      await button("移除引用").waitFor();
      assert.equal(await page.getByRole("textbox", { name: "输入问题或任务" }).inputValue(), "");
      await button("移除引用").click();
      await page.locator(".project-surface-heading").getByRole("button", { name: /更多操作$/ }).click();
      await page.getByRole("menuitem", { name: "本机讨论", exact: true }).click();
      await input.waitFor();
      assert.equal(await button("核对变更").count(), 0);
      await page.evaluate(async () => {
        const { useProjectsStore } = await import("/src/stores/projects-store.ts");
        useProjectsStore.getState().setActiveProjectId("shared:00000000-0000-4000-8000-000000000002", false, "conversation");
      });
      await page.getByText("这条消息只在组织讨论中显示。", { exact: true }).first().waitFor();
      await page.locator(".project-surface-heading").getByRole("button", { name: "客户交付 更多操作", exact: true }).click();
      await page.getByRole("menuitem", { name: "我的提醒" }).click();
      const reminders = page.getByRole("dialog", { name: "我的提醒" });
      await reminders.getByText(/仅提示待办类型/).waitFor();
      for (const channel of ["微信提醒", "桌面提醒"]) {
        const toggle = reminders.getByRole("switch", { name: channel });
        assert(await toggle.isEnabled());
        assert.equal(await toggle.isChecked(), false);
      }
      assert.equal(await reminders.evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
      await page.screenshot({ path: join(output, `${width}-reminders.png`) });
      await button("关闭我的提醒").click();
      assert.equal(await page.evaluate(() => window.reviewCalls.some(c => c.command.endsWith("_project_remind"))), false);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      assert.deepEqual(failures, []);
      console.log(`PASS ${width}px decision review, history, source, private draft and reminders`);
    } catch (error) {
      await page.screenshot({ path: join(output, `${width}-failure.png`) });
      throw error;
    } finally { await page.close(); }
  }
} finally { await browser?.close(); await server.close(); }
