/** Open a workspace destination through the same launcher as a user. */
export async function openWorkspaceView(page, label) {
  if (/产物|成果/.test(label)) {
    const menu = page.getByRole("menu", { name: "成果与进度", exact: true });
    if (!await menu.isVisible()) await page.getByRole("button", { name: "成果与进度", exact: true }).click();
    return;
  }
  const taskView = /运行|协作|团队/.test(label) ? "运行" : /计划/.test(label) ? "计划" : undefined;
  if (taskView || label === "任务") {
    const progress = page.getByRole("region", { name: "任务进度", exact: true });
    if (!await progress.isVisible()) {
      await openWorkspaceView(page, "成果");
      await page.getByRole("menuitem", { name: "任务进度", exact: true }).click();
    }
    if (taskView) await progress.getByRole("tab", { name: taskView, exact: true }).click();
    return;
  }
  const expand = page.getByRole("button", { name: "展开工作区", exact: true });
  if (await expand.count()) await expand.click();
  const panel = page.getByRole("complementary", { name: "工作区面板" });
  if (/网页|浏览/.test(label)) {
    const saved = panel.getByRole("tab", { name: /^(example\.com|网页验收样例)$/ });
    if (await saved.count()) {
      await saved.click();
      return;
    }
    await panel.getByRole("button", { name: "新标签页", exact: true }).click();
    const address = panel.getByRole("searchbox", { name: "查找工作区文件或输入网址" });
    await address.fill("https://example.com");
    await address.press("Enter");
    await saved.waitFor();
    return;
  }
  await panel.getByRole("button", { name: "新标签页", exact: true }).click();
  const target = panel.getByRole("button", { name: /变更/.test(label) ? "变更" : "任务文件", exact: true });
  if (!await target.isVisible()) await panel.getByText("更多工具", { exact: true }).click();
  await target.click();
}

export async function workspaceFileAction(page, name) {
  const panel = page.getByRole("complementary", { name: "工作区面板" });
  await panel.getByRole("button", { name: "更多文件操作", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}
