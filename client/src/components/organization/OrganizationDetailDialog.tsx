import { X } from "lucide-react";
import type { ReactNode } from "react";
import { IconButton } from "../Button";
import { useModalFocus } from "@/lib/use-modal-focus";

export function OrganizationDetailDialog({ label, title, icon, summary, footer, closeLabel = `关闭${label}`, role = "dialog", compact = false, busy = false, onClose, fallbackFocus, children }: {
  label: string;
  title: string;
  icon: ReactNode;
  summary?: ReactNode;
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
  return <div ref={ref} tabIndex={-1} className="org-document-modal org-detail-overlay" role={role}
    aria-modal="true" aria-label={label} aria-busy={busy} onClick={event => {
      if (event.target === event.currentTarget) close();
    }}>
    <section className={compact ? "org-detail-panel org-detail-panel--compact" : "org-detail-panel"}>
      <header>
        <div className="org-detail-panel__top">{icon}
          <IconButton label={closeLabel} data-modal-initial-focus disabled={busy} onClick={close}><X size={18} /></IconButton>
        </div>
      </header>
      <div className="org-detail-panel__body" tabIndex={0} role="region" aria-label={`${label}内容`}>
        <h3>{title}</h3>
        {summary && <div className="org-detail-panel__summary">{summary}</div>}
        {children}
      </div>
      {footer && <footer>{footer}</footer>}
    </section>
  </div>;
}
