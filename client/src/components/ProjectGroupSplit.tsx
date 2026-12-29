import { useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type CSSProperties, type RefObject } from "react";
import { GripVertical } from "lucide-react";
import { clamp, readStoredDimension, startPanelResize, writeStoredDimension } from "@/lib/panel-resize";
import { MAIN_CONTENT_MIN_WIDTH } from "@/lib/sidebar-layout";
import { useElementSize } from "@/lib/use-element-size";

const WIDTH_KEY = "project-group-width";
const DEFAULT_WIDTH = 444;
const MIN_WIDTH = 340;

/** The project grid and task conversation share one width preference. */
export function ProjectGroupSplit({ enabled, rootRef, children, ...props }: ComponentPropsWithoutRef<"div"> & {
  enabled: boolean; rootRef?: RefObject<HTMLDivElement>;
}) {
  const localRef = useRef<HTMLDivElement>(null);
  const root = rootRef ?? localRef;
  const available = useElementSize(root, "width", enabled) || window.innerWidth;
  const maximum = Math.max(MIN_WIDTH, Math.floor(available) - MAIN_CONTENT_MIN_WIDTH);
  const [preferred, setPreferred] = useState(() => readStoredDimension(WIDTH_KEY, DEFAULT_WIDTH, MIN_WIDTH, Infinity));
  const [preview, setPreview] = useState<number | null>(null);
  const cancel = useRef<(() => void) | null>(null);
  const width = clamp(preview ?? preferred, MIN_WIDTH, maximum);
  useLayoutEffect(() => () => cancel.current?.(), [enabled, maximum]);
  const commit = (next: number) => {
    const value = Math.round(next);
    setPreferred(value);
    writeStoredDimension(WIDTH_KEY, value);
  };

  return <div {...props} ref={root} style={enabled ? { "--project-group-width": `${width}px` } as CSSProperties : undefined}>
    {children}
    {enabled && <div role="separator" tabIndex={0} aria-orientation="vertical" aria-label="调整项目群宽度"
      aria-valuemin={MIN_WIDTH} aria-valuemax={maximum} aria-valuenow={Math.round(width)}
      data-tip="拖动调整项目群宽度，双击恢复默认" data-tip-disabled={preview !== null ? "" : undefined}
      data-tip-focus="← → 调整宽度，Home 恢复默认，End 调至最宽"
      className="project-group-resize" data-resizing={preview !== null || undefined}
      onPointerDown={event => {
        if (cancel.current) return;
        cancel.current = startPanelResize(event, width, MIN_WIDTH, maximum, -1, setPreview,
          next => { if (next !== width) commit(next); },
          () => { cancel.current = null; setPreview(null); });
      }}
      onDoubleClick={() => commit(DEFAULT_WIDTH)}
      onKeyDown={event => {
        if (cancel.current || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key === "Home") commit(DEFAULT_WIDTH);
        else if (event.key === "End") commit(maximum);
        else if (event.key === "ArrowLeft") commit(Math.min(width + 20, maximum));
        else if (event.key === "ArrowRight") commit(Math.max(width - 20, MIN_WIDTH));
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}>
      <GripVertical size={14} strokeWidth={2.5} aria-hidden="true" />
    </div>}
  </div>;
}
