import { Input } from "@/components/ui/input";
import { InlineButton } from "@/components/Button";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { Download, FolderInput, FolderOpen, FolderOutput, ListChecks, MessageCircle, SquareCheck } from "lucide-react";
import {
  ArchiveIcon,
  DeleteIcon,
  EditToolIcon,
  EchoPinIcon,
  EchoUnpinIcon,
} from "@/foundation/components/Icon/icons";

const VIEWPORT_MARGIN = 8;
const MENU_ITEM_SELECTOR = '[role="menuitem"]:not(:disabled)';

export type SessionMenuEvent = ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>;

export function isSessionMenuShortcut(event: ReactKeyboardEvent<HTMLElement>): boolean {
  return !event.defaultPrevented && !event.nativeEvent.isComposing &&
    (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"));
}

export function getSessionMenuAnchor(event: SessionMenuEvent) {
  const focused = document.activeElement;
  const source = event.currentTarget;
  const returnFocus = event.type === "click" ? source
    : focused instanceof HTMLElement && source.contains(focused) ? focused
    : source.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? undefined;
  const pointer = event.type === "contextmenu" && "clientX" in event
    ? { x: event.clientX, y: event.clientY }
    : undefined;
  return {
    returnFocus,
    pointer,
    rect: (returnFocus ?? source).getBoundingClientRect(),
    openedFromKeyboard: "key" in event || (event.type === "click" && event.detail === 0),
  };
}

function handleMenuKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  onEscape: () => void,
): void {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    onEscape();
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;

  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR),
  );
  if (items.length === 0) return;
  event.preventDefault();
  event.stopPropagation();
  const current = items.indexOf(document.activeElement as HTMLElement);
  if (event.key === "Home") items[0].focus();
  else if (event.key === "End") items[items.length - 1].focus();
  else if (event.key === "ArrowDown") {
    items[current < 0 ? 0 : (current + 1) % items.length].focus();
  } else {
    items[current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length].focus();
  }
}

export interface SessionContextMenuProps {
  x: number;
  y: number;
  sessionId: string;
  sessionTitle: string;
  openedFromKeyboard: boolean;
  returnFocus?: HTMLElement;
  isPinned?: boolean;
  isArchived?: boolean;
  onClose: (restoreFocus?: boolean) => void;
  onRename?: (sessionId: string, newTitle: string) => void | Promise<void>;
  onDelete?: (sessionId: string) => void;
  onPin?: (sessionId: string, pinned: boolean) => void | Promise<void>;
  onBatch?: (sessionId: string) => void;
  onBackup?: (sessionId: string) => void;
  onArchive?: (sessionId: string, archived: boolean) => void | Promise<void>;
  onMoveToProject?: (sessionId: string) => void;
  onOpenWorkspace?: () => void;
  onViewTask?: () => void;
  onWeixin?: (sessionId: string) => void | Promise<void>;
  /** Removes only this project's reference; the underlying conversation remains. */
  onDetach?: (sessionId: string) => void;
}

/**
 * One menu for every session surface. It is portalled and viewport-clamped so
 * project rows near the edge of a panel never lose their destructive actions.
 */
