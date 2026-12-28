import { InlineButton } from "@/components/Button";
import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, Paperclip, X } from "lucide-react";
import { attachmentBasename, isImageAttachment } from "@/lib/user-message";
import { attachmentSizeLabel } from "@/lib/attachment-preview";
import { AttachmentVisual } from "./AttachmentVisual";

const AttachmentPreview = lazy(() => import("./AttachmentPreview").then(module => ({ default: module.AttachmentPreview })));

/** One attachment interaction for drafts, history, and edit/resend. Full file
 * reads happen only inside the preview; adding a file never steals focus. */
export function AttachmentList({ paths, cwd, variant = "composer", sizes, onRemove }: {
  paths: string[]; cwd?: string; variant?: "composer" | "message";
  sizes?: ReadonlyMap<string, number>; onRemove?: (path: string) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const trigger = useRef<HTMLElement | null>(null);
  const draft = variant === "composer";
  const layoutKey = paths.length > 2 ? paths.join("\u0000") : "";
  const measureOverflow = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const style = getComputedStyle(list);
    const gap = parseFloat(style.columnGap) || 0;
    const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const items = Array.from(list.children) as HTMLElement[];
    // Chip widths are independent of wrap mode, so this stays accurate while expanded.
    const contentWidth = items.reduce((total, item) => total + item.getBoundingClientRect().width, 0)
      + Math.max(0, items.length - 1) * gap;
    const available = list.clientWidth - padding;
    setOverflows(available > 0 && contentWidth > available + 0.5);
  }, []);
  useLayoutEffect(() => {
    if (!draft) return;
    measureOverflow();
  }, [draft, layoutKey, measureOverflow]);
  useEffect(() => {
    const list = listRef.current;
    if (!draft || !list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measureOverflow);
    observer.observe(list);
    for (const item of Array.from(list.children)) observer.observe(item);
    return () => observer.disconnect();
  }, [draft, layoutKey, measureOverflow]);
  useEffect(() => {
    if ((!draft || !overflows) && expanded) setExpanded(false);
  }, [draft, overflows, expanded]);
  // A removed/replaced file must not revive its preview if it is added later.
  if (selected && !paths.includes(selected)) setSelected(null);
  if (!paths.length) {
    if (expanded) setExpanded(false);
    return null;
  }
  return <>
    {draft && paths.length > 2 && overflows && <InlineButton type="button" className="composer-attachments__toggle"
      aria-controls={listId} aria-expanded={expanded}
      data-tip={expanded ? "收起为一行" : `展开全部 ${paths.length} 个附件`}
      onClick={() => setExpanded(value => !value)}>
      <Paperclip size={14} aria-hidden="true" />附件 {paths.length}<ChevronDown size={14} aria-hidden="true" />
    </InlineButton>}
    <div ref={listRef} id={listId} className={draft ? `composer-attachments${expanded ? " composer-attachments--expanded" : ""}` : "msg__attachments"}
      role="list" aria-label={draft ? "待发送附件" : "附件"}>
      {paths.map(path => {
        const name = attachmentBasename(path);
        const image = isImageAttachment(path);
        const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toUpperCase() : "FILE";
        const size = attachmentSizeLabel(sizes?.get(path));
        return <div key={path} role="listitem" className={draft ? `composer-attachments__item${image ? " composer-attachments__item--image" : ""}` : "msg__attachment-item"}>
          <InlineButton type="button" className={draft ? `composer-attachments__preview${image ? " composer-attachments__preview--image" : ""}` : `msg__attachment${image ? " msg__attachment--image" : ""}`}
            title={`预览 ${name}`} aria-label={`${draft ? "预览" : "打开"}附件 ${name}`} aria-haspopup="dialog"
            onClick={event => { event.stopPropagation(); trigger.current = event.currentTarget; setSelected(path); }}>
            <AttachmentVisual path={path} showStatus={draft} />
            <span className={draft ? "composer-attachments__copy" : "msg__attachment-copy"}>
              <span className={draft ? "composer-attachments__name" : "msg__attachment-name"}>{name}</span>
              <span className={draft ? "composer-attachments__type" : "msg__attachment-type"}>{extension} {image ? "图片" : "文件"}{size ? ` · ${size}` : ""}</span>
            </span>
          </InlineButton>
          {onRemove && <InlineButton type="button" className="composer-attachments__remove" aria-label="移除附件" aria-description={name} title={`移除 ${name}`}
            onClick={event => {
              event.stopPropagation();
              const item = event.currentTarget.parentElement;
              const neighbor = item?.nextElementSibling ?? item?.previousElementSibling;
              neighbor?.querySelector<HTMLButtonElement>("button")?.focus();
              onRemove(path);
            }}><X size={13} /></InlineButton>}
        </div>;
      })}
    </div>
    {selected && paths.includes(selected) && <Suspense fallback={null}>
      <AttachmentPreview paths={paths} path={selected} cwd={cwd} onSelect={setSelected} onClose={() => setSelected(null)} returnFocus={trigger.current} />
    </Suspense>}
  </>;
}
