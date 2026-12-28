import { MoreHorizontal, type LucideIcon } from "lucide-react";
import { ActionMenuItem, ActionMenu } from "./ActionMenu";

export interface FilePreviewAction {
  label: string;
  icon: LucideIcon;
  disabled?: boolean;
  describedBy?: string;
  onSelect: () => void;
}

export function FilePreviewMenu({ fileKey, actions, layer, variant = "preview" }: {
  fileKey: string;
  actions: readonly FilePreviewAction[];
  layer?: string;
  variant?: "preview" | "delivery";
}) {
  if (actions.length === 0) return null;
  return <ActionMenu label="更多文件操作" menuLabel="文件操作" resetKey={fileKey}
    menuZIndex={layer}
    menuClassName={variant === "preview" ? undefined : "topbar-actions__menu delivery-file-menu"}
    triggerClassName={variant === "delivery" ? "file-preview__more delivery-file__more" : "file-preview__more"}
    trigger={<MoreHorizontal size={18} aria-hidden="true" />}>
    {({ close }) => actions.map(({ label, icon: Icon, disabled, describedBy, onSelect }) =>
      <ActionMenuItem key={label} type="button" role="menuitem" className="topbar-actions__item" disabled={disabled}
        aria-describedby={describedBy}
        onClick={() => { close(true); onSelect(); }}>
        <Icon size={15} aria-hidden="true" />{label}
      </ActionMenuItem>)}
  </ActionMenu>;
}
