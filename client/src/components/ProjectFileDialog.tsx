import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { FolderOpen, X } from "lucide-react";
import { useModalFocus } from "@/lib/use-modal-focus";
import { IconButton } from "./Button";
import "@/styles/project-file-dialog.css";

export function ProjectFileDialog({ title, project, onClose, children, compact, footer, busy, className = "" }: {
  title: string; project?: string; onClose: () => void; children: ReactNode; compact?: boolean;
  footer?: ReactNode; busy?: boolean; className?: string;
}) {
  const close = () => { if (!busy) onClose(); };
  const ref = useModalFocus<HTMLDivElement>(true, close);
  return createPortal(<div className="modal-overlay project-file-overlay" onClick={e => {
    e.stopPropagation();
    if (e.target === e.currentTarget) close();
  }}>
    <div ref={ref} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}
      className={"project-file-dialog " + className} data-compact={compact || undefined}>
      <header><h2>{title}</h2>
        {project && <span title={project}><FolderOpen size={15}/>{project}</span>}
        <IconButton label={"关闭" + title} disabled={busy} onClick={close}><X size={18}/></IconButton>
      </header>
      {children}
      {footer && <footer>{footer}</footer>}
    </div>
  </div>, document.body);
}
