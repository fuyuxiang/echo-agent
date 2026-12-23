import { useEffect, useState } from "react";

function readDevicePixelRatio(): number {
  return typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
}

/**
 * Track `window.devicePixelRatio` across display scaling and page zoom changes.
 * Moving the window between monitors with different scaling can keep CSS
 * dimensions unchanged, so ResizeObserver alone cannot detect the new ratio.
 */
export function useDevicePixelRatio(): number {
  const [ratio, setRatio] = useState(readDevicePixelRatio);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(`(resolution: ${ratio}dppx)`);
    const update = () => setRatio(readDevicePixelRatio());
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, [ratio]);

  return ratio;
}