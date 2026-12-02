import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installDesktopContextMenu } from "../desktop-context-menu";

const { invoke, platform } = vi.hoisted(() => ({ invoke: vi.fn(), platform: { macOS: false } }));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../platform", () => ({ get IS_MACOS() { return platform.macOS; } }));

describe("desktop context menu", () => {
  let uninstall: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    invoke.mockResolvedValue(undefined);
    uninstall = installDesktopContextMenu();
  });

  afterEach(() => {
    uninstall();
    platform.macOS = false;
    document.getSelection()?.removeAllRanges();
    document.body.replaceChildren();
  });

  function openMenu(target: Element, clientX = 100, clientY = 100): boolean {
    return target.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, button: 2, clientX, clientY,
    }));
  }

  it("suppresses the native menu on the background and non-text controls", () => {
    document.body.innerHTML = '<main><button>操作</button><input type="checkbox"></main>';
    for (const target of document.body.querySelectorAll("*")) {
      expect(openMenu(target)).toBe(false);
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", "", 0, 0, false, false, false],
    ["unselected", "草稿", 1, 1, false, false, true],
    ["selected", "草稿", 0, 1, false, true, true],
    ["read only", "草稿", 0, 1, true, true, true],
  ])("passes the current editing state to the native menu for a %s field", async (
    _state, value, start, end, readOnly, canCopy, canSelectAll,
  ) => {
    const composer = document.createElement("textarea");
    composer.value = value;
    composer.readOnly = readOnly;
    document.body.append(composer);
    composer.setSelectionRange(start, end);

    expect(openMenu(composer)).toBe(false);
    expect(document.activeElement).toBe(composer);
    expect(invoke).toHaveBeenCalledWith("desktop_open_text_input_menu", {
      x: 100,
      y: 100,
      actions: { cut: canCopy && !readOnly, copy: canCopy, paste: !readOnly, selectAll: canSelectAll },
    });
    await Promise.resolve();
  });

  it("skips the popup when another element takes focus before it opens", () => {
    document.body.innerHTML = '<input type="search"><input disabled><button>其他操作</button>';
    const [search, disabled, other] = Array.from(document.body.children) as HTMLElement[];
    expect(openMenu(disabled)).toBe(false);
    expect(invoke).not.toHaveBeenCalled();

    search.addEventListener("focus", () => other.focus(), { once: true });
    expect(openMenu(search)).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("shows the current selection in the macOS menu and restores the editor before invoking paste", () => {
    platform.macOS = true;
    document.body.innerHTML = '<textarea>草稿</textarea>';
    const editor = document.querySelector("textarea")!;
    editor.setSelectionRange(0, 1);
    expect(openMenu(editor)).toBe(false);
    const menu = document.querySelector('[role="menu"]')!;
    expect(menu).toHaveAttribute("aria-label", "编辑文本");
    expect(invoke).not.toHaveBeenCalled();
    const items = Array.from(menu.querySelectorAll("button"));
    expect(items.map(item => [item.textContent, item.disabled])).toEqual([
      ["剪切", false], ["复制", false], ["粘贴", false], ["全选", false],
    ]);
    invoke.mockImplementationOnce(() => {
      expect(document.activeElement).toBe(editor);
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([0, 1]);
      return Promise.resolve();
    });
    items[2].click();
    expect(menu.isConnected).toBe(false);
    expect(invoke).toHaveBeenCalledWith("desktop_apply_text_input_edit", { action: "paste" });
  });

  it("opens from the keyboard, skips disabled actions, and returns focus on Escape", () => {
    platform.macOS = true;
    uninstall();
    uninstall = installDesktopContextMenu();
    document.body.innerHTML = '<textarea></textarea>';
    const editor = document.querySelector("textarea")!;
    editor.focus();
    editor.dispatchEvent(new KeyboardEvent("keydown", {
      key: "F10", shiftKey: true, bubbles: true, cancelable: true,
    }));
    const menu = document.querySelector('[role="menu"]')!;
    expect(document.activeElement).toHaveTextContent("粘贴");
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", {
      key: "ArrowDown", bubbles: true, cancelable: true,
    }));
    expect(document.activeElement).toHaveTextContent("粘贴");
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true,
    }));
    expect(menu.isConnected).toBe(false);
    expect(document.activeElement).toBe(editor);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps the native menu over selected text and suppresses it in nearby blank space", () => {
    document.body.innerHTML = "<main><p>可复制内容</p><div></div></main>";
    const message = document.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(message);
    Object.defineProperty(range, "getClientRects", { value: () => [new DOMRect(20, 20, 80, 16)] });
    document.getSelection()!.addRange(range);

    expect(openMenu(message, 40, 28)).toBe(true);
    expect(openMenu(message, 140, 28)).toBe(false);
    expect(openMenu(document.querySelector("div")!, 140, 40)).toBe(false);
  });
});
