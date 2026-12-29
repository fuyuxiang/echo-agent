export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function readStoredDimension(
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw == null) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clamp(parsed, min, max) : fallback;
  } catch {
    return fallback;
  }
}

export function writeStoredDimension(key: string, value: number): void {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // localStorage 被禁用不影响当前会话内的面板使用。
  }
}

/** Preview is transient; only a matching pointer release commits a preference. */
export function startPanelResize(
  event: React.PointerEvent<HTMLDivElement>, currentWidth: number,
  minimum: number, maximum: number, direction: number,
  preview: (width: number) => void, commit: (width: number) => void, done: () => void,
): (() => void) | null {
  if (event.button !== 0 || event.isPrimary === false) return null;
  event.preventDefault();
  const handle = event.currentTarget, pointerId = event.pointerId, startX = event.clientX;
  const widthAt = (x: number) => clamp(currentWidth + direction * (x - startX), minimum, maximum);
  let finished = false;
  const finish = (next?: PointerEvent) => {
    if (finished || next && next.pointerId !== pointerId) return;
    finished = true;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", finish);
    window.removeEventListener("pointercancel", finish);
    window.removeEventListener("blur", cancel);
    window.removeEventListener("resize", cancel);
    window.removeEventListener("keydown", key, true);
    handle.removeEventListener("lostpointercapture", finish);
    if (next?.type === "pointerup") commit(widthAt(next.clientX));
    done();
    if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
  };
  const cancel = () => finish();
  const move = (next: PointerEvent) => {
    if (next.pointerId !== pointerId) return;
    if (next.buttons === 0) { cancel(); return; }
    preview(widthAt(next.clientX));
  };
  const key = (next: KeyboardEvent) => {
    if (next.key !== "Escape") return;
    next.preventDefault(); next.stopPropagation(); cancel();
  };
  preview(currentWidth);
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", finish);
  window.addEventListener("pointercancel", finish);
  window.addEventListener("blur", cancel);
  window.addEventListener("resize", cancel);
  window.addEventListener("keydown", key, true);
  handle.addEventListener("lostpointercapture", finish);
  try { handle.setPointerCapture(pointerId); } catch { /* Window listeners support older WebViews. */ }
  return cancel;
}
