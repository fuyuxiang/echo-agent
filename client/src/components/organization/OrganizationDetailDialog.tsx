import { X } from "lucide-react";
import type { ReactNode } from "react";
import { IconButton } from "../Button";
import { useModalFocus } from "@/lib/use-modal-focus";

export function OrganizationDetailDialog({ label, title, icon, subtitle, summary, titleAction, panelClassName, footer, closeLabel = `关闭${label}`, role = "dialog", compact = false, busy = false, onClose, fallbackFocus, children }: {
  label: string;
  title: string;
  icon: ReactNode;
  subtitle?: ReactNode;
  summary?: ReactNode;
  titleAction?: ReactNode;
  panelClassName?: string;
  footer?: ReactNode;
  closeLabel?: string;
  role?: "dialog" | "alertdialog";
  compact?: boolean;
  busy?: boolean;
  onClose: () => void;
  fallbackFocus?: () => HTMLElement | null;
  children: ReactNode;
}) {
  const close = () => { if (!busy) onClose(); };
  const ref = useModalFocus<HTMLDivElement>(true, close, undefined, fallbackFocus);
  const heading = titleAction ? <div className="org-detail-panel__heading"><h3>{title}</h3>{titleAction}</div> : <h3>{title}</h3>;
  const description = summary && <div className="org-detail-panel__summary">{summary}</div>;
  return <div ref={ref} tabIndex={-1} className="org-document-modal org-detail-overlay" role={role}
    aria-modal="true" aria-label={label} aria-busy={busy} onClick={event => {
      if (event.target === event.currentTarget) close();
    }}>
    <section className={["org-detail-panel", compact && "org-detail-panel--compact", panelClassName].filter(Boolean).join(" ")}>
      <header>
        <div className="org-detail-panel__top">{icon}
          {subtitle && <div className="org-detail-panel__identity">{heading}{subtitle}</div>}
          <IconButton label={closeLabel} data-modal-initial-focus disabled={busy} onClick={close}><X size={18} /></IconButton>
        </div>
        {subtitle && description}
      </header>
      <div className="org-detail-panel__body" tabIndex={0} role="region" aria-label={`${label}内容`}>
        {!subtitle && <>{heading}{description}</>}
        {children}
      </div>
      {footer && <footer>{footer}</footer>}
    </section>
  </div>;
}
