import { invoke } from "@tauri-apps/api/core";

const EDIT_ITEMS = [
  ["cut", "剪切"],
  ["copy", "复制"],
  ["paste", "粘贴"],
  ["selectAll", "全选"],
] as const;
const VIEWPORT_MARGIN = 8;
export type TextEditAction = (typeof EDIT_ITEMS)[number][0];

let dismissMenu: ((restoreFocus?: boolean) => void) | undefined;

export function closeTextInputMenu() {
  dismissMenu?.();
}

export function showTextInputMenu(
  target: HTMLInputElement | HTMLTextAreaElement,
  x: number,
  y: number,
  actions: Record<TextEditAction, boolean>,
  keyboard: boolean,
) {
  const doc = target.ownerDocument;
  const win = doc.defaultView!;
  const menu = doc.createElement("div");
  menu.className = "context-menu context-menu--text-input";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "编辑文本");
  menu.tabIndex = -1;

  const listeners = new AbortController();
  const { signal } = listeners;
  const close = (restoreFocus = false) => {
    listeners.abort();
    menu.remove();
    dismissMenu = undefined;
    if (restoreFocus && target.isConnected) target.focus({ preventScroll: true });
  };
  dismissMenu = close;

  const enabled: HTMLButtonElement[] = [];
  for (const [action, label] of EDIT_ITEMS) {
    if (action === "selectAll") {
      const divider = doc.createElement("div");
      divider.className = "context-menu__divider";
      divider.setAttribute("role", "separator");
      menu.append(divider);
    }
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "context-menu__item";
    button.setAttribute("role", "menuitem");
    button.textContent = label;
    button.tabIndex = -1;
    button.disabled = !actions[action];
    if (!button.disabled) enabled.push(button);
    button.addEventListener("click", event => {
      event.stopPropagation();
      close(true);
      if (doc.activeElement !== target || target.matches(":disabled") ||
          (target.readOnly && (action === "cut" || action === "paste"))) return;
      // Use the WebKit editing action so paste reaches the editor with its
      // original clipboard items and still participates in native undo.
      void invoke("desktop_apply_text_input_edit", { action }).catch(error => {
        console.warn("执行输入框编辑操作失败", error);
      });
    });
    menu.append(button);
  }

  menu.addEventListener("keydown", event => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      close(true);
      return;
    }
    if (enabled.length === 0 || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const current = enabled.findIndex(button => button === doc.activeElement);
    const last = enabled.length - 1;
    let next = 0;
    if (event.key === "End") next = last;
    else if (event.key === "ArrowUp") next = current > 0 ? current - 1 : last;
    else if (event.key === "ArrowDown") next = current < last ? current + 1 : 0;
    enabled[next].focus();
  });

  // Keep the menu inside an active dialog's focus scope. The top layer
  // lets it extend past dialog panels with clipped or animated contents.
  const modal = target.closest('[aria-modal="true"]');
  (modal ?? doc.body).append(menu);
  if (typeof menu.showPopover === "function") {
    menu.setAttribute("popover", "manual");
    menu.showPopover();
  }
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(VIEWPORT_MARGIN, Math.min(x, win.innerWidth - width - VIEWPORT_MARGIN))}px`;
  menu.style.top = `${Math.max(VIEWPORT_MARGIN, Math.min(y, win.innerHeight - height - VIEWPORT_MARGIN))}px`;
  (keyboard ? enabled[0] ?? menu : menu).focus({ preventScroll: true });

  const closeOutside = (event: Event) => {
    if (!menu.contains(event.target as Node)) close();
  };
  doc.addEventListener("pointerdown", closeOutside, { capture: true, signal });
  doc.addEventListener("focusin", closeOutside, { signal });
  win.addEventListener("blur", () => close(true), { signal });
  win.addEventListener("resize", () => close(true), { signal });
}