export function SessionContextMenu({
  x,
  y,
  sessionId,
  sessionTitle,
  openedFromKeyboard,
  returnFocus,
  isPinned = false,
  isArchived = false,
  onClose,
  onRename,
  onDelete,
  onPin,
  onBatch,
  onBackup,
  onArchive,
  onMoveToProject,
  onOpenWorkspace,
  onViewTask,
  onWeixin,
  onDetach,
}: SessionContextMenuProps) {
  const [renaming, setRenaming] = useState(false);
  const [newTitle, setNewTitle] = useState(sessionTitle);
  const [position, setPosition] = useState({ left: x, top: y });
  const weixinAction = isArchived ? undefined : onWeixin;
  const hasTaskActions = Boolean(onRename || onPin || weixinAction || onViewTask);
  const hasOrganizeActions = Boolean(onMoveToProject || onOpenWorkspace || onDetach || onBatch || onBackup);
  const hasArchiveActions = Boolean(onArchive || onDelete);
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const restoreRenameFocus = useRef(false);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const rect = menu.getBoundingClientRect();
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(x, window.innerWidth - rect.width - VIEWPORT_MARGIN),
    );
    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(y, window.innerHeight - rect.height - VIEWPORT_MARGIN),
    );
    setPosition({ left, top });
  }, [onRename, onPin, weixinAction, onViewTask, onMoveToProject, onOpenWorkspace, onDetach, onBatch, onBackup, onArchive, onDelete, renaming, x, y]);

  useEffect(() => {
    if (renaming) {
      restoreRenameFocus.current = true;
      inputRef.current?.focus();
      inputRef.current?.select();
    } else {
      const menu = menuRef.current;
      const item = openedFromKeyboard || restoreRenameFocus.current
        ? menu?.querySelector<HTMLButtonElement>(MENU_ITEM_SELECTOR)
        : null;
      (item ?? menu)?.focus({ preventScroll: true });
      restoreRenameFocus.current = false;
    }
  }, [openedFromKeyboard, renaming, sessionId]);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [onClose]);

  const submitRename = () => {
    const trimmed = newTitle.trim();
    if (trimmed && trimmed !== sessionTitle) void onRename?.(sessionId, trimmed);
    onClose();
  };

  const menu = (
    <div
      ref={menuRef}
      className="context-menu context-menu--session"
      role="menu"
      tabIndex={-1}
      aria-label={`${sessionTitle} 会话操作`}
      style={{ position: "fixed", ...position, zIndex: "var(--echo-layer-popover)" }}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Tab" && !event.altKey && !event.ctrlKey && !event.metaKey) {
          const fields = renaming ? event.currentTarget.querySelectorAll("input, button:not(:disabled)") : null;
          if (fields && document.activeElement !== fields[event.shiftKey ? 0 : fields.length - 1]) return;
          // Continue native Tab navigation from the opener instead of the portal.
          returnFocus?.focus({ preventScroll: true });
          onClose(false);
          return;
        }
        handleMenuKeyDown(event, () => {
          if (renaming) setRenaming(false);
          else onClose();
        });
      }}
    >
      {renaming ? (
        <div className="context-menu__rename" role="none">
          <Input embedded
            ref={inputRef}
            id={`rename-${sessionId}`}
            type="text"
            aria-label="会话名称"
            value={newTitle}
            maxLength={200}
            onChange={(event) => setNewTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submitRename();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setNewTitle(sessionTitle);
                setRenaming(false);
              }
            }}
            className="context-menu__rename-input"
          />
          <div className="context-menu__rename-actions">
            <InlineButton type="button" onClick={() => setRenaming(false)}>取消</InlineButton>
            <InlineButton type="button" className="context-menu__rename-save" onClick={submitRename} disabled={!newTitle.trim()}>
              保存
            </InlineButton>
          </div>
        </div>
      ) : (
        <>
          {onRename && (
            <InlineButton type="button" role="menuitem" tabIndex={-1} className="context-menu__item" onClick={() => setRenaming(true)}>
              <EditToolIcon size="sm" />
              <span>重命名</span>
            </InlineButton>
          )}
          {onPin && (
            <InlineButton type="button" role="menuitem" tabIndex={-1} className="context-menu__item" onClick={() => { void onPin(sessionId, !isPinned); onClose(); }}>
              {isPinned ? <EchoUnpinIcon size="sm" /> : <EchoPinIcon size="sm" />}
              <span>{isPinned ? "取消置顶" : "置顶"}</span>
            </InlineButton>
          )}
          {onViewTask && (
            <InlineButton type="button" role="menuitem" tabIndex={-1} className="context-menu__item" onClick={() => { onClose(false); onViewTask(); }}>
              <SquareCheck size={16} strokeWidth={1.75} aria-hidden="true" />
              <span>任务详情</span>
            </InlineButton>
          )}
          {weixinAction && (
            <InlineButton type="button" role="menuitem" tabIndex={-1} className="context-menu__item" onClick={() => { void weixinAction(sessionId); onClose(); }}>
              <MessageCircle size={16} strokeWidth={1.75} aria-hidden="true" />
              <span>在微信继续</span>
            </InlineButton>
          )}
          {hasTaskActions && hasOrganizeActions && <div className="context-menu__divider" role="separator" />}
          {onDetach && (
            <InlineButton type="button" role="menuitem" tabIndex={-1} className="context-menu__item" onClick={() => { onDetach(sessionId); onClose(); }}>
              <FolderOutput size={16} strokeWidth={1.75} aria-hidden="true" />
              <span>移出项目</span>
            </InlineButton>
          )}
          {onMoveToProject && (
            <InlineButton type="button" role="menuitem" tabIndex={-1} className="context-menu__item" onClick={() => { onMoveToProject(sessionId); onClose(); }}>
              <FolderInput size={16} strokeWidth={1.75} aria-hidden="true" />
              <span>移入项目…</span>
            </InlineButton>
          )}
          {onOpenWorkspace && (
            <InlineButton type="button" role="menuitem" tabIndex={-1} className="context-menu__item" onClick={() => { onOpenWorkspace(); onClose(); }}>
              <FolderOpen size={16} strokeWidth={1.75} aria-hidden="true" />
              <span>打开工作文件夹</span>
            </InlineButton>
          )}
          {onBackup && (
            <InlineButton type="button" role="menuitem" tabIndex={-1} className="context-menu__item" onClick={() => { onClose(false); onBackup(sessionId); }}>
              <Download size={16} strokeWidth={1.75} aria-hidden="true" />
              <span>备份此对话…</span>
            </InlineButton>
          )}
          {onBatch && (
            <InlineButton type="button" role="menuitem" tabIndex={-1} className="context-menu__item" onClick={() => { onBatch(sessionId); onClose(); }}>
              <ListChecks size={16} strokeWidth={1.75} aria-hidden="true" />
              <span>批量操作</span>
            </InlineButton>
          )}
          {hasArchiveActions && (hasTaskActions || hasOrganizeActions) && <div className="context-menu__divider" role="separator" />}
          {onArchive && (
            <InlineButton type="button" role="menuitem" tabIndex={-1} className="context-menu__item" onClick={() => { void onArchive(sessionId, !isArchived); onClose(); }}>
              <ArchiveIcon size="sm" />
              <span>{isArchived ? "恢复会话" : "归档"}</span>
            </InlineButton>
          )}
          {onDelete && (
            <InlineButton type="button" role="menuitem" tabIndex={-1} className="context-menu__item context-menu__item--danger" onClick={() => { onDelete(sessionId); onClose(); }}>
              <DeleteIcon size="sm" />
              <span>永久删除</span>
            </InlineButton>
          )}
        </>
      )}
    </div>
  );

  return typeof document === "undefined" ? null : createPortal(menu, document.body);
}
