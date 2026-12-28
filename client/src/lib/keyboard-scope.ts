/** Menus and dialogs can stay mounted while closed, including inside a hidden panel. */
export function isVisibleToKeyboard(element: HTMLElement): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  // Computed styles work in jsdom too. Transparent native inputs can still take focus.
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    const style = window.getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  }
  return true;
}

/** Global application shortcuts must not act behind an open dialog or menu. */
export function isGlobalShortcutBlocked(): boolean {
  const surfaces = document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"], [role="menu"], .context-menu');
  return Array.from(surfaces).some(isVisibleToKeyboard);
}
