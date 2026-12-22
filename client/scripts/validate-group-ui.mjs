import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiReviewServer, reviewChromium, reviewOutput } from "./ui-review-runtime.mjs";

const output = reviewOutput(mkdtempSync(join(tmpdir(), "echo-project-collaboration-")));
const server = await createUiReviewServer(0, { fixture: "/scripts/fixtures/group-review.tsx" });
let browser;
try {
  browser = await (await reviewChromium()).launch({ headless: true, executablePath: process.env.CHROME_BIN });
  for (const width of [420, 1280]) for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__ui-review?theme=${theme}&groupShell=${width === 1280 ? 1 : 0}`);
    await page.getByRole("heading", { name: "需求交付协作组", exact: true }).waitFor();
    const input = page.locator(".echo-composer__input");
    const text = "@代码专家 请核对项目交付边界";
    await input.fill(text);
    await page.evaluate(() => window.groupReview.failSend());
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText(/暂时无法保存，请重试/).waitFor();
    assert.equal(await input.inputValue(), text, "A failed submission must preserve the draft");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.waitForFunction(() => {
      const [group] = JSON.parse(sessionStorage.getItem("group-review") ?? "[]");
      return group?.works.filter(work => work.memberId === "expert-1").length === 1;
    });
    await page.getByText(text, { exact: true }).waitFor();
    await page.evaluate(() => window.groupReview.permission());
    const approve = page.getByRole("button", { name: "允许一次", exact: true });
    await approve.waitFor();
    await page.getByRole("button", { name: /^专家团权限：/ }).click();
    assert(await page.getByRole("menuitemradio", { name: /^帮我批准/ }).isEnabled());
    await page.keyboard.press("Escape");
    await approve.click();
    await approve.waitFor({ state: "hidden" });
    await page.evaluate(() => window.groupReview.complete());
    await page.getByText("已完成需求分析与交付检查。", { exact: false }).first().waitFor();
    await page.screenshot({ path: join(output, `${width}-${theme}.png`) });
    const actions = page.getByRole("button", { name: "管理专家团 需求交付协作组" });
    await actions.click();
    await page.getByRole("menu", { name: "需求交付协作组 专家团操作" }).waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await actions.evaluate(node => node === document.activeElement), true);
    await page.getByRole("button", { name: "返回项目", exact: true }).click();
    await page.getByRole("heading", { name: "项目工作台", exact: true }).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`Project collaboration UI passed at 420px and 1280px in both themes. Evidence: ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
