import { invoke } from "@tauri-apps/api/core";

const textInputTypes = new Set(["text", "search", "email", "url", "tel", "password", "number"]);
let textMenuOpen = false;

async function showTextMenu(target: HTMLInputElement | HTMLTextAreaElement, x: number, y: number) {
  if (textMenuOpen) return;
  textMenuOpen = true;
  try {
    target.focus({ preventScroll: true });
    const doc = target.ownerDocument;
    const hasSelection = target.selectionStart === null
      ? Boolean(doc.queryCommandEnabled?.("copy"))
      : target.selectionStart !== target.selectionEnd;
    const canCopy = hasSelection && !(target instanceof HTMLInputElement && target.type === "password");
    if (doc.activeElement !== target || target.matches(":disabled")) return;
    await invoke("desktop_open_text_input_menu", {
      x, y,
      actions: {
        cut: canCopy && !target.readOnly,
        copy: canCopy,
        paste: !target.readOnly,
        selectAll: target.value.length > 0,
      },
    });
  } catch (error) {
    console.warn("打开输入框编辑菜单失败", error);
  } finally {
    textMenuOpen = false;
  }
}

export function handleDesktopContextMenu(event: MouseEvent): void {
  const { target, clientX, clientY } = event;
  if (event.defaultPrevented || !(target instanceof Element)) return;

  if (target instanceof HTMLElement && target.isContentEditable) return;
  if ((target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLInputElement && textInputTypes.has(target.type))) &&
    !target.matches(":disabled")) {
    event.preventDefault();
    if (clientX === 0 && clientY === 0) {
      const bounds = target.getBoundingClientRect();
      void showTextMenu(target, bounds.left, bounds.bottom);
    } else {
      void showTextMenu(target, clientX, clientY);
    }
    return;
  }

  const selection = target.ownerDocument.getSelection();
  if (selection?.rangeCount && !selection.isCollapsed) {
    const range = selection.getRangeAt(0);
    // A selection elsewhere on the page should not restore the menu on blank space.
    if (range.intersectsNode(target) && ((clientX === 0 && clientY === 0) ||
      Array.from(range.getClientRects()).some(rect => clientX >= rect.left && clientX <= rect.right &&
        clientY >= rect.top && clientY <= rect.bottom))) return;
  }

  event.preventDefault();
}
