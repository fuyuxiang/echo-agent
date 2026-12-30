import { openWorkspaceView } from "./session-review-navigation.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";

// Real layout checks: jsdom cannot detect a centered composer moving without
// resizing, overlapping text, or native scroll events after a panel unmounts.
export async function validateConversationLayout(page, output) {
  let layouts = 0;
  const atBottom = () => page.waitForFunction(() => {
    const viewport = document.querySelector(".chatview__scroll");
    return viewport && Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop) < 2
      && !document.querySelector(".chatview__jump-latest");
  });
  const summaryAligned = (headerSelector = ".session-header") => page.waitForFunction(selector => {
    const toolbar = document.querySelector(selector);
    const trigger = toolbar?.querySelector('button[aria-label="成果与进度"]');
    const summary = trigger?.getBoundingClientRect();
    const header = toolbar?.getBoundingClientRect();
    return summary?.width && summary.height && header && summary.top >= header.top && summary.bottom <= header.bottom
      && summary.left >= header.left && summary.right <= header.right
      && trigger.contains(document.elementFromPoint(summary.left + summary.width / 2, summary.top + summary.height / 2));
  }, headerSelector);
  const rows = () => page.locator(".sidebar__conv").evaluateAll(elements => elements.map(element => {
    const rect = node => {
      const box = node.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, height: box.height };
    };
    return { row: rect(element), title: rect(element.querySelector(".sidebar__conv-title")),
      metadata: [...element.querySelectorAll(".sidebar__conv-status,.sidebar__conv-pin")].map(rect) };
  }));

  for (const [width, height, theme] of [[1920, 1080, "light"], [1024, 768, "dark"], [768, 720, "light"]]) {
    await page.setViewportSize({ width, height });
    await page.goto(`http://127.0.0.1:1439/__ui-review?surface=conversation-layout&theme=${theme}`);
    await page.getByRole("button", { name: "成果与进度", exact: true }).waitFor();
    await summaryAligned();
    const openView = label => openWorkspaceView(page, label);
    const originalComposer = await page.locator(".chatview .echo-composer").boundingBox();
    await openView("网页预览");
    // Narrow previews take over the workspace and move the trigger into its toolbar.
    await summaryAligned(width === 1920 ? ".session-header" : ".tool-side-panel__header");
    const movedComposer = await page.locator(".chatview .echo-composer").boundingBox();
    if (width === 1920) {
      assert.ok(Math.abs(originalComposer.width - movedComposer.width) < 1, "wide composer should retain its width");
      assert.ok(originalComposer.x - movedComposer.x > 100, "tool pane must exercise a position-only move");
    }
    await page.screenshot({ path: join(output, `conversation-dock-${width}-${theme}.png`) });
    layouts += 1;
    await page.getByRole("button", { name: "收起工作区", exact: true }).click();
    await summaryAligned();
    await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
    await summaryAligned();
    await page.getByRole("button", { name: "展开侧边栏", exact: true }).click();
    await summaryAligned();

    const viewport = page.locator(".chatview__scroll");
    for (const label of ["变更", "运行"]) {
      const closeLabel = label === "运行" ? "收起任务进度" : "收起工作区";
      await page.locator('.sidebar__conv[data-session-id="review-conversation"] .sidebar__conv-select').click();
      // Returning to A restores its details view as well as its reading position.
      const closeDetails = page.getByRole("button", { name: "收起工作区", exact: true });
      if (await closeDetails.isVisible()) await closeDetails.click();
      const jump = page.getByRole("button", { name: "回到最新消息" });
      if (await jump.isVisible()) await jump.click();
      await atBottom();
      await viewport.evaluate(element => {
        element.scrollTop = 650;
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
        element.dispatchEvent(new Event("scroll"));
      });
      await page.getByRole("button", { name: "回到最新消息" }).waitFor();
      await openView(label === "运行" ? "运行与协作" : "文件变更");
      await page.getByRole("button",{name:closeLabel,exact:true}).click();
      await page.waitForFunction(() => Math.abs(document.querySelector(".chatview__scroll").scrollTop - 650) < 2);
      await openView(label === "运行" ? "运行与协作" : "文件变更");
      await page.locator('.sidebar__conv[data-session-id="review-other"] .sidebar__conv-select').click();
      await atBottom();
      assert.equal(await page.locator(".session-task-progress:visible, .file-changes-panel:visible").count(), 0, "new session must not inherit a runtime panel");
      await openView(label === "运行" ? "运行与协作" : "文件变更");
      await page.getByRole("button", { name: closeLabel, exact: true }).click();
      await atBottom();
    }

    for (const fontSize of [13, 18]) {
      await page.evaluate(size => { document.documentElement.style.fontSize = `${16 * size / 13}px`; }, fontSize);
      await summaryAligned();
      const before = await rows();
      for (const row of before) {
        assert.ok(row.title.top >= row.row.top && row.title.bottom <= row.row.bottom, "session title escapes its row");
        for (const metadata of row.metadata) {
          assert.ok(metadata.height > 0 && metadata.left >= row.title.right + 1, "session status overlaps title");
          assert.ok(metadata.bottom <= row.row.bottom && metadata.right <= row.row.right, "session metadata escapes its row");
        }
      }
      const first = page.locator("#sidebar-task-list .sidebar__conv").first();
      const action = first.locator(".sidebar__conv-action");
      await page.mouse.move(width - 10, 10);
      assert.equal(await action.evaluate(element => getComputedStyle(element).opacity), "0", "the task action must be hidden at rest");
      await first.hover();
      assert.deepEqual(await rows(), before, "hover must keep titles and status markers in place");
      await page.mouse.move(width - 10, 10);
      await first.locator(".sidebar__conv-select").focus();
      await page.keyboard.press("Tab");
      assert.ok(await action.evaluate(element => element === document.activeElement), "Tab must reach the adjacent menu button");
      assert.deepEqual(await rows(), before, "keyboard focus must keep titles and status markers in place");
      await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "chat layout overflows horizontally");
      await page.screenshot({ path: join(output, `conversation-sidebar-${fontSize}px-${width}-${theme}.png`) });
      layouts += 1;
    }
  }
  return layouts;
}
