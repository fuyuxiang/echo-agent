import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import type { ButtonHTMLAttributes } from "react";
import { useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";

const MENU_ITEM_SELECTOR = ':is([role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]):not(:disabled, [aria-disabled="true"])';

export interface ActionMenuHandle {
  close: (restoreFocus?: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement>;
}
type ActionMenuProps = {
  onBack?: () => void;
  onOpenChange?: (open: boolean) => void;
  label: string;
  menuLabel: string;
  trigger: ReactNode;
  resetKey?: string | null;
  busy?: boolean;
  triggerClassName?: string;
  menuClassName?: string;
  /** Portalled menus opened inside dialogs use the dialog popover layer. */
  menuZIndex?: CSSProperties["zIndex"];
  children: (handle: ActionMenuHandle) => ReactNode;
};

export function ActionMenuItem({ disabled, onClick, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <DropdownMenuItem nativeButton disabled={disabled} closeOnClick={false}
    render={<button type="button" {...props} onClick={disabled ? undefined : onClick} />} />;
}

export function ActionMenu(props: ActionMenuProps) {
  return <Actions key={props.resetKey} {...props} />;
}

function Actions({ label, menuLabel, trigger, busy = false, triggerClassName = "main-topbar__btn",
  menuClassName = "topbar-actions__menu", menuZIndex, children, onOpenChange, onBack }: ActionMenuProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restore = useRef(true);
  const change = (next: boolean) => {
    if (next) restore.current = true;
    setOpen(next);
    onOpenChange?.(next);
  };
  const close = (restoreFocus = false) => {
    restore.current = restoreFocus;
    change(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  };
  return <div className="topbar-actions">
    <DropdownMenu open={open} onOpenChange={change} modal={false} highlightItemOnHover={false}>
      <DropdownMenuTrigger ref={triggerRef} className={triggerClassName} disabled={busy}
        aria-busy={busy} aria-label={label} data-tip={busy ? "正在处理" : label}
        onClick={event => event.stopPropagation()}>
        {trigger}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} layer={menuZIndex}
        className={menuClassName} aria-label={menuLabel} finalFocus={() => restore.current}
        onClick={event => event.stopPropagation()}
        onBlur={event => {
          // A sibling action can take focus programmatically without a Tab or
          // outside press. Dismiss without moving focus back to the trigger.
          const next = event.relatedTarget;
          if (next instanceof HTMLElement && next !== triggerRef.current
            && !event.currentTarget.contains(next) && !next.hasAttribute("data-base-ui-focus-guard")) {
            close(false);
          }
        }}
        onFocus={event => {
          // Pointer opens focus the popup. Keep the same entry point as the
          // desktop toolbar. Base UI owns arrow keys and keyboard opens.
          if (event.target === event.currentTarget && document.documentElement.dataset.inputModality === "pointer") {
            event.currentTarget.querySelector<HTMLElement>(MENU_ITEM_SELECTOR)?.focus({ preventScroll: true });
          }
        }}
        onKeyDown={event => {
          if (event.key === "ArrowLeft" && onBack) { event.preventDefault(); onBack(); }
        }}>
        {children({ close, triggerRef })}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}
