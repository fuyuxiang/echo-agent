import { isWindows } from "./platform";

// Wry forwards AppKit and GTK logical points unchanged. WebView2 reports
// physical pixels. Both composers must hit-test the same CSS coordinates.
export function nativeDropTarget({ x, y }: { x: number; y: number }) {
  const scale = isWindows() ? window.devicePixelRatio : 1;
  return document.elementFromPoint?.(x / scale, y / scale);
}

/** 取后缀(小写,含点)。无后缀返回空串。 */
export function extOf(path: string): string {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot).toLowerCase() : "";
}

/** 取文件名(去目录)。 */
export function basenameOf(path: string): string {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return slash >= 0 ? path.slice(slash + 1) : path;
}
