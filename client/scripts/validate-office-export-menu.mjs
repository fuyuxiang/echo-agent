import assert from "node:assert/strict";
import { join } from "node:path";

// Uses the production MessageItem and CSS in the existing IPC fixture. This
// verifies the decision and navigation UI, not native document generation.
export async function validateOfficeExportMenu(page, output, { width, height, theme }) {
  const labels = ["导出为Markdown", "导出为Word", "导出为PDF", "导出为PPT", "导出为Excel"];
  const trigger = page.getByRole("group", { name: "回复操作" }).getByRole("button", { name: "更多", exact: true }).last();
  assert.equal(await trigger.getAttribute("data-tip"), "更多");
  const focused = (item) => item.evaluate((element) => document.activeElement === element);
  let layouts = 0;
  for (const enlarged of [false, true]) {
    if (enlarged) {
      await page.evaluate(() => { document.documentElement.style.fontSize = "22px"; });
    }
    await trigger.focus();
    await page.keyboard.press("ArrowDown");
    const menu = page.getByRole("menu", { name: "导出当前回复" });
    await menu.waitFor();
    const items = menu.getByRole("menuitem");
    assert.deepEqual(await items.allTextContents(), labels);
    for (const label of labels) {
      const item = menu.getByRole("menuitem", { name: label, exact: true });
      assert.ok(await item.isEnabled(), `${label}: existing export entry must stay available`);
    }
    const geometry = await menu.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return {
        left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
        scrollWidth: element.scrollWidth, clientWidth: element.clientWidth,
        childCount: element.children.length,
      };
    });
    const label = `Office export ${width} ${theme} ${enlarged ? "large font" : "normal font"}`;
    assert.ok(geometry.left >= 0 && geometry.right <= width && geometry.top >= 0 && geometry.bottom <= height, `${label}: menu clips at viewport edge`);
    assert.ok(geometry.scrollWidth <= geometry.clientWidth + 1, `${label}: menu scrolls horizontally`);
    assert.equal(geometry.childCount, labels.length, `${label}: menu should show only export options`);
    const markdown = menu.getByRole("menuitem", { name: "导出为Markdown", exact: true });
    const excel = menu.getByRole("menuitem", { name: "导出为Excel", exact: true });
    assert.ok(await focused(markdown), `${label}: keyboard opening should focus Markdown`);
    await page.keyboard.press("End");
    assert.ok(await focused(excel), `${label}: End should focus Excel`);
    await page.keyboard.press("ArrowDown");
    assert.ok(await focused(markdown), `${label}: ArrowDown should wrap to Markdown`);
    await page.keyboard.press("ArrowUp");
    assert.ok(await focused(excel), `${label}: ArrowUp should wrap to Excel`);
    await page.keyboard.press("Home");
    assert.ok(await focused(markdown), `${label}: Home should focus Markdown`);
    await page.screenshot({ path: join(output, `office-export-${width}-${theme}${enlarged ? "-large-font" : ""}.png`) });
    layouts += 1;
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    assert.ok(await focused(trigger), `${label}: Escape should restore trigger focus`);
    await page.keyboard.press("ArrowDown");
    await menu.waitFor();
    await page.keyboard.press("End");
    await page.keyboard.press("Tab");
    await menu.waitFor({ state: "hidden" });
    assert.ok(await page.evaluate(() => !document.activeElement?.closest(".msg__more-menu")), `${label}: Tab must leave the menu without a focus trap`);
  }
  return layouts;
}
