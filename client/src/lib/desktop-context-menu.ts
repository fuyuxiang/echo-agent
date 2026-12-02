import { invoke } from "@tauri-apps/api/core";
import { IS_MACOS } from "./platform";
import { closeTextInputMenu, showTextInputMenu, type TextEditAction } from "./text-input-context-menu";

const textInputTypes = new Set(["text", "search", "email", "url", "tel", "password", "number"]);
type TextField = HTMLInputElement | HTMLTextAreaElement;
let nativeMenuOpen = false;

function isTextField(target: EventTarget | null): target is TextField {
  return (target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLInputElement && textInputTypes.has(target.type))) && !target.matches(":disabled");
}

async function showNativeTextMenu(x: number, y: number, actions: Record<TextEditAction, boolean>) {
  nativeMenuOpen = true;
  try {
    await invoke("desktop_open_text_input_menu", { x, y, actions });
  } catch (error) {
    console.warn("打开输入框编辑菜单失败", error);
  } finally {
    nativeMenuOpen = false;
  }
}

function openTextMenu(target: TextField, x: number, y: number, keyboard: boolean) {
  if (nativeMenuOpen) return;
  closeTextInputMenu();
  target.focus({ preventScroll: true });
  if (target.ownerDocument.activeElement !== target || target.matches(":disabled")) return;
  const hasSelection = target.selectionStart === null
    ? Boolean(target.ownerDocument.queryCommandEnabled?.("copy"))
    : target.selectionStart !== target.selectionEnd;
  const canCopy = hasSelection && !(target instanceof HTMLInputElement && target.type === "password");
  const actions = { cut: canCopy && !target.readOnly, copy: canCopy, paste: !target.readOnly, selectAll: target.value.length > 0 };
  if (IS_MACOS) showTextInputMenu(target, x, y, actions, keyboard);
  else void showNativeTextMenu(x, y, actions);
}

export function handleDesktopContextMenu(event: MouseEvent): void {
  const { target, clientX, clientY } = event;
  if (event.defaultPrevented || !(target instanceof Element)) return;

  if (target instanceof HTMLElement && target.isContentEditable) return;
  if (isTextField(target)) {
    event.preventDefault();
    if (clientX === 0 && clientY === 0) {
      const bounds = target.getBoundingClientRect();
      openTextMenu(target, bounds.left, bounds.bottom, true);
    } else {
      openTextMenu(target, clientX, clientY, false);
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

export function installDesktopContextMenu(): () => void {
  function openFromKeyboard(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || !isTextField(event.target)) return;
    if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
    event.preventDefault();
    const bounds = event.target.getBoundingClientRect();
    openTextMenu(event.target, bounds.left, bounds.bottom, true);
  }

  document.addEventListener("contextmenu", handleDesktopContextMenu);
  if (IS_MACOS) document.addEventListener("keydown", openFromKeyboard, true);
  return () => {
    closeTextInputMenu();
    document.removeEventListener("contextmenu", handleDesktopContextMenu);
    document.removeEventListener("keydown", openFromKeyboard, true);
  };
}
