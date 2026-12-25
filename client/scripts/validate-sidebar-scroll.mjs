import assert from "node:assert/strict";
import { join } from "node:path";

export async function validateSidebarScroll(page, output) {
  const ready = () => page.locator(".sidebar__content[data-catalog-ready]").waitFor();
  const more = (id) => page.locator(`.sidebar__catalog-more[aria-controls="${id}"]`);
  const openMore = async (id) => {
    const control = more(id);
    await control.click();
    await page.locator(`#${id}:not([data-catalog-preview])`).waitFor();
  };
  const closeMore = async (id) => {
    await more(id).click();
    await page.locator(`#${id}[data-catalog-preview]`).waitFor();
  };
  const validateHeadings = async (projectCount, taskCount) => {
    await page.mouse.move(page.viewportSize().width - 1, 0);
    const headings = await page.locator(".sidebar__list-section").evaluateAll(sections => sections.map(section => {
      const label = section.querySelector(".sidebar__section-label");
      const style = getComputedStyle(label);
      const box = label.getBoundingClientRect();
      const text = label.querySelector("span");
      const textBox = text.getBoundingClientRect();
      const chevronBox = label.querySelector(".sidebar__chevron").getBoundingClientRect();
      const firstRowContent = section.querySelector(".sidebar__node-disclosure > svg, .sidebar__node-open > svg, .sidebar__conv-title").getBoundingClientRect();
      return {
        name: label.textContent,
        left: textBox.left,
        top: box.top,
        textFits: text.scrollWidth <= text.clientWidth,
        chevronAfterText: textBox.right <= chevronBox.left,
        firstRowContentLeft: firstRowContent.left,
        borderTopWidth: getComputedStyle(section).borderTopWidth,
        typography: [style.fontFamily, style.fontSize, style.fontWeight, style.color, style.padding, box.height],
      };
    }));
    assert.deepEqual(headings.map(heading => heading.name), [`项目 (${projectCount})`, `任务 (${taskCount})`], "projects precede tasks and both headings show their counts");
    for (const heading of headings) {
      assert.deepEqual(heading.typography, headings[0].typography, `${heading.name}: list headings should share a style`);
      assert.equal(heading.left, headings[0].left, `${heading.name}: list headings should align`);
      assert.equal(heading.borderTopWidth, "0px", `${heading.name}: list sections should have no separator`);
      assert.ok(heading.textFits, `${heading.name}: the full title and count should fit`);
      assert.ok(heading.chevronAfterText, `${heading.name}: collapse arrow should follow the label`);
      assert.ok(Math.abs(heading.left - heading.firstRowContentLeft) <= 1, `${heading.name}: text should align with the start of its rows`);
    }
    assert.ok(headings[0].top < headings[1].top, "list headings should follow their document order visually");
    const contentBottom = await page.locator(".sidebar__content").evaluate(element => element.getBoundingClientRect().bottom);
    const catalogFits = await page.locator(".sidebar__content").evaluate(element => element.scrollHeight <= element.clientHeight + 1);
    if (catalogFits) assert.ok(headings[1].top + headings[1].typography.at(-1) <= contentBottom + 1, "task heading should remain visible when the catalog fits");
  };
  const snapshot = () => page.evaluate(() => {
    const rect = (selector) => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return { top: box.top, bottom: box.bottom };
    };
    const scroll = (selector) => {
      const element = document.querySelector(selector);
      return { top: element.scrollTop, clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight, overflowY: getComputedStyle(element).overflowY };
    };
    return {
      content: rect(".sidebar__content"),
      catalog: scroll(".sidebar__content"),
      taskHeader: rect(".sidebar__list-section--tasks > .sidebar__section-head"),
      projectHeader: rect(".sidebar__list-section--projects > .sidebar__section-head"),
      taskListRect: rect("#sidebar-task-list"),
      projectListRect: rect("#sidebar-project-list"),
      tasks: scroll("#sidebar-task-list"),
      projects: scroll("#sidebar-project-list"),
    };
  });
  const catalog = page.locator(".sidebar__content");
  const wheelInList = async (id) => {
    await page.locator(`#${id} :is(.sidebar__conv-select, .sidebar__node-open)`).first().hover();
    const before = await snapshot();
    await page.mouse.wheel(0, 240);
    await page.waitForFunction(top => document.querySelector(".sidebar__content").scrollTop > top, before.catalog.top);
    const after = await snapshot();
    const distance = after.catalog.top - before.catalog.top;
    assert.equal(after.tasks.top, 0, "task rows have no independent wheel position");
    assert.equal(after.projects.top, 0, "project rows have no independent wheel position");
    assert.ok(Math.abs(before.taskHeader.top - after.taskHeader.top - distance) < 1, "task heading moves with the shared scroller");
    assert.ok(Math.abs(before.projectHeader.top - after.projectHeader.top - distance) < 1, "project heading moves with the shared scroller");
  };
  const fullyInCatalog = control => control.evaluate(element => {
    const box = element.getBoundingClientRect();
    const content = element.closest(".sidebar__content").getBoundingClientRect();
    return box.top >= content.top - 1 && box.bottom <= content.bottom + 1
      && element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  });

  let layouts = 0;
  await page.setViewportSize({ width: 1024, height: 720 });
  for (const variant of ["tasks", "projects", "both", "short"]) {
    await page.goto(`http://127.0.0.1:1439/__ui-review?surface=sidebar-scroll&variant=${variant}`);
    await ready();
    const before = await snapshot();
    assert.ok(before.projectHeader.top >= before.content.top - 1, `${variant}: project heading escapes the sidebar`);
    assert.ok(before.projectHeader.top < before.taskHeader.top, `${variant}: projects must appear above tasks`);
    assert.equal(before.catalog.overflowY, "auto", "the catalog contains the vertical scrollbar");
    assert.ok(before.tasks.clientHeight > 30 && before.projects.clientHeight > 30, `${variant}: a list has no usable height`);
    if (variant === "short") {
      assert.ok(before.taskHeader.top - before.projectListRect.bottom < 20, "short lists should stay grouped together");
    }
    await page.screenshot({ path: join(output, `sidebar-scroll-${variant}.png`) });
    layouts += 1;

    if (["tasks", "both"].includes(variant)) {
      const moreTasks = more("sidebar-task-list");
      assert.match(await moreTasks.getAttribute("aria-label"), /^查看更多任务（\d+）$/);
      const firstHidden = page.locator("#sidebar-task-list [inert] .sidebar__conv-select").first();
      const firstNewTask = await firstHidden.getAttribute("aria-label");
      await moreTasks.focus();
      await page.keyboard.press("Enter");
      assert.equal(await page.locator(":focus").getAttribute("aria-label"), firstNewTask);
      await page.keyboard.press("Tab");
      assert.ok(await page.locator("#sidebar-task-list :focus").count(), "Tab must stay within the expanded task list");
      await page.keyboard.press("Escape");
      assert.equal(await moreTasks.getAttribute("aria-expanded"), "false");
      assert.ok(await moreTasks.evaluate(button => button === document.activeElement), "Escape restores focus to the task disclosure");
      await openMore("sidebar-task-list");
      const { tasks } = await snapshot();
      assert.ok(tasks.scrollHeight <= tasks.clientHeight + 1 && tasks.overflowY === "visible", "the complete task list has natural height");
      await wheelInList("sidebar-task-list");
      await closeMore("sidebar-task-list");
    }
    if (["projects", "both"].includes(variant)) {
      await openMore("sidebar-project-list");
      const { projects } = await snapshot();
      assert.ok(projects.scrollHeight <= projects.clientHeight + 1 && projects.overflowY === "visible", "the complete project list has natural height");
      await wheelInList("sidebar-project-list");
      if (variant !== "both") await closeMore("sidebar-project-list");
    }
    if (variant === "both") {
      await openMore("sidebar-task-list");
      await page.locator("#sidebar-project-list:not([data-catalog-preview])").waitFor();
      const lastProject = page.locator("#sidebar-project-list .sidebar__node-open").last();
      await lastProject.focus();
      assert.ok(await fullyInCatalog(lastProject), "focus reveals the last project through the shared scroller");
      const taskHeading = page.getByRole("button", { name: "任务列表", exact: true });
      for (let tab = 0; tab < 8 && !await taskHeading.evaluate(button => button === document.activeElement); tab++) {
        await page.keyboard.press("Tab");
      }
      assert.ok(await taskHeading.evaluate(button => button === document.activeElement), "Tab proceeds from the last project to tasks");
      assert.ok(await fullyInCatalog(taskHeading), "the task heading is visible as keyboard focus moves into it");
      const lastTask = page.locator("#sidebar-task-list .sidebar__conv-select").last();
      await lastTask.focus();
      assert.ok(await fullyInCatalog(lastTask), "focus reveals the last task through the shared scroller");
      await page.keyboard.press("Escape");
      await page.locator("#sidebar-task-list[data-catalog-preview]").waitFor();
      await page.locator("#sidebar-project-list:not([data-catalog-preview])").waitFor();
      assert.ok(await more("sidebar-task-list").evaluate(button => button === document.activeElement));
      await closeMore("sidebar-project-list");
      for (const [id, heading] of [["sidebar-project-list", "项目列表"], ["sidebar-task-list", "任务列表"]]) {
        const toggle = page.getByRole("button", { name: heading, exact: true });
        await toggle.click();
        await page.locator(`#${id}`).waitFor({ state: "hidden" });
        await toggle.click();
        await page.locator(`#${id}[data-catalog-preview]`).waitFor();
      }
    }
  }

  await page.setViewportSize({ width: 1024, height: 1160 });
  await page.goto("http://127.0.0.1:1439/__ui-review?surface=home&platform=mac&windowChrome=1&sidebarCatalog=fits");
  const tasks = page.locator("#sidebar-task-list .sidebar__conv");
  await ready();
  const fits = await snapshot();
  assert.equal(await tasks.count(), 8, "the task section should render all eight tasks");
  assert.equal(fits.tasks.clientHeight, fits.tasks.scrollHeight, "all eight rows fit when the catalog has room");
  assert.equal(await more("sidebar-task-list").isVisible(), false);
  const lastTask = await tasks.last().boundingBox();
  assert.ok(lastTask.y + lastTask.height <= fits.taskListRect.bottom, "the last task should be fully visible");
  layouts++;

  await page.setViewportSize({ width: 1024, height: 600 });
  await page.goto("http://127.0.0.1:1439/__ui-review?surface=sidebar-scroll&variant=both");
  await ready();
  const compact = await snapshot();
  assert.ok(compact.projectHeader.bottom <= compact.content.bottom + 1, "project heading should remain visible at compact window height");
  assert.ok(compact.tasks.clientHeight > 20 && compact.projects.clientHeight > 20, "both compact previews retain at least one row");

  for (const height of [600, 832]) {
    await page.setViewportSize({width:1024,height});
    await page.goto("http://127.0.0.1:1439/__ui-review?surface=sidebar-scroll&variant=both&groups=18&projectSessions=1");
    await ready();
    await validateHeadings(18, 54);
    for (const id of ["sidebar-task-list", "sidebar-project-list"]) {
      const disclosure = more(id);
      const layout = await disclosure.evaluate(button => {
        const list = document.getElementById(button.getAttribute("aria-controls"));
        return {
          belowList: button.previousElementSibling === list
            && button.getBoundingClientRect().top >= list.getBoundingClientRect().bottom,
          remaining: list.querySelectorAll(":scope > .sidebar__catalog-rows > [inert]").length,
        };
      });
      assert.ok(layout.belowList && layout.remaining > 0, `${id}: disclosure stays below its preview at height ${height}`);
      assert.equal(await disclosure.textContent(), `查看更多（${layout.remaining}）`);
    }
    assert.equal(await page.getByRole("region", { name: "最近专家团" }).count(), 0);
    const before = await snapshot();
    for (const [id, list] of [["sidebar-task-list", before.tasks], ["sidebar-project-list", before.projects]]) {
      const row = await page.locator(`#${id} .sidebar__catalog-rows > :first-child`).boundingBox();
      assert.ok(row && list.clientHeight >= row.height, `${id} must retain a full row at height ${height}: ${JSON.stringify(before)}`);
    }
    assert.ok(before.projectHeader.bottom <= before.content.bottom + 1, "project heading must remain inside the sidebar");
    if (await catalog.evaluate(element => element.scrollHeight > element.clientHeight + 1)) {
      await page.locator("#sidebar-task-list").hover();
      await page.mouse.wheel(0, 200);
      await page.waitForFunction(() => document.querySelector(".sidebar__content").scrollTop > 0);
      await catalog.evaluate(element => { element.scrollTop = 0; });
    }
    await openMore("sidebar-task-list");
    const project = page.locator('[data-catalog-project="sidebar-project-0"]');
    const projectName = project.getByRole("button", { name: /^项目 01/ });
    const projectDisclosure = project.locator(".sidebar__node-disclosure");
    assert.equal(await projectDisclosure.getAttribute("aria-expanded"), "true");
    await projectDisclosure.focus();
    await page.keyboard.press("Enter");
    assert.equal(await projectDisclosure.getAttribute("aria-expanded"), "false");
    await page.keyboard.press("Enter");
    assert.equal(await projectDisclosure.getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator("#sidebar-task-list").getAttribute("data-catalog-preview"), null);
    assert.equal(await page.locator("#sidebar-project-list .sidebar__children .sidebar__conv").count(), 14);
    assert.equal(await project.locator(".sidebar__children").evaluate(element => getComputedStyle(element).overflowY), "visible");
    assert.ok(await projectDisclosure.evaluate(button => {
      const box = button.getBoundingClientRect();
      return button === document.activeElement && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }), "Opening conversations keeps the disclosure visible");
    await page.keyboard.press("Tab");
    assert.ok(await projectName.evaluate(button => button === document.activeElement));
    await page.keyboard.press("Tab");
    assert.ok(await project.getByRole("button", { name: /中新建任务$/ }).evaluate(button => button === document.activeElement));
    await page.keyboard.press("Tab");
    assert.match(await page.locator(":focus").getAttribute("aria-label"), /^项目会话 1\b/);
    const lastChild = project.locator(".sidebar__children .sidebar__conv-select").last();
    await lastChild.focus();
    assert.ok(await fullyInCatalog(lastChild), "the last project conversation is reachable through the shared scroller");
    if (height === 600) {
      assert.ok(await projectName.evaluate(button => {
        const viewport = button.closest(".sidebar__content").getBoundingClientRect();
        return button.getBoundingClientRect().bottom <= viewport.top;
      }), "the project name scrolls out of view as its conversations pass through the short sidebar");
    }
    assert.equal(await page.getByRole("button", { name: "项目列表", exact: true }).innerText(), "项目 (18)");
    await page.screenshot({path:join(output,`sidebar-project-children-${height}.png`)});
    await projectDisclosure.click();
    assert.ok(await projectDisclosure.evaluate(button => {
      const box = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }), "Collapsing a scrolled project returns to its heading");
    await project.locator(".sidebar__children").waitFor({ state: "hidden" });
    layouts++;
  }

  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto(`http://127.0.0.1:1439/__ui-review?surface=sidebar-scroll&variant=short&groups=1&theme=${theme}`);
    await ready();
    await validateHeadings(2, 2);
    assert.equal(await page.locator(".sidebar__catalog-more").count(), 0, "lists that fit need no disclosure");
    await page.locator(".sidebar").screenshot({ path: join(output, `sidebar-short-chats-${theme}.png`) });
    layouts++;
  }

  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto("http://127.0.0.1:1439/__ui-review?surface=sidebar-scroll&variant=short");
  await page.getByRole("button", { name: "筛选任务" }).click();
  const filterVisible = await page.locator("#sidebar-task-filter-menu").evaluate((menu) => {
    const box = menu.getBoundingClientRect();
    const element = document.elementFromPoint(box.left + box.width / 2, box.top + 12);
    return element !== null && menu.contains(element);
  });
  assert.ok(filterVisible, "task filter popover should remain on top of the sidebar catalog");
  return layouts;
}
