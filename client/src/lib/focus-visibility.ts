let pointerTarget: HTMLElement | null = null;

/** Safari may leave body active after a pointer click on a button. Remember
 * that invoker so closing a dialog can still restore a useful focus target. */
export function getFocusReturnTarget(): HTMLElement | null {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) return active;
  return document.documentElement.dataset.inputModality === "pointer"
    && pointerTarget?.isConnected && !pointerTarget.matches(":disabled")
    && !pointerTarget.closest("[hidden], [inert]") ? pointerTarget : null;
}

/** Track real input intent independently of each WebView's :focus-visible
 * heuristics. Moving focus into a menu/dialog must not imply keyboard input. */
export function installFocusVisibility(): () => void {
  const root = document.documentElement;
  const previous = root.getAttribute("data-input-modality");
  const setModality = (value: "keyboard" | "pointer") => {
    if (root.dataset.inputModality !== value) root.dataset.inputModality = value;
  };
  // Preserve visible focus for assistive technology and programmatic navigation
  // until an actual pointer interaction establishes a different intent.
  setModality("keyboard");
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229
      || ["Shift", "Control", "Alt", "Meta", "CapsLock", "Unidentified"].includes(event.key)) return;
    setModality("keyboard");
  };
  const onPointerDown = (event: PointerEvent) => {
    // Modal dismissal also dispatches a plain Event("pointerdown"). It must
    // not change the intent of the keyboard action that opened the modal.
    if (!event.pointerType) return;
    setModality("pointer");
    const target = event.target instanceof Element ? event.target : null;
    pointerTarget = target?.closest<HTMLElement>("button, a[href], input, select, textarea, summary, [tabindex]")
      ?? target?.closest("label")?.control ?? null;
  };
  window.addEventListener("keydown", onKeyDown, true);
  // Supported desktop WebViews emit pointerdown for mouse, touch and pen.
  // Listening to mousedown too would mistake modal dismissal for user input.
  window.addEventListener("pointerdown", onPointerDown, true);
  return () => {
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("pointerdown", onPointerDown, true);
    pointerTarget = null;
    if (previous === null) root.removeAttribute("data-input-modality");
    else root.setAttribute("data-input-modality", previous);
  };
}
