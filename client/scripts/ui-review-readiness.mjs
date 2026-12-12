// A mounted React root can still contain Suspense or IPC loading states.
// Wait for production content specific to each page.
const pageContent = new Map([
  ["page:技能", ".capability-page--skills .sk-inst-row"],
  ["page:连接器", ".capability-page--connectors .mcp-item"],
  ["page:插件", ".plugins-panel__item"],
  ["page:项目", ".project-management__hint"],
]);

export async function waitForVisualPolishSurface(page, spec) {
  if (spec.startsWith("page:")) {
    const selector = pageContent.get(spec);
    if (!selector) throw new Error(`Missing visual review readiness condition: ${spec}`);
    await page.locator(selector).first().waitFor({ state: "visible" });
    return;
  }
  await page.locator("#root > *").first().waitFor({ state: "visible" });
}
