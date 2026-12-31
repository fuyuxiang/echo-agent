import { createPortal } from "react-dom";
import { InlineButton } from "@/components/Button";
import { useEffect, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft, X } from "lucide-react";
import { useModalFocus } from "@/lib/use-modal-focus";
import type { TeamProjectOperation } from "@/lib/team-project-client";
import type { ProjectResource } from "./ProjectResourcePreview";

export type ProjectPanel =
  | { type: "overview" | "activity" | "progress" | "materials" }
  | { type: "group"; view: "members" | "experts" | "settings"; personId?: string }
  | { type: "person"; id: string }
  | { type: "task"; id: string }
  | { type: "resource"; value: ProjectResource; localDiscussion?: boolean; organization?: TeamProjectOperation };

export function useProjectDrawer(root: RefObject<HTMLDivElement>) {
  const [narrow, setNarrow] = useState(window.innerWidth < 900);
  useLayoutEffect(() => {
    if (!root.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) setNarrow(entry.contentRect.width < Math.max(880, 54 * parseFloat(getComputedStyle(document.documentElement).fontSize)));
    });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [root]);
  return narrow;
}

/** Docked context stays keyboard-accessible alongside the conversation. Only the drawer traps focus. */
export function ProjectSidePanel({ title, titleSuffix, drawer, children, onClose, onBack, autoFocus, headerActions, hidden, centered, className = "" }: {
  title: string; drawer: boolean; children: ReactNode; onClose: () => void;
  onBack?: () => void; autoFocus: boolean;
  headerActions?: ReactNode; titleSuffix?: ReactNode; hidden?: boolean; centered?: boolean; className?: string;
}) {
  const ref = useModalFocus<HTMLElement>(drawer && !hidden, onClose, undefined, undefined, target =>
    target instanceof HTMLTextAreaElement && target.matches('.project-conversation textarea[aria-activedescendant]'));
  useEffect(() => {
    if (drawer || !autoFocus) return;
    const previous = document.activeElement;
    const panel = ref.current;
    panel?.querySelector<HTMLButtonElement>(".project-panel-close")?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected &&
          (document.activeElement === document.body || panel?.contains(document.activeElement))) previous.focus({ preventScroll: true });
    };
  }, [drawer, autoFocus, ref]);
  const content = <aside className={`project-side-panel ${className}`} ref={ref} aria-label={title} tabIndex={-1} hidden={hidden}
    role={drawer ? "dialog" : "complementary"} aria-modal={drawer || undefined}
    onKeyDown={event => {
      if (!drawer && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
        event.stopPropagation();
        onClose();
      }
    }}>
    <header className="project-panel-bar">
      {onBack && <InlineButton type="button" className="pd-btn pd-btn--ghost" aria-label="返回上一级" onClick={onBack}><ArrowLeft size={16} /></InlineButton>}
      <h2>{title === "项目上下文" ? "项目详情" : title}{titleSuffix}</h2>
      {headerActions}
      <InlineButton type="button" className="pd-btn pd-btn--ghost project-panel-close" data-modal-initial-focus aria-label={title === "项目上下文" ? "收起项目上下文" : `关闭${title}`} onClick={onClose}><X size={17} /></InlineButton>
    </header>
    <div className="project-panel-content">{children}</div>
  </aside>;
  if (centered) return createPortal(<div className="modal-overlay project-file-overlay project-hub project-centered-panel" onClick={event=>{
    event.stopPropagation();
    if(event.target === event.currentTarget) onClose();
  }}>{content}</div>, document.body);
  return drawer ? <div className="project-panel-overlay" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>{content}</div> : content;
}
