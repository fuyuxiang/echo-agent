import { InlineButton } from "@/components/Button";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageSquareText, X } from "lucide-react";
import { useAnchoredFloating } from "@/lib/use-anchored-floating";
import { replyQuoteText, type DraftReplyQuote, type ReplyQuote } from "@/lib/user-message";

export function ReplyQuotes({ quotes, onRemove }: {
  quotes: readonly (ReplyQuote | DraftReplyQuote)[];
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
  const hasSideChat = quotes.some(quote => typeof quote !== "string" && quote.source === "sideChat");
  return <div className={`reply-quotes${onRemove ? "" : " reply-quotes--sent"}`} ref={group}>
    <InlineButton type="button" className="reply-quotes__trigger" ref={trigger}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? previewId : undefined}
      onClick={() => setOpen(value => !value)}>
      <MessageSquareText size={14} aria-hidden="true" />
      {quotes.length} {onRemove || hasSideChat ? "条引用" : "个已选文本片段"}
    </InlineButton>
    {onRemove && <InlineButton type="button" className="reply-quotes__remove" aria-label={quotes.length === 1 ? "移除引用" : "移除全部引用"}
      title={quotes.length === 1 ? "移除引用" : "移除全部引用"} onClick={() => { setOpen(false); onRemove(); }}>
      <X size={13} aria-hidden="true" />
    </InlineButton>}
    {open && createPortal(
      <div id={previewId} className="reply-quotes__preview" role="dialog" aria-label="引用内容"
        ref={preview} style={style} tabIndex={-1} onKeyDown={event => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus({ preventScroll: true });
        }}>
        {quotes.map((quote, index) => {
          const id = typeof quote !== "string" && "id" in quote ? quote.id : undefined;
          return <div key={id ?? index} className="reply-quotes__excerpt">
            <div className="reply-quotes__content">
              {hasSideChat && <div className="reply-quotes__source">
                {typeof quote !== "string" && quote.source === "sideChat" ? "来自侧边聊天" : "来自主会话"}
              </div>}
              <blockquote data-selectable-text="">{replyQuoteText(quote)}</blockquote>
            </div>
            {onRemove && id && quotes.length > 1 && <InlineButton type="button" className="reply-quotes__remove"
              aria-label={`移除第 ${index + 1} 条引用`} onClick={() => {
                preview.current?.focus({ preventScroll: true });
                onRemove(id);
              }}>
              <X size={13} aria-hidden="true" />
            </InlineButton>}
          </div>;
        })}
      </div>,
      document.body,
    )}
  </div>;
}
