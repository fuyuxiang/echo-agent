import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageSquareText, X } from "lucide-react";
import { useAnchoredFloating } from "@/lib/use-anchored-floating";

export function ReplyQuotes({ quotes, onRemove }: {
  quotes: readonly (string | { id: string; text: string })[];
  onRemove?: (id?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const previewId = useId();
  const { style, placement } = useAnchoredFloating(trigger, preview, open, {
    align: onRemove ? "start" : "end", width: 360, maxHeight: 300,
  });
  const positioned = Boolean(placement);

  useLayoutEffect(() => {
    if (open && positioned) preview.current?.focus({ preventScroll: true });
  }, [open, positioned]);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!group.current?.contains(target) && !preview.current?.contains(target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    return () => document.removeEventListener("pointerdown", dismissOutside, true);
  }, [open]);

  if (!quotes.length) return null;
  return <div className={`reply-quotes${onRemove ? "" : " reply-quotes--sent"}`} ref={group}>
    <button type="button" className="reply-quotes__trigger" ref={trigger}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? previewId : undefined}
      onClick={() => setOpen(value => !value)}>
      <MessageSquareText size={14} aria-hidden="true" />
      {quotes.length} {onRemove ? "条引用" : "个已选文本片段"}
    </button>
    {onRemove && <button type="button" className="reply-quotes__remove" aria-label={quotes.length === 1 ? "移除引用" : "移除全部引用"}
      title={quotes.length === 1 ? "移除引用" : "移除全部引用"} onClick={() => { setOpen(false); onRemove(); }}>
      <X size={13} aria-hidden="true" />
    </button>}
    {open && createPortal(
      <div id={previewId} className="reply-quotes__preview" role="dialog" aria-label="引用内容"
        ref={preview} style={style} tabIndex={-1} onKeyDown={event => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus({ preventScroll: true });
        }}>
        {quotes.map((quote, index) => <div key={typeof quote === "string" ? index : quote.id} className="reply-quotes__excerpt">
          <blockquote>{typeof quote === "string" ? quote : quote.text}</blockquote>
          {onRemove && typeof quote !== "string" && quotes.length > 1 && <button type="button" className="reply-quotes__remove"
            aria-label={`移除第 ${index + 1} 条引用`} onClick={() => {
              preview.current?.focus({ preventScroll: true });
              onRemove(quote.id);
            }}>
            <X size={13} aria-hidden="true" />
          </button>}
        </div>)}
      </div>,
      document.body,
    )}
  </div>;
}
