import { afterEach, describe, expect, it } from "vitest";
import { isGlobalShortcutBlocked } from "../keyboard-scope";

afterEach(() => {
  document.body.replaceChildren();
});

describe("isGlobalShortcutBlocked", () => {
  it("打开 dialog 时屏蔽全局快捷键", () => {
    expect(isGlobalShortcutBlocked()).toBe(false);
    const dialog = document.createElement("section");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    expect(isGlobalShortcutBlocked()).toBe(true);
  });

  it("危险确认 alertdialog 存在时同样屏蔽全局快捷键", () => {
    const dialog = document.createElement("section");
    dialog.setAttribute("role", "alertdialog");
    document.body.appendChild(dialog);
    expect(isGlobalShortcutBlocked()).toBe(true);
  });

  it("成果与进度菜单保留挂载时，只有展开期间拦截快捷键", () => {
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    menu.hidden = true;
    document.body.append(menu);
    expect(isGlobalShortcutBlocked()).toBe(false);
    menu.hidden = false;
    expect(isGlobalShortcutBlocked()).toBe(true);
    menu.hidden = true;
    expect(isGlobalShortcutBlocked()).toBe(false);
  });

  it.each(["hidden", "inert", 'aria-hidden="true"', 'style="display:none"', 'style="visibility:hidden"'])(
    "忽略 %s 容器里的弹窗，同时检查其他弹出的菜单", attribute => {
      document.body.innerHTML = `<section ${attribute}><div role="dialog"></div></section>`;
      expect(isGlobalShortcutBlocked()).toBe(false);
      const menu = document.createElement("div");
      menu.className = "context-menu";
      document.body.append(menu);
      expect(isGlobalShortcutBlocked()).toBe(true);
    },
  );
});
