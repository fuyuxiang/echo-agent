import { useSyncExternalStore } from "react";

function readDevicePixelRatio(): number {
  return typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
    ? window.devicePixelRatio : 1;
}

// A workbench and all its visible canvases share one resolution query.
// Re-arm it after each change, including transitions back to a previous screen.
const listeners = new Set<() => void>();
let resolution: MediaQueryList | undefined;
let watchedRatio = 1;
let fallback: number | undefined;

function watchResolution() {
  resolution?.removeEventListener?.("change", refresh);
  watchedRatio = readDevicePixelRatio();
  resolution = window.matchMedia?.(`(resolution: ${watchedRatio}dppx)`);
  resolution?.addEventListener?.("change", refresh);
}

function refresh() {
  if (!listeners.size || watchedRatio === readDevicePixelRatio()) return;
  watchResolution();
  listeners.forEach(notify => notify());
}

// Some WebViews change DPR without dispatching either media or resize events.
// One check per second while visible reads only DPR and never forces layout.
function updateVisibility() {
  window.clearInterval(fallback);
  if (document.hidden || !listeners.size) return;
  refresh();
  fallback = window.setInterval(refresh, 1000);
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    watchResolution();
    window.addEventListener("resize", refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", updateVisibility);
    updateVisibility();
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size) return;
    resolution?.removeEventListener?.("change", refresh);
    resolution = undefined;
    window.removeEventListener("resize", refresh);
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", updateVisibility);
    window.clearInterval(fallback);
    fallback = undefined;
  };
}

const ignoreChanges = () => () => {};
const unitScale = () => 1;
export function useDevicePixelRatio(enabled = true): number {
  return useSyncExternalStore(enabled ? subscribe : ignoreChanges, enabled ? readDevicePixelRatio : unitScale, unitScale);
}
