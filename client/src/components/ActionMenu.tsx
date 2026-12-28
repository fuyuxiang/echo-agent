import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import type { ButtonHTMLAttributes } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { InlineButton } from "./Button";
import { createPortal } from "react-dom";

type MenuFocusEdge = "first" | "last";
interface MenuPosition { left: number; top: number; width: number; maxHeight: number; placement: "top" | "bottom" }
const MENU_MARGIN = 8;
const MENU_OFFSET = 6;
const MENU_ESTIMATED_WIDTH = 224;
const MENU_ESTIMATED_HEIGHT = 240;
const MENU_Z_INDEX = "var(--echo-layer-popover)";
const MENU_ITEM_SELECTOR = ':is([role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]):not(:disabled, [aria-disabled="true"])';

export interface ActionMenuHandle {
  close: (restoreFocus?: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement>;
}
type ActionMenuProps = {
  onBack?: () => void;
  contentKey?: string;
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
  /** When supplied, the container controls the menu's layout. */
  portalContainer?: HTMLElement | null;
  /** An interactive view on the same surface. Keep its content mounted while hidden. */
  dialog?: {
    open: boolean;
    label: string;
    className?: string;
    onDismiss: () => void;
    render: (handle: ActionMenuHandle & { back: () => void }) => ReactNode;
  };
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

// The docked view keeps live progress and tab state while hidden. Its existing
// keyboard handling also serves the undocked version of the same surface.
export function SessionProgressMenu({ label, menuLabel, trigger, resetKey, busy = false,
  triggerClassName = "main-topbar__btn", menuClassName = "topbar-actions__menu", menuZIndex = MENU_Z_INDEX,
  children, contentKey, onOpenChange, onBack, portalContainer, dialog,
}: ActionMenuProps) {
  const [menuOpen, setOpen] = useState(false);
  const dialogOpen = dialog?.open ?? false;
  const open = menuOpen || dialogOpen;
  const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null);
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pendingFocusRef = useRef<MenuFocusEdge | null>(null);

  const openChangeRef = useRef(onOpenChange);
  openChangeRef.current = onOpenChange;
  const dismissDialogRef = useRef<(() => void) | undefined>(undefined);
  dismissDialogRef.current = dialogOpen ? dialog?.onDismiss : undefined;

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    dismissDialogRef.current?.();
    openChangeRef.current?.(false);
    setMenuPosition(null);
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const openMenu = useCallback((focusEdge: MenuFocusEdge = "first") => {
    if (busy) return;
    pendingFocusRef.current = focusEdge;
    setOpen(true);
    openChangeRef.current?.(true);
  }, [busy]);
  const returnToMenu = () => {
    openMenu();
    dismissDialogRef.current?.();
  };

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;

    const rect = trigger.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    if (
      rect.bottom < 0 || rect.top > viewportHeight
      || rect.right < 0 || rect.left > viewportWidth
    ) {
      closeMenu();
      return;
    }

    const measuredWidth = menuRef.current?.getBoundingClientRect().width || menuRef.current?.offsetWidth || MENU_ESTIMATED_WIDTH;
    // scrollHeight keeps the full height even when a small window applies maxHeight.
    const measuredHeight = menuRef.current?.scrollHeight
      || menuRef.current?.offsetHeight
      || MENU_ESTIMATED_HEIGHT;
    const menuWidth = Math.min(
      measuredWidth,
      Math.max(0, viewportWidth - MENU_MARGIN * 2),
    );
    const spaceBelow = viewportHeight - rect.bottom - MENU_OFFSET - MENU_MARGIN;
    const spaceAbove = rect.top - MENU_OFFSET - MENU_MARGIN;
    const placement = spaceBelow >= measuredHeight || spaceBelow >= spaceAbove
      ? "bottom"
      : "top";
    const availableHeight = Math.max(0, placement === "bottom" ? spaceBelow : spaceAbove);
    const renderedHeight = Math.min(measuredHeight, availableHeight);
    const maxLeft = Math.max(MENU_MARGIN, viewportWidth - menuWidth - MENU_MARGIN);
    const left = Math.min(Math.max(MENU_MARGIN, rect.right - menuWidth), maxLeft);
    const desiredTop = placement === "bottom"
      ? rect.bottom + MENU_OFFSET
      : rect.top - MENU_OFFSET - renderedHeight;
    const maxTop = Math.max(MENU_MARGIN, viewportHeight - renderedHeight - MENU_MARGIN);
    const top = Math.min(Math.max(MENU_MARGIN, desiredTop), maxTop);

    setMenuPosition(current => current?.left === left && current.top === top
      && current.width === menuWidth && current.maxHeight === availableHeight && current.placement === placement
      ? current : { left, top, width: menuWidth, maxHeight: availableHeight, placement });
  }, [closeMenu]);

  // Measure before paint, then keep the portal aligned while the desktop window moves/resizes.
  useLayoutEffect(() => {
    if (!open) return;
    pendingFocusRef.current ??= "first";
    if (portalContainer) return;
    updateMenuPosition();
    const frame = window.requestAnimationFrame(updateMenuPosition);
    window.addEventListener("resize", updateMenuPosition);
    window.addEventListener("scroll", updateMenuPosition, true);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateMenuPosition);
    if (menuRef.current) observer?.observe(menuRef.current);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", updateMenuPosition);
      window.removeEventListener("scroll", updateMenuPosition, true);
      observer?.disconnect();
    };
  }, [open, dialogOpen, updateMenuPosition, contentKey, portalContainer]);

  // A portalled menu is not contained by rootRef, so outside-click checks both trees.
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closeMenu();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      closeMenu(true);
    };
    const onFocus = (event: FocusEvent) => {
      const target = event.target as Node;
      if (target !== document.body && !rootRef.current?.contains(target) && !menuRef.current?.contains(target)) closeMenu();
    };
    document.addEventListener("focusin", onFocus);
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, closeMenu]);

  useEffect(() => {
    if (!open || (!portalContainer && !menuPosition)) return;
    if (dialogOpen) {
      if (!menuRef.current?.contains(document.activeElement)) {
        menuRef.current?.focus({ preventScroll: true });
      }
      pendingFocusRef.current = null;
      return;
    }
    if (!pendingFocusRef.current) return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR) ?? [],
    );
    // Filtering unavailable work files can leave just the empty-state message.
    // Give keyboard users a focus target inside the menu even in that case.
    const target = items[pendingFocusRef.current === "first" ? 0 : items.length - 1]
      ?? menuRef.current?.querySelector<HTMLElement>('[role="menuitem"][aria-disabled="true"][tabindex="-1"]');
    target?.focus();
    pendingFocusRef.current = null;
  }, [open, dialogOpen, menuPosition, contentKey, portalContainer]);

  // Never leave one session's menu open after navigation reuses this component.
  useEffect(() => {
    closeMenu();
  }, [resetKey, closeMenu]);

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (dialogOpen) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "ArrowLeft" && onBack) { event.preventDefault(); onBack(); return; }
    if (event.key === "Tab") {
      triggerRef.current?.focus();
      closeMenu();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;

    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR),
    );
    if (items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Home") items[0].focus();
    else if (event.key === "End") items[items.length - 1].focus();
    else if (event.key === "ArrowDown") items[current < 0 ? 0 : (current + 1) % items.length].focus();
    else items[current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length].focus();
  };

  const menuStyle: CSSProperties = menuPosition
    ? {
        position: "fixed",
        left: menuPosition.left,
        top: menuPosition.top,
        // CSS owns intrinsic width. Freezing the measurement here would also
        // prevent a submenu from shrinking back after its content changes.
        maxHeight: menuPosition.maxHeight,
        overflowY: "auto",
        zIndex: menuZIndex,
      }
    : { position: "fixed", visibility: "hidden" };

  return (
    <div className="topbar-actions" ref={rootRef}>
      <InlineButton
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        aria-label={label}
        data-tip={busy ? "正在处理" : label}
        disabled={busy}
        aria-busy={busy}
        aria-haspopup={dialogOpen ? "dialog" : "menu"}
        aria-controls={open ? menuId : undefined}
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          if (open) closeMenu();
          else openMenu();
        }}
        onKeyDown={(event) => {
          if (dialogOpen || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
          event.preventDefault();
          openMenu(event.key === "ArrowUp" ? "last" : "first");
        }}
      >
        {trigger}
      </InlineButton>

      {(open || dialog) && typeof document !== "undefined" && createPortal(
        <div
          ref={menuRef}
          id={menuId}
          className={dialogOpen && dialog?.className ? `${menuClassName} ${dialog.className}` : menuClassName}
          style={portalContainer ? undefined : menuStyle}
          hidden={!open}
          role={dialogOpen ? "dialog" : "menu"}
          tabIndex={dialogOpen ? -1 : undefined}
          aria-label={dialogOpen ? dialog?.label : menuLabel}
          data-placement={menuPosition?.placement}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={handleMenuKeyDown}
        >
          {menuOpen && !dialogOpen && children({ close: closeMenu, triggerRef })}
          {dialog?.render({ close: closeMenu, triggerRef, back: returnToMenu })}
        </div>,
        portalContainer ?? document.body,
      )}
    </div>
  );
}
