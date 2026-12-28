import { Button as MaiaButton } from "@/components/ui/button";
import { MessageCircle as AssistantNavIcon } from "lucide-react";
import type { SessionHistoryControls } from "@/lib/types";
import { useState, useCallback, useRef, useEffect, useMemo, useContext, useLayoutEffect, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { Check, Download, FolderClosed, FolderOpen, Minus, Pencil, Settings2, SquarePen } from "lucide-react";
import { openWorkBackup } from "@/lib/work-backup";
import { deleteSessionWithSideChats, SESSION_DELETION_NOTICE } from "@/lib/side-chat-lifecycle";
import { SidebarLayoutContext } from "@/lib/sidebar-layout";
import { useSessionsStore, selectHasFilter, type TaskStatusFilter } from "@/stores/sessions-store";
import { useProjectsStore, type ProjectPanelRequest } from "@/stores/projects-store";
import { projectSessionTitle } from "@/lib/project-context";
import { projectTaskRows, type UnifiedTask } from "@/lib/project-tasks";
import { PROJECT_TASK_STATES, projectTaskState } from "@/lib/project-workspace-model";
import type { ProjectViewSelection } from "@/lib/project-view";
import { projectVisibleToAccount, sharedProjectId, useSharedProjectCatalog } from "@/lib/project-sharing";
import { useProjectSessionVisibility } from "@/lib/project-session-visibility";
import { IS_MACOS, IS_WINDOWS } from "@/lib/platform";
import { shortcutHint, useShortcut } from "@/lib/keyboard-shortcuts";
import { useModalPresence } from "@/lib/use-modal-focus";
import { useAnchoredFloating } from "@/lib/use-anchored-floating";
import { openLocalPath } from "@/lib/markdown-host";
import { openSessionWorkspaceFolder } from "@/lib/use-session-workspace";
import {
  SIDEBAR_MENU_ITEMS, loadSidebarMenuLayout, saveSidebarMenuLayout,
  isSidebarMenuItemActive, type SidebarMenuId,
} from "@/lib/sidebar-menu";
import {
  agentRenameSession,
  agentDeleteSession,
  agentSetSessionPinned,
  agentSetSessionArchived,
  automationsSnapshot,
  notificationList,
} from "@/lib/agent-client";
import { AUTOMATION_RECORDS_CHANGED, NOTIFICATION_READ_STATE_CHANGED, unreadAutomationResults } from "@/lib/automation-notifications";
import type { SessionSummary, SessionStatus } from "@/lib/types";
import { isWaitingForUser } from "@/lib/turn-status";
import {
  EchoNewTaskIcon,
  EchoMoreNavIcon,
  SearchIcon,
  SidebarToggleIcon,
  BellIcon,
  SettingsIcon,
  ChevronDownIcon,
  PinFilledIcon,
  MoreDotsIcon,
  AddIcon,
  ArchiveIcon,
  CloseIcon,
  DeleteIcon,
} from "@/foundation/components/Icon/icons";
import { getSessionMenuAnchor, isSessionMenuShortcut, SessionContextMenu, type SessionMenuEvent } from "./SessionContextMenu";
import { weixinHandoff } from "@/lib/weixin-client";
import { MoveToProjectDialog } from "./MoveToProjectDialog";
import { useAppDialog } from "./AppDialog";
import { SidebarMenuCustomizer } from "./SidebarMenuCustomizer";
import { WindowSidebarNavigation } from "./WindowSidebarNavigation";
import { SidebarCatalogList, useSidebarCatalog } from "./SidebarCatalog";
import { InlineButton, Button, IconButton } from "./Button";
import { SidebarAccount } from "./SidebarAccount";
import { ActionMenuItem, ActionMenu, type ActionMenuHandle } from "./ActionMenu";

const PROJECT_SCOPES = [
  { id: "all", label: "全部项目" },
  { id: "local", label: "本地项目" },
  { id: "shared", label: "共享项目" },
] as const;
const PROJECT_DOUBLE_CLICK_MS = 500;

/** Compact, locale-friendly relative time for the session hover card. */
function relativeTime(date: Date, now: number): string {
  const t = date.getTime();
  if (Number.isNaN(t)) return "";
  const sec = Math.max(0, Math.floor((now - t) / 1000));
  if (sec < 60) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}小时前`;
  const day = Math.floor(hr / 24);
  if (day === 1) return "昨天";
  if (day < 7) return `${day}天前`;
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

/** One shared clock keeps hover-card times current, including after sleep. */
function useSidebarTime(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const refresh = () => { if (document.visibilityState !== "hidden") setNow(Date.now()); };
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return now;
}

/** Compact markers for the states that wait on the user. The full wording
 *  stays in the tooltip and the accessible name. */
function waitingMarker(status: SessionStatus | undefined): string | undefined {
  if (status === "awaiting_permission") return "待审批";
  if (status === "awaiting_answer") return "待回答";
  if (status === "awaiting_approval") return "待批准";
  return undefined;
}

const ACTIVE_STATUS_META: Partial<Record<SessionStatus, { label: string; className: string }>> = {
  working: { label: "运行中", className: "working" },
  planning: { label: "规划中", className: "planning" },
  pending: { label: "未开始", className: "pending" },
  awaiting_permission: { label: "等待审批", className: "awaiting" },
  awaiting_answer: { label: "等待回答", className: "awaiting" },
  awaiting_approval: { label: "方案待批准", className: "awaiting" },
  pausing: { label: "正在暂停", className: "pausing" },
  paused: { label: "已暂停", className: "paused" },
  stopping: { label: "正在停止", className: "stopping" },
  stopped: { label: "已停止", className: "stopped" },
  failed: { label: "失败", className: "failed" },
};

/** Keep rows compact; precise status remains available on hover and to assistive technology. */
function SessionStatusIndicator({ status }: { status?: SessionStatus }) {
  const meta = status ? ACTIVE_STATUS_META[status] : undefined;
  if (!meta) return null;
  return (
    <span
      className={`sidebar__conv-status sidebar__conv-status--${meta.className}`}
      role="img"
      aria-label={meta.label}
    >
      <span className="sidebar__conv-status-dot" aria-hidden="true" />
    </span>
  );
}

/** Pinned entries first; within a pin tier, most-recently-active first
 *  (by `updatedAt`) so a session you just chatted in rises to the top and its
 *  relative time stays honest. Insertion order breaks remaining ties. */
function sortPinnedFirst<
  T extends { pinned?: boolean; updatedAt?: string },
>(list: T[]): T[] {
  return [...list].sort((a, b) => {
    const pin = Number(!!b.pinned) - Number(!!a.pinned);
    if (pin !== 0) return pin;
    const at = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const bt = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    return bt - at;
  });
}

function canBatchManage(session: SessionSummary) {
  const status = session.status;
  return !session.hidden && !session.archived && !session.assistantConversation && session.sessionKind !== "subagent"
    && !isWaitingForUser(status) && !["working", "planning", "pausing", "stopping"].includes(status ?? "");
}

const automationResultLabels: Readonly<Partial<Record<string, string>>> = {
  success: "有未读的定时任务完成结果",
  failed: "有未读的定时任务失败结果",
  interrupted: "有未读的定时任务中断结果",
  stopped: "有未读的定时任务停止结果",
};

function AutomationNavStatus({ status }: { status: string }) {
  return <span className="sidebar__automation-status" data-result={status} aria-hidden="true"
    title={automationResultLabels[status]} />;
}

// ---------- Task filter (对齐 EchoAgent TaskFilterMenu) ----------

const DAY_MS = 24 * 60 * 60 * 1000;

const STATUS_OPTIONS: { value: TaskStatusFilter | null; label: string }[] = [
  { value: null,        label: "全部状态" },
  { value: "working",   label: "进行中" },
  { value: "completed", label: "已完成" },
  { value: "failed",    label: "失败" },
  { value: "attention", label: "待处理" },
  { value: "planning",  label: "规划中" },
];

const DATE_OPTIONS: { value: string | null; label: string }[] = [
  { value: null,           label: "全部时间" },
  { value: "today",        label: "今天" },
  { value: "last7days",    label: "最近 7 天" },
  { value: "last30days",   label: "最近 30 天" },
];

/** The selected filter owns its checkmark foreground in both themes. */
function CheckIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path fill="currentColor" transform="translate(2.676 3.976)"
        d="M11.3137 0.9428L4.2426 8.0139L0 3.7712L0.9428 2.8284L4.2426 6.1283L10.3709 0L11.3137 0.9428Z" />
    </svg>
  );
}

function BatchCheckbox({ checked, mixed = false, disabled, label, onChange }: {
  checked: boolean;
  mixed?: boolean;
  disabled: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  const state = checked ? "checked" : mixed ? "mixed" : "unchecked";
  return <>
    <input type="checkbox" className="sidebar__batch-checkbox" aria-label={label}
      ref={input => { if (input) input.indeterminate = mixed; }}
      checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
    <span className="sidebar__batch-checkbox-mark" aria-hidden="true" data-state={state}>
      {mixed ? <Minus size={12} /> : checked ? <CheckIcon /> : null}
    </span>
  </>;
}

/** Date preset → start-of-range timestamp (ms). null = no date filter. */
function getDateStart(date: string | null): number | null {
  if (!date) return null;
  if (date === "today") { const s = new Date(); s.setHours(0, 0, 0, 0); return s.getTime(); }
  if (date === "last7days") return Date.now() - 7 * DAY_MS;
  if (date === "last30days") return Date.now() - 30 * DAY_MS;
  return null;
}

function statusMatches(sessionStatus: SessionStatus | undefined, filter: TaskStatusFilter): boolean {
  // Legacy rows without persisted lifecycle evidence remain visible under
  // "全部状态", but must not be presented as proven completion.
  if (!sessionStatus) return false;
  const s = sessionStatus;
  // Work stays in progress while the host handles a pause or stop request.
  if (filter === "working") return s === "working" || s === "planning" || s === "pausing" || s === "stopping";
  if (filter === "attention") return s === "pending" || s === "paused" || isWaitingForUser(s);
  return s === filter;
}

/** Apply status + date filters to a session list. */
function filterSessions(
  sessions: SessionSummary[],
  status: TaskStatusFilter | null,
  date: string | null,
): SessionSummary[] {
  const dateStart = getDateStart(date);
  return sessions.filter((s) => {
    // Archived content deliberately leaves the work sidebar. Its canonical
    // recovery surface is Settings > Archived, not another sidebar mode.
    if (s.archived) return false;
    if (status && !statusMatches(s.status, status)) return false;
    if (dateStart !== null) {
      const t = s.updatedAt ? new Date(s.updatedAt).getTime() : 0;
      if (t < dateStart) return false;
    }
    return true;
  });
}

/** Dropdown with status and date filters. */
function TaskFilterMenu({
  filterStatus,
  filterDate,
  hasFilter,
  onSelectStatus,
  onSelectDate,
  onClear,
  onOpenArchived,
}: {
  filterStatus: TaskStatusFilter | null;
  filterDate: string | null;
  hasFilter: boolean;
  onSelectStatus: (s: TaskStatusFilter | null) => void;
  onSelectDate: (d: string | null) => void;
  onClear: () => void;
  onOpenArchived?: () => void;
}) {
  return (
    <div className="task-filter-menu">
      {/* 筛选状态 */}
      <div className="task-filter-menu__section" role="group" aria-labelledby="task-filter-status-label">
        <div className="task-filter-menu__section-title" id="task-filter-status-label">筛选状态</div>
        <div className="task-filter-menu__options">
          {STATUS_OPTIONS.map((opt) => {
            const selected = opt.value === null ? filterStatus === null : filterStatus === opt.value;
            return (
              <InlineButton
                key={opt.value ?? "__all_status"}
                type="button"
                role="menuitemradio"
                tabIndex={-1}
                aria-checked={selected}
                className={"task-filter-menu__option" + (selected ? " task-filter-menu__option--selected" : "")}
                onClick={() => onSelectStatus(opt.value)}
              >
                <span className="task-filter-menu__option-label">{opt.label}</span>
                {selected && <span className="task-filter-menu__option-check"><CheckIcon /></span>}
              </InlineButton>
            );
          })}
        </div>
      </div>
      <div className="task-filter-menu__divider" role="separator" />
      {/* 筛选时间 */}
      <div className="task-filter-menu__section" role="group" aria-labelledby="task-filter-date-label">
        <div className="task-filter-menu__section-title" id="task-filter-date-label">筛选时间</div>
        <div className="task-filter-menu__options">
          {DATE_OPTIONS.map((opt) => {
            const selected = opt.value === null ? filterDate === null : filterDate === opt.value;
            return (
              <InlineButton
                key={opt.value ?? "__all_date"}
                type="button"
                role="menuitemradio"
                tabIndex={-1}
                aria-checked={selected}
                className={"task-filter-menu__option" + (selected ? " task-filter-menu__option--selected" : "")}
                onClick={() => onSelectDate(opt.value)}
              >
                <span className="task-filter-menu__option-label">{opt.label}</span>
                {selected && <span className="task-filter-menu__option-check"><CheckIcon /></span>}
              </InlineButton>
            );
          })}
        </div>
      </div>
      <div className="task-filter-menu__divider" role="separator" />
      {onOpenArchived && <InlineButton type="button" role="menuitem" tabIndex={-1} className="task-filter-menu__option"
        onClick={onOpenArchived}><span className="task-filter-menu__option-label">管理已归档会话</span></InlineButton>}
      {/* 重置 */}
      <InlineButton
        type="button"
        role="menuitem"
        tabIndex={-1}
        className="task-filter-menu__reset"
        onClick={onClear}
        disabled={!hasFilter}
      >
        重置筛选条件
      </InlineButton>
    </div>
  );
}

const MENU_ITEM_SELECTOR =
  '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)';

function focusMenuEdge(menu: HTMLElement | null, edge: "first" | "last"): void {
  if (!menu) return;
  const items = Array.from(menu.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR));
  items[edge === "first" ? 0 : items.length - 1]?.focus();
}

/** WAI-ARIA-style navigation shared by the sidebar's vertical menus. */
function handleMenuKeyDown(
  event: React.KeyboardEvent<HTMLElement>,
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
  if (event.key === "Home") {
    items[0].focus();
  } else if (event.key === "End") {
    items[items.length - 1].focus();
  } else if (event.key === "ArrowDown") {
    items[current < 0 ? 0 : (current + 1) % items.length].focus();
  } else {
    items[current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length].focus();
  }
}

/**
 * "更多" 侧栏按钮的弹出菜单 — 对齐 EchoAgent：
 * - 悬停打开，向右浮出；点击和键盘也可打开。
 * - 离开时延迟关闭，允许鼠标跨过按钮和菜单之间的间隙。
 * - 展示用户收进“更多”的入口，并提供菜单栏自定义。
 */
function MoreDropdown({
  onNavigate,
  activeNav,
  items,
  onCustomize,
  automationStatus,
  onCreateProject,
}: {
  onNavigate: (label: string) => void;
  activeNav: string;
  items: SidebarMenuId[];
  onCustomize: (returnFocus: HTMLButtonElement | null) => void;
  automationStatus?: string;
  onCreateProject?: () => void;
}) {
  const layout = useContext(SidebarLayoutContext);
  const modalOpen = useModalPresence();
  const unavailable = Boolean(modalOpen || layout?.resizing || (layout?.collapsed && !layout.windowNavigationMounted));
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pendingKeyboardFocus = useRef<"first" | "last" | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCloseTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const closeMenu = useCallback(() => {
    clearCloseTimer();
    pendingKeyboardFocus.current = null;
    setOpen(false);
  }, [clearCloseTimer]);

  const openMenu = useCallback(() => {
    if (unavailable) return;
    clearCloseTimer();
    setOpen(true);
  }, [clearCloseTimer, unavailable]);

  useLayoutEffect(() => {
    if (!unavailable && menuRef.current?.contains(document.activeElement)) {
      triggerRef.current?.focus({ preventScroll: true });
    }
    closeMenu();
  }, [unavailable, layout?.collapsed, closeMenu]);

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      // Pointer movement must not dismiss a menu being used from the keyboard.
      if (!menuRef.current?.contains(document.activeElement)) closeMenu();
    }, 120);
  }, [clearCloseTimer, closeMenu]);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);

  useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        closeMenu();
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeMenu();
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handleClick);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [open, closeMenu]);

  useEffect(() => {
    if (!open || !pendingKeyboardFocus.current) return;
    focusMenuEdge(menuRef.current, pendingKeyboardFocus.current);
    pendingKeyboardFocus.current = null;
  }, [open]);

  const openFromKeyboard = (edge: "first" | "last") => {
    if (unavailable) return;
    clearCloseTimer();
    if (open) {
      focusMenuEdge(menuRef.current, edge);
      return;
    }
    pendingKeyboardFocus.current = edge;
    setOpen(true);
  };

  const activeItem = items.find(id => isSidebarMenuItemActive(id, activeNav));
  const activeLabel = activeItem && SIDEBAR_MENU_ITEMS[activeItem].label;
  const subtitle = activeLabel ?? (items.length > 0 && items.every(id => id === "knowledge" || id === "automation") ? "知识与工具" : undefined);
  const isActive = activeNav === "更多" || activeItem !== undefined;
  const moreAutomationStatus = items.includes("automation") ? automationStatus : undefined;

  return (
    <div
      className={"sidebar__more-wrap" + (open ? " sidebar__more-wrap--open" : "")}
      ref={containerRef}
      onMouseEnter={openMenu}
      onMouseLeave={scheduleClose}
      onFocusCapture={clearCloseTimer}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) closeMenu();
      }}
    >
      <InlineButton
        ref={triggerRef}
        type="button"
        className={
          "sidebar__nav-item" +
          (isActive ? " sidebar__nav-item--active" : open ? " sidebar__nav-item--open" : "")
        }
        aria-label="更多"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? "sidebar-more-menu" : undefined}
        aria-description={moreAutomationStatus ? automationResultLabels[moreAutomationStatus] : activeLabel}
        onClick={openMenu}
        onKeyDown={(event) => {
          if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) {
            event.preventDefault();
            openFromKeyboard(event.key === "ArrowUp" ? "last" : "first");
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
            closeMenu();
          }
        }}
      >
        <EchoMoreNavIcon size={18} />
        <span>更多</span>
        {subtitle && <span className="sidebar__nav-sub">{subtitle}</span>}
        {moreAutomationStatus && <AutomationNavStatus status={moreAutomationStatus} />}
      </InlineButton>
      {open && (
        <div
          ref={menuRef}
          id="sidebar-more-menu"
          className="sidebar__more-popover"
          role="menu"
          aria-label="更多功能"
          onKeyDown={(event) => handleMenuKeyDown(event, () => {
            closeMenu();
            triggerRef.current?.focus();
          })}
        >
          {items.map(id => {
            const { label, route, icon: Icon } = SIDEBAR_MENU_ITEMS[id];
            return (
              <InlineButton
                key={id}
                type="button"
                className={
                  "sidebar__more-item" +
                  (isSidebarMenuItemActive(id, activeNav) ? " sidebar__more-item--active" : "")
                }
                role="menuitem"
                aria-current={id === activeItem ? "page" : undefined}
                aria-description={id === "automation" && automationStatus ? automationResultLabels[automationStatus] : undefined}
                onClick={() => { closeMenu(); onNavigate(route); }}
              >
                <span className="sidebar__more-item-icon"><Icon size="md" /></span>
                <span className="sidebar__more-item-label">{label}</span>
                {id === "automation" && automationStatus && <AutomationNavStatus status={automationStatus} />}
              </InlineButton>
            );
          })}
          {onCreateProject && <InlineButton type="button" className="sidebar__more-item" role="menuitem"
            onClick={() => { closeMenu(); triggerRef.current?.focus(); onCreateProject(); }}>
            <span className="sidebar__more-item-icon"><AddIcon size="md" /></span>
            <span className="sidebar__more-item-label">新建项目</span>
          </InlineButton>}
          {(items.length > 0 || onCreateProject) && <div className="sidebar__more-divider" role="separator" />}
          <InlineButton type="button" className="sidebar__more-item" role="menuitem"
            onClick={() => { closeMenu(); onCustomize(triggerRef.current); }}>
            <span className="sidebar__more-item-icon"><Settings2 size={18} strokeWidth={1.75} aria-hidden="true" /></span>
            <span className="sidebar__more-item-label">自定义菜单栏</span>
          </InlineButton>
        </div>
      )}
    </div>
  );
}

/**
 * EchoAgent 风格侧栏:品牌行 / 导航 / 双分组(任务 + 项目) / 底部用户区。
 *
 * 工作目录只控制 Agent 的文件上下文。任务与项目的展示归属由项目实体中的显式
 * 会话引用决定，因此升级前使用旧默认目录的任务不会变成伪项目节点。
 */
export function Sidebar({
  onNewSession,
  onOpenAssistant,
  assistantUnread = 0,
  onSelect,
  onNavigate,
  onOpenUnreadAutomations,
  onOpenSettings,
  onOpenArchived,
  onToggleCollapse,
  onOpenSearch,
  onPlaceholder,
  onToast,
  onOpenProject,
  onOpenProjectDraft,
  onProjectAction,
  onRenameSession,
  onArchiveSession,
  onDeleteSession,
  onSessionArchived,
  onSessionDeleted,
  onRetrySessions,
  sessionHistory,
  automationRefreshSignal,
  activeNav,
  projectView,
}: {
  onNewSession: () => void;
  onOpenAssistant?: () => void;
  assistantUnread?: number;
  onSelect: (sessionId: string, cwd?: string) => void;
  onNavigate: (label: string) => void;
  onOpenUnreadAutomations?: () => void;
  onOpenSettings: () => void;
  onOpenArchived?: () => void;
  /** Collapse the sidebar; the window-owned control also restores it. */
  onToggleCollapse?: () => void;
  /** Open the session search overlay. */
  onOpenSearch: () => void;
  onPlaceholder: (label: string) => void;
  /** Surface transient feedback (e.g. rename/delete failures). */
  onToast?: (message: string) => void;
  /** Open a project detail view from the sidebar. */
  onOpenProject?: (projectId: string) => void;
  /** Start a new conversation within a project. */
  onOpenProjectDraft?: (projectId: string) => void;
  onProjectAction?: (request: ProjectPanelRequest) => void;
  /** Application-owned session lifecycle actions shared by every session surface. */
  onRenameSession?: (sessionId: string, title: string, cwd?: string) => Promise<void>;
  onArchiveSession?: (sessionId: string, archived: boolean, cwd?: string, quiet?: boolean) => Promise<void>;
  onDeleteSession?: (sessionId: string, cwd?: string) => Promise<void>;
  /** Keep App's focused transcript and project references in sync. */
  onSessionArchived?: (sessionId: string, archived: boolean) => void;
  onSessionDeleted?: (sessionId: string) => void;
  /** Retry the recoverable session/working-directory catalog load. */
  onRetrySessions?: () => void;
  sessionHistory?: SessionHistoryControls;
  automationRefreshSignal?: number;
  activeNav: string;
  /** Presentation-only location reported by the visible project detail. */
  projectView?: ProjectViewSelection | null;
}) {
  const sidebarLayout = useContext(SidebarLayoutContext);
  const collapseSidebar = onToggleCollapse ?? sidebarLayout?.toggleSidebar;
  const registerWindowNavigation = sidebarLayout?.setWindowNavigationMounted;
  const compact = Boolean(registerWindowNavigation && sidebarLayout?.collapsed);
  useLayoutEffect(() => {
    registerWindowNavigation?.(true);
    return () => registerWindowNavigation?.(false);
  }, [registerWindowNavigation]);
  const [menuLayout, setMenuLayout] = useState(loadSidebarMenuLayout);
  const [customizingMenu, setCustomizingMenu] = useState(false);
  const [automationStatus, setAutomationStatus] = useState<string>();
  useEffect(() => {
    if (automationRefreshSignal === undefined) return;
    let request = 0;
    const refresh = async () => {
      const current = ++request;
      try {
        const [snapshot, entries] = await Promise.all([automationsSnapshot(), notificationList()]);
        if (current !== request || !snapshot) return;
        const unread = unreadAutomationResults(entries);
        const latest = snapshot.records
          .filter(record => !record.archived && unread.get(record.id)?.automationId === record.automationId
            && Object.prototype.hasOwnProperty.call(automationResultLabels, record.status))
          .sort((a, b) => Date.parse(b.finishedAt || b.startedAt) - Date.parse(a.finishedAt || a.startedAt))[0];
        setAutomationStatus(latest?.status);
      } catch {
        // The navigation still works if the run catalog is temporarily unavailable.
      }
    };
    const timer = window.setTimeout(refresh, 250);
    window.addEventListener(NOTIFICATION_READ_STATE_CHANGED, refresh);
    window.addEventListener(AUTOMATION_RECORDS_CHANGED, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      request++;
      window.clearTimeout(timer);
      window.removeEventListener(NOTIFICATION_READ_STATE_CHANGED, refresh);
      window.removeEventListener(AUTOMATION_RECORDS_CHANGED, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [automationRefreshSignal]);
  const navigateMenu = (label: string) => {
    if (label === SIDEBAR_MENU_ITEMS.automation.route && automationStatus && onOpenUnreadAutomations) {
      onOpenUnreadAutomations();
    } else {
      onNavigate(label);
    }
  };
  const menuReturnFocus = useRef<HTMLButtonElement | null>(null);
  const now = useSidebarTime();
  const independent = useSessionsStore((s) => s.independent);
  const tasksOpen = useSessionsStore((s) => s.tasksOpen);
  const projectsOpen = useSessionsStore((s) => s.projectsOpen);
  const currentSessionId = useSessionsStore((s) => s.currentSessionId);
  const upsertSession = useSessionsStore((s) => s.upsert);
  const removeSession = useSessionsStore((s) => s.remove);
  const setTasksOpen = useSessionsStore((s) => s.setTasksOpen);
  const setProjectsOpen = useSessionsStore((s) => s.setProjectsOpen);
  const sharedCatalog = useSharedProjectCatalog();
  const projectUnread = sharedCatalog.projects.reduce((total, project) => total + (project.unreadCount ?? 0), 0);
  // Task filter state
  const filterStatus = useSessionsStore((s) => s.filterStatus);
  const filterDate = useSessionsStore((s) => s.filterDate);
  const setFilterStatus = useSessionsStore((s) => s.setFilterStatus);
  const setFilterDate = useSessionsStore((s) => s.setFilterDate);
  const clearFilters = useSessionsStore((s) => s.clearFilters);
  const hasFilter = useSessionsStore(selectHasFilter);
  const sessionsLoading = useSessionsStore((s) => s.loading);
  const sessionsError = useSessionsStore((s) => s.error);

  // Real project entities are the only nodes shown in the 项目 section.
  const projectCatalog = useProjectsStore((s) => s.projects);
  const projectAccount = sharedCatalog.enabled ? sharedCatalog.account : undefined;
  const projects = useMemo(() => projectCatalog.filter(project => projectVisibleToAccount(project, projectAccount)), [projectCatalog, projectAccount]);
  const { blocked, bound } = useProjectSessionVisibility(independent);
  const remoteProjects = useMemo(() => sharedCatalog.projects.filter(remote =>
    !projects.some(project => sharedProjectId(project, sharedCatalog.account) === remote.id)),
  [projects, sharedCatalog.projects, sharedCatalog.account]);
  const projectCount = projects.length + remoteProjects.length;
  const [projectScope, setProjectScope] = useState<(typeof PROJECT_SCOPES)[number]["id"]>("all");
  const visibleProjects = projectScope === "all" ? projects : projects.filter(project => {
    const shared = sharedCatalog.enabled && Boolean(sharedProjectId(project, sharedCatalog.account));
    return projectScope === (shared ? "shared" : "local");
  });
  const visibleRemoteProjects = projectScope === "local" ? [] : remoteProjects;
  const visibleProjectCount = visibleProjects.length + visibleRemoteProjects.length;
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [batchMode, setBatchMode] = useState(false);
  const catalog = useSidebarCatalog(!batchMode);
  const { setSectionExpanded } = catalog;
  const revealProject = useRef<string | null>(null);
  const toggleProject = (id: string) => {
    revealProject.current = id;
    if (collapsedProjects[id]) setSectionExpanded("projects", true);
    setCollapsedProjects(current => ({ ...current, [id]: !current[id] }));
  };
  const pendingProjectOpen = useRef<{ button: HTMLButtonElement; timer: number }>();
  const openProject = useRef(onOpenProject);
  openProject.current = onOpenProject;
  const cancelProjectOpen = useCallback(() => {
    window.clearTimeout(pendingProjectOpen.current?.timer);
    pendingProjectOpen.current = undefined;
  }, []);
  useEffect(() => {
    const cancelOutside = (event: PointerEvent) => {
      const pending = pendingProjectOpen.current;
      if (pending && (event.button !== 0 || !pending.button.contains(event.target as Node))) cancelProjectOpen();
    };
    window.addEventListener("pointerdown", cancelOutside, true);
    window.addEventListener("blur", cancelProjectOpen);
    return () => {
      window.removeEventListener("pointerdown", cancelOutside, true);
      window.removeEventListener("blur", cancelProjectOpen);
    };
  }, [cancelProjectOpen]);
  useLayoutEffect(() => cancelProjectOpen, [
    activeNav, currentSessionId, projectView?.projectId, projectView?.tab, projectView?.taskId, sharedCatalog.boundary,
    sidebarLayout?.collapsed, cancelProjectOpen,
  ]);

  const activateProjectName = (event: ReactMouseEvent<HTMLButtonElement>, projectId: string, hasTasks: boolean) => {
    const { currentTarget: button, detail, nativeEvent } = event;
    const sameButton = pendingProjectOpen.current?.button === button;
    cancelProjectOpen();
    if (detail > 1) {
      if (detail === 2 && sameButton && hasTasks) toggleProject(projectId);
      return;
    }
    // The first mouse click also starts a double-click. Keyboard and touch activations can open immediately.
    if (!hasTasks || detail === 0 || ("pointerType" in nativeEvent && nativeEvent.pointerType === "touch")) {
      openProject.current?.(projectId);
      return;
    }
    pendingProjectOpen.current = {
      button,
      timer: window.setTimeout(() => {
        pendingProjectOpen.current = undefined;
        if (button.isConnected) openProject.current?.(projectId);
      }, PROJECT_DOUBLE_CLICK_MS),
    };
  };

  useEffect(() => {
    if (activeNav !== "项目" || !projectView?.projectId) return;
    setProjectsOpen(true);
    setSectionExpanded("projects", true);
  }, [activeNav, projectView?.projectId, setProjectsOpen, setSectionExpanded]);

  useLayoutEffect(() => {
    const id = revealProject.current;
    if (!id) return;
    const viewport = catalog.ref.current;
    const project = Array.from(viewport?.querySelectorAll<HTMLElement>("#sidebar-project-list [data-catalog-project]") ?? [])
      .find(row => row.dataset.catalogProject === id);
    revealProject.current = null;
    if (!viewport || !project) return;
    const bounds = viewport.getBoundingClientRect();
    const start = project.getBoundingClientRect().top;
    const end = project.querySelector(".sidebar__children > :first-child")?.getBoundingClientRect().bottom
      ?? project.getBoundingClientRect().bottom;
    if (start < bounds.top || end > bounds.bottom) viewport.scrollTop += start - bounds.top;
  }, [catalog.ref, collapsedProjects]);

  const [filterOpen, setFilterOpen] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  const pendingFilterFocus = useRef<"first" | "last" | null>(null);
  const { style: filterStyle, placement: filterPlacement } = useAnchoredFloating(filterTriggerRef, filterMenuRef, filterOpen, {
    preferredPlacement: "right", rightBoundaryRef: sidebarRef, rightOffset: -44, align: "end", width: "content", offset: 4,
  });

  // The menu lives at the end of the document. Leave it when focus moves
  // elsewhere, independently of pointer clicks.
  useEffect(() => {
    if (!filterOpen) return;
    const dismissOutside = (e: Event) => {
      if (!filterTriggerRef.current?.contains(e.target as Node) && !filterMenuRef.current?.contains(e.target as Node)) {
        setFilterOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFilterOpen(false);
    };
    document.addEventListener("mousedown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [filterOpen]);

  useEffect(() => {
    if (!filterOpen || !filterPlacement || !pendingFilterFocus.current) return;
    focusMenuEdge(filterMenuRef.current, pendingFilterFocus.current);
    pendingFilterFocus.current = null;
  }, [filterOpen, filterPlacement]);

  const openFilter = (edge?: "first" | "last") => {
    if (filterOpen) {
      if (edge) focusMenuEdge(filterMenuRef.current, edge);
      return;
    }
    pendingFilterFocus.current = edge ?? null;
    setFilterOpen(true);
  };

  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    sessionId: string;
    sessionTitle: string;
    isPinned: boolean;
    isArchived: boolean;
    openedFromKeyboard: boolean;
    projectId?: string;
    returnFocus?: HTMLElement;
  } | null>(null);
  const [moveDialog, setMoveDialog] = useState<{ session: SessionSummary; batch?: string[]; returnFocus?: HTMLElement } | null>(null);
  const [selectedTasks, setSelectedTasks] = useState<ReadonlySet<string>>(new Set());
  const batchOriginId = useRef<string>();
  const batchFocus = useRef<"enter" | "exit">();
  const batchExitRef = useRef<HTMLButtonElement>(null);
  const tasksHeadingRef = useRef<HTMLButtonElement>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [focusMovedSessionId, setFocusMovedSessionId] = useState<string | null>(null);
  const skipMenuFocusRestoreRef = useRef(false);
  const { requestConfirmation, dialog } = useAppDialog("sidebar-session-actions");

  const exitBatchMode = () => {
    batchFocus.current = "exit";
    setSelectedTasks(new Set());
    setBatchMode(false);
  };

  useLayoutEffect(() => {
    const focus = batchFocus.current;
    if (!focus) return;
    batchFocus.current = undefined;
    const rows = sidebarRef.current?.querySelectorAll<HTMLElement>("#sidebar-task-list [data-session-id]");
    const row = Array.from(rows ?? []).find(item => item.dataset.sessionId === batchOriginId.current && !item.inert);
    if (focus === "enter") {
      (row?.querySelector<HTMLInputElement>("input:not(:disabled)") ?? batchExitRef.current)?.focus();
    } else {
      const fallback = tasksHeadingRef.current ?? sidebarRef.current?.querySelector<HTMLElement>(".sidebar__nav-item--new-task");
      (row?.querySelector<HTMLButtonElement>(".sidebar__conv-action") ?? fallback)?.focus();
      batchOriginId.current = undefined;
    }
  }, [batchMode]);

  useLayoutEffect(() => {
    if (sidebarLayout?.collapsed || sidebarLayout?.resizing) {
      if (sidebarLayout.collapsed && filterMenuRef.current?.contains(document.activeElement)) {
        sidebarRef.current?.parentElement?.querySelector<HTMLButtonElement>(".window-sidebar-toggle")
          ?.focus({ preventScroll: true });
      }
      pendingFilterFocus.current = null;
      setFilterOpen(false);
      setContextMenu(null);
    }
  }, [sidebarLayout?.collapsed, sidebarLayout?.resizing]);

  const allSessions = useMemo(
    () => independent.filter((session) => !session.hidden && !blocked.has(session.sessionId)),
    [independent, blocked],
  );

  const openProjectMenu = (event: SessionMenuEvent) => {
    const trigger = event.currentTarget.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
    if (!trigger) return;
    event.preventDefault();
    if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
  };
  const renderSharedProjectDeleteItem = (sharedProjectId: string, { close, triggerRef }: ActionMenuHandle) => (
    <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item context-menu__item--danger" onClick={() => {
      close(true);
      onProjectAction?.({ kind: "delete-shared", sharedProjectId, boundary: sharedCatalog.boundary, returnFocus: triggerRef.current });
    }}>
      <DeleteIcon size="sm" />删除共享项目
    </ActionMenuItem>
  );
  const openSessionMenu = useCallback((event: SessionMenuEvent, session: SessionSummary, projectId?: string) => {
    event.preventDefault();
    event.stopPropagation();
    const { pointer, rect, openedFromKeyboard, returnFocus } = getSessionMenuAnchor(event);
    setContextMenu({
      x: pointer?.x ?? rect.left,
      y: pointer?.y ?? rect.bottom + 4,
      sessionId: session.sessionId,
      sessionTitle: session.title || "未命名会话",
      isPinned: Boolean(session.pinned),
      isArchived: Boolean(session.archived),
      projectId,
      openedFromKeyboard,
      returnFocus,
    });
  }, []);

  const resolveSessionCwd = useCallback((sessionId: string) => (
    allSessions.find((session) => session.sessionId === sessionId)?.cwd
    ?? projects.find((project) => (
      project.conversations.some((conversation) => conversation.sessionId === sessionId)
      || project.plans.some((plan) => plan.sessionId === sessionId)
      || project.tasks.some((task) => task.sessionId === sessionId)
    ))?.cwd
  ), [allSessions, projects]);

  // Rename via EchoAgent's `echo.agent/session/rename`. EchoAgent broadcasts
  // SessionSummaryGenerated on success (agent://summary → store upsert); we also
  // update optimistically to avoid flicker.
  const handleRename = useCallback(async (sessionId: string, newTitle: string) => {
    const session = allSessions.find(s => s.sessionId === sessionId);
    const cwd = resolveSessionCwd(sessionId);
    try {
      if (onRenameSession) await onRenameSession(sessionId, newTitle, cwd);
      else {
        await agentRenameSession(sessionId, newTitle, cwd);
        if (session) upsertSession({ sessionId, title: newTitle });
        for (const project of useProjectsStore.getState().projects) {
          useProjectsStore.getState().updateConversationTitle(project.id, sessionId, newTitle);
        }
      }
    } catch (e) {
      onToast?.(`重命名失败：${String(e).replace(/^Error:\s*/, "")}`);
    }
  }, [allSessions, onRenameSession, onToast, resolveSessionCwd, upsertSession]);

  // Delete via EchoAgent's `echo.agent/session/delete` — removes the on-disk session
  // directory. Only drop the sidebar entry once the backend confirms.
  const handleDelete = useCallback(async (sessionId: string) => {
    const cwd = resolveSessionCwd(sessionId);
    if (onDeleteSession) return onDeleteSession(sessionId, cwd);
    await deleteSessionWithSideChats(sessionId, cwd, async (id, explicitCwd) => {
      const directory = resolveSessionCwd(id) ?? explicitCwd;
      const result = await agentDeleteSession(id, directory);
      onSessionDeleted?.(id);
      removeSession(id, directory);
      useProjectsStore.getState().removeSessionReferences(id);
      if (result?.memoryCleanupWarning) {
        onToast?.(`对话已删除，部分记忆未能清理，请到记忆页面检查。\n${result.memoryCleanupWarning}`);
      }
    });
  }, [onDeleteSession, onSessionDeleted, onToast, removeSession, resolveSessionCwd]);

  // Pin/unpin — EchoAgent-only state (~/.echo-agent/echoagent-state.json).
  const handlePin = useCallback(async (sessionId: string, pinned: boolean) => {
    try {
      const confirmed = await agentSetSessionPinned(sessionId, pinned);
      upsertSession({ sessionId, pinned: confirmed });
    } catch (e) {
      onToast?.(`置顶失败：${String(e).replace(/^Error:\s*/, "")}`);
    }
  }, [upsertSession, onToast]);

  // Archive — EchoAgent-only state. The complete catalog retains the row for
  // Settings management, while the sidebar deliberately hides it immediately.
  const archiveSession = useCallback(async (sessionId: string, archived: boolean, quiet = false) => {
    const session = allSessions.find((entry) => entry.sessionId === sessionId);
    const cwd = resolveSessionCwd(sessionId);
    if (onArchiveSession) {
      if (quiet) await onArchiveSession(sessionId, archived, cwd, true);
      else await onArchiveSession(sessionId, archived, cwd);
    }
    else {
      const next = await agentSetSessionArchived(sessionId, archived);
      if (session) upsertSession({ sessionId, archived: next });
      useProjectsStore.getState().setSessionArchived(sessionId, next);
      onSessionArchived?.(sessionId, next);
      if (next && !quiet) onToast?.("已归档，可在设置中恢复");
    }
  }, [allSessions, onArchiveSession, onSessionArchived, onToast, resolveSessionCwd, upsertSession]);

  const handleArchive = useCallback(async (sessionId: string, archived: boolean) => {
    try {
      await archiveSession(sessionId, archived);
    } catch (e) {
      onToast?.(`${archived ? "归档" : "恢复"}失败：${String(e).replace(/^Error:\s*/, "")}`);
    }
  }, [archiveSession, onToast]);

  const requestDeleteSession = useCallback((sessionId: string) => {
    // The confirmation dialog owns focus next; do not return it behind the modal.
    skipMenuFocusRestoreRef.current = true;
    requestConfirmation({
      title: "永久删除该任务？",
      description: SESSION_DELETION_NOTICE,
      confirmLabel: "删除",
      danger: true,
      returnFocus: contextMenu?.returnFocus,
      action: () => handleDelete(sessionId),
    });
  }, [contextMenu, handleDelete, requestConfirmation]);

  const detachFromProject = useCallback((projectId: string, sessionId: string) => {
    const project = useProjectsStore.getState().projects.find((item) => item.id === projectId);
    const session = allSessions.find((item) => item.sessionId === sessionId);
    const linkedItems = [
      ...(project?.plans.filter((item) => item.sessionId === sessionId).map((item) => item.title) ?? []),
      ...(project?.tasks.filter((item) => item.sessionId === sessionId).map((item) => item.title) ?? []),
    ];
    const perform = async () => {
      await useProjectsStore.getState().detachSessionFromProject(projectId, sessionId);
    };
    if (linkedItems.length > 0) {
      skipMenuFocusRestoreRef.current = true;
      requestConfirmation({
        title: `将“${session?.title || "未命名会话"}”移出项目？`,
        description: `将解除与“${linkedItems.join("”、“")}”的关联，保留工作项和对话记录。`,
        confirmLabel: "移出项目",
        returnFocus: contextMenu?.returnFocus,
        action: perform,
      });
      return;
    }
    void perform().catch((error) => onToast?.(`移出项目失败：${String(error).replace(/^Error:\s*/, "")}`));
  }, [allSessions, contextMenu, onToast, requestConfirmation]);

  const openMoveDialog = useCallback((sessionId: string) => {
    const session = allSessions.find((item) => item.sessionId === sessionId);
    if (!session) return;
    skipMenuFocusRestoreRef.current = true;
    setMoveDialog({ session, returnFocus: contextMenu?.returnFocus });
  }, [allSessions, contextMenu]);

  const moveToProject = useCallback(async (projectId: string) => {
    if (!moveDialog) return;
    const catalog = useSessionsStore.getState().independent;
    if (moveDialog.batch) {
      const sessions = moveDialog.batch.map(id => catalog.find(item => item.sessionId === id));
      if (!sessions.every((session): session is SessionSummary => !!session && canBatchManage(session))) {
        throw new Error("选中的任务状态已变化，请关闭后重新选择");
      }
      await useProjectsStore.getState().moveSessionsToProject(projectId, sessions);
      setSelectedTasks(new Set());
      setBatchMode(false);
      batchOriginId.current = undefined;
    } else {
      const session = catalog.find((item) => item.sessionId === moveDialog.session.sessionId);
      if (!session || session.hidden || session.archived) throw new Error("该会话已不在任务列表中，请刷新后重试");
      await useProjectsStore.getState().moveSessionToProject(projectId, session);
    }
    setProjectsOpen(true);
    setSectionExpanded("projects", true);
    setCollapsedProjects(current => current[projectId] ? { ...current, [projectId]: false } : current);
    setFocusMovedSessionId(moveDialog.session.sessionId);
  }, [moveDialog, setSectionExpanded, setProjectsOpen]);

  useEffect(() => {
    if (!focusMovedSessionId || moveDialog || !projectsOpen) return;
    const rows = sidebarRef.current?.querySelectorAll<HTMLElement>(".sidebar__conv[data-project-id]");
    const row = Array.from(rows ?? []).find((item) => item.dataset.sessionId === focusMovedSessionId);
    row?.querySelector<HTMLButtonElement>("button")?.focus();
    setFocusMovedSessionId(null);
  }, [focusMovedSessionId, moveDialog, projectsOpen, collapsedProjects, projects]);

  // A task row becomes a checkbox label in batch mode, so picking a task
  // anywhere on the row leaves the current conversation open.
  const renderConv = (s: SessionSummary, projectId?: string, taskSelected = false) => {
    const updateDate = s.updatedAt ? new Date(s.updatedAt) : undefined;
    const updated = updateDate ? relativeTime(updateDate, now) : "";
    const sessionTitle = s.title || "未命名会话";
    const continuation = s.continuation
      ? `接续自 ${allSessions.find(row => row.sessionId === s.continuation?.parentSessionId)?.title || s.continuation.parentTitle}`
      : s.sessionKind === "fork" ? "接续对话" : "";
    const statusLabel = s.status ? ACTIVE_STATUS_META[s.status]?.label : undefined;
    const description = [sessionTitle, continuation, statusLabel].filter(Boolean).join(" · ");
    // Keep actionable waiting states visible without reserving title space for time.
    const waiting = isWaitingForUser(s.status);
    const rowHint = [sessionTitle, continuation, statusLabel].filter(Boolean).join("\n");
    const active = taskSelected || (!activeNav && s.sessionId === currentSessionId);
    const selecting = batchMode && !projectId;
    const manageable = selecting && canBatchManage(s);
    const checked = manageable && selectedTasks.has(s.sessionId);
    const rowContent = (
      <span className="sidebar__conv-line">
        {selecting ? (
          <BatchCheckbox checked={checked} disabled={!manageable || batchBusy} label={`选择任务 ${sessionTitle}`}
            onChange={nextChecked => setSelectedTasks(previous => {
              const next = new Set(previous);
              if (nextChecked) next.add(s.sessionId);
              else next.delete(s.sessionId);
              return next;
            })} />
        ) : null}
        <span className="sidebar__conv-content">
          <span className="sidebar__conv-heading">
            <span className="sidebar__conv-title">{sessionTitle}</span>
            {s.pinned && <PinFilledIcon size="sm" className="sidebar__conv-pin" />}
            {!waiting && <SessionStatusIndicator status={s.status} />}
          </span>
          {waiting && <span className="sidebar__approval-status" role="img" aria-label={statusLabel}>{waitingMarker(s.status)}</span>}
        </span>
      </span>
    );
    return (
      <div
        key={s.sessionId}
        data-session-id={s.sessionId}
        data-project-id={projectId}
        className={
          "sidebar__conv" +
          (!selecting && active ? " sidebar__conv--active" : "") +
          (selecting ? " sidebar__conv--selecting" : "") +
          (checked ? " sidebar__conv--selected" : "") +
          (s.pinned ? " sidebar__conv--pinned" : "")
        }
        onContextMenu={selecting ? undefined : (event) => openSessionMenu(event, s, projectId)}
        onKeyDown={selecting ? undefined : (event) => {
          if (isSessionMenuShortcut(event)) openSessionMenu(event, s, projectId);
        }}
      >
        {selecting ? <label className="sidebar__conv-select" title={description} data-tip={rowHint}
          data-tip-meta={updated || undefined} data-tip-placement="right" data-tip-boundary=".sidebar">{rowContent}</label> : <InlineButton
          type="button"
          onClick={() => onSelect(s.sessionId, s.cwd)}
          title={description}
          data-tip={rowHint}
          data-tip-meta={updated || undefined}
          data-tip-placement="right"
          data-tip-boundary=".sidebar"
          aria-label={[description, updated].filter(Boolean).join(" · ")}
          aria-current={active ? "page" : undefined}
          className="sidebar__conv-select"
        >
          {rowContent}
        </InlineButton>}
        {!selecting && <InlineButton
          type="button"
          className="sidebar__conv-action"
          aria-label={`${sessionTitle}的会话操作`}
          aria-haspopup="menu"
          aria-expanded={contextMenu?.sessionId === s.sessionId}
          data-tip="会话操作"
          onClick={(event) => openSessionMenu(event, s, projectId)}
        >
          <MoreDotsIcon size="sm" />
        </InlineButton>}
      </div>
    );
  };

  const projectSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const project of projects) {
      for (const conversation of project.conversations) ids.add(conversation.sessionId);
      for (const plan of project.plans) if (plan.sessionId) ids.add(plan.sessionId);
      for (const task of project.tasks) if (task.sessionId) ids.add(task.sessionId);
    }
    return ids;
  }, [projects]);
  const sideChatLinks = useSessionsStore(state => state.sideChats);
  const taskSessions = useMemo(() => {
    const sideChats = new Set(Object.values(sideChatLinks ?? {}).flatMap(chat => chat.threads.map(thread => thread.childId).filter(Boolean)));
    return allSessions.filter(session => !session.assistantConversation && !projectSessionIds.has(session.sessionId)
      && !sideChats.has(session.sessionId));
  }, [allSessions, projectSessionIds, sideChatLinks]);
  const sessionSummaryById = useMemo(
    () => new Map(allSessions.map((session) => [session.sessionId, session])),
    [allSessions],
  );
  const hiddenSessionIds = useMemo(
    () => new Set(independent.filter((session) => session.hidden).map((session) => session.sessionId)),
    [independent],
  );
  // Keep the existing conversation row (and its session actions) when a task has one.
  // A task without a conversation opens its own details, never a synthetic session.
  const personalTasks = useMemo(() => {
    const result = new Map<string, { standalone: UnifiedTask[]; bySession: Map<string, string> }>();
    for (const project of projects) {
      if (!project.tasks.length && !project.conversations.length) continue;
      if (sharedCatalog.enabled && sharedProjectId(project, sharedCatalog.account)) continue;
      const conversations = new Set(project.conversations.map(item => item.sessionId));
      const standalone: UnifiedTask[] = [];
      const bySession = new Map<string, string>();
      for (const row of projectTaskRows(project, null, sharedCatalog.account, {}, undefined, undefined, independent)) {
        const task = row.local;
        if (!row.private || !task || task.scope === "shared" || task.originShared) continue;
        if (task.sharedTasks && !task.localTaskSource && Object.keys(task.sharedTasks).length) continue;
        if (row.sessionId) {
          if (blocked.has(row.sessionId) || hiddenSessionIds.has(row.sessionId) ||
            (sessionSummaryById.get(row.sessionId)?.archived ?? task.sessionArchived)) continue;
          if (conversations.has(row.sessionId) && !bySession.has(row.sessionId)) {
            bySession.set(row.sessionId, row.id);
            continue;
          }
        } else if (task.sessionArchived) continue;
        standalone.push(row);
      }
      result.set(project.id, { standalone: standalone.reverse(), bySession });
    }
    return result;
  }, [projects, sharedCatalog.enabled, sharedCatalog.account, independent, blocked, hiddenSessionIds, sessionSummaryById]);

  // Apply status + date filters only to active standalone tasks. Archived
  // sessions never return to the work sidebar until explicitly restored.
  const filteredIndependent = useMemo(
    () => filterSessions(taskSessions, filterStatus, filterDate),
    [taskSessions, filterStatus, filterDate],
  );
  const selectableTasks = useMemo(() => filteredIndependent.filter(canBatchManage), [filteredIndependent]);
  const batchSelection = selectableTasks.filter(session => selectedTasks.has(session.sessionId));
  useEffect(() => {
    if (!batchMode) return;
    setSelectedTasks(previous => {
      const next = new Set(selectableTasks.filter(session => previous.has(session.sessionId)).map(session => session.sessionId));
      return next.size === previous.size ? previous : next;
    });
  }, [batchMode, selectableTasks]);

  const startBatchMode = (sessionId: string) => {
    if (!selectableTasks.some(session => session.sessionId === sessionId)) return;
    skipMenuFocusRestoreRef.current = true;
    batchOriginId.current = sessionId;
    batchFocus.current = "enter";
    setSelectedTasks(new Set([sessionId]));
    setBatchMode(true);
  };

  const sortedTasks = sortPinnedFirst(filteredIndependent);
  const allSelected = selectableTasks.length > 0 && batchSelection.length === selectableTasks.length;
  const requestBatchAction = (action: "archive" | "delete", returnFocus: HTMLElement) => {
    const remove = action === "delete";
    const label = remove ? "永久删除" : "归档";
    const selected = batchSelection.slice();
    if (batchBusy || selected.length === 0) return;
    const done = new Set<string>();
    requestConfirmation({
      title: `${label} ${selected.length} 项任务？`,
      description: remove
        ? SESSION_DELETION_NOTICE
        : "任务将从侧栏隐藏，可在「设置 → 数据管理 → 已归档会话」恢复。",
      confirmLabel: remove ? "删除" : "归档",
      danger: remove,
      returnFocus,
      action: async () => {
        setBatchBusy(true);
        const failures: string[] = [];
        try {
          for (const item of selected) {
            if (done.has(item.sessionId)) continue;
            try {
              const live = useSessionsStore.getState().independent.find(session => session.sessionId === item.sessionId);
              const owned = useProjectsStore.getState().projects.some(project =>
                [project.conversations, project.plans, project.tasks].some(entries => entries.some(entry => entry.sessionId === item.sessionId)));
              if (!live || owned || !canBatchManage(live)) throw new Error("任务状态已变化");
              if (remove) await handleDelete(item.sessionId);
              else await archiveSession(item.sessionId, true, true);
              done.add(item.sessionId);
            } catch (error) {
              failures.push(`${item.title || "未命名会话"}：${String(error).replace(/^Error:\s*/, "")}`);
            }
          }
          if (failures.length) {
            setSelectedTasks(previous => new Set([...previous].filter(id => !done.has(id))));
            throw new Error(`已${label} ${done.size} 项，${failures.length} 项未完成。\n${failures.slice(0, 5).join("\n")}`);
          }
          exitBatchMode();
          onToast?.(`已${label} ${done.size} 项任务`);
        } finally {
          setBatchBusy(false);
        }
      },
    });
  };
  const scopedIndependentCount = taskSessions.filter((session) => !session.archived).length;
  const taskCount = hasFilter ? `${filteredIndependent.length}/${scopedIndependentCount}` : scopedIndependentCount;
  const taskHeading = <span title={sessionHistory?.hasMore ? "已加载的任务数量" : undefined}>任务 ({taskCount})</span>;
  const showEmptyTaskState = scopedIndependentCount === 0 && projectCount === 0
    && !sessionsLoading && !sessionsError && !hasFilter;
  const menuWorkspace = contextMenu ? sessionSummaryById.get(contextMenu.sessionId)?.cwd : undefined;
  const menuProjectId = contextMenu?.projectId;
  const menuTaskId = menuProjectId && personalTasks.get(menuProjectId)?.bySession.get(contextMenu.sessionId);

  const searchShortcut = useShortcut("search");
  const toggleShortcut = useShortcut("sidebar");
  const taskFilter = (
    <>
      <InlineButton
        ref={filterTriggerRef}
        type="button"
        className={`${registerWindowNavigation ? "sidebar__section-action" : "sidebar__icon-btn"} task-filter-trigger${hasFilter ? " task-filter-trigger--active" : ""}`}
        aria-label="筛选任务"
        data-tip={hasFilter ? "筛选任务（已启用）" : "筛选任务"}
        aria-haspopup="menu"
        aria-expanded={filterOpen}
        aria-controls={filterOpen ? "sidebar-task-filter-menu" : undefined}
        onClick={() => filterOpen ? setFilterOpen(false) : openFilter()}
        onKeyDown={(event) => {
          if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) {
            event.preventDefault();
            openFilter(event.key === "ArrowUp" ? "last" : "first");
          } else if (event.key === "Escape" && filterOpen) {
            event.preventDefault();
            setFilterOpen(false);
          }
        }}
      >
        <Settings2 size={16} strokeWidth={1.75} aria-hidden="true" />
        {hasFilter && <span className="task-filter-trigger__dot" />}
      </InlineButton>
      {filterOpen && createPortal(
        <div
          ref={filterMenuRef}
          id="sidebar-task-filter-menu"
          className="task-filter-popover"
          style={filterStyle}
          role="menu"
          aria-label="任务筛选"
          onKeyDown={(event) => {
            const dismiss = () => {
              setFilterOpen(false);
              filterTriggerRef.current?.focus({ preventScroll: true });
            };
            // Let native Tab continue relative to the trigger, not the portal.
            if (event.key === "Tab") dismiss();
            else handleMenuKeyDown(event, dismiss);
          }}
        >
          <TaskFilterMenu
            filterStatus={filterStatus}
            filterDate={filterDate}
            hasFilter={hasFilter}
            onSelectStatus={setFilterStatus}
            onSelectDate={setFilterDate}
            onClear={clearFilters}
            onOpenArchived={onOpenArchived && (() => {
              setFilterOpen(false);
              filterTriggerRef.current?.focus({ preventScroll: true });
              onOpenArchived();
            })}
          />
        </div>,
        document.body,
      )}
    </>
  );

  const account = <SidebarAccount key="account" onOpenOrganization={() => onNavigate("组织")} onToast={onToast} />;
  const footerTools = [
    <InlineButton key="notifications" className="sidebar__icon-btn" aria-label="通知" onClick={() => onPlaceholder("通知")}>
      <BellIcon size="md" />
    </InlineButton>,
    <InlineButton key="settings" className="sidebar__icon-btn" aria-label="设置" onClick={onOpenSettings}>
      <SettingsIcon size="md" />
    </InlineButton>,
  ];

  return (
    <>
    {registerWindowNavigation && <WindowSidebarNavigation
      collapsed={sidebarLayout?.collapsed ?? false}
      onToggle={() => sidebarLayout?.collapsed ? sidebarLayout.expandSidebar() : collapseSidebar?.()}
    />}
    <aside id="app-sidebar" ref={sidebarRef} className="sidebar" aria-hidden={Boolean(!registerWindowNavigation && sidebarLayout?.collapsed) || undefined}
      onKeyDown={event => {
        if (!batchMode || batchBusy || event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing
          || !event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        event.stopPropagation();
        exitBatchMode();
      }}>
      {registerWindowNavigation ? (
        <InlineButton type="button" className="sidebar__task-search" onClick={onOpenSearch} aria-label="搜索全部任务"
          data-tip={shortcutHint("搜索全部任务", searchShortcut)}>
          <SearchIcon size="md" />
          <span>搜索</span>
        </InlineButton>
      ) : (
        <div className={`sidebar__toolbar${IS_WINDOWS ? " sidebar__toolbar--branded" : ""}`} {...(IS_MACOS ? { "data-tauri-drag-region": true } : {})}>
          {IS_WINDOWS && (
            <span className="sidebar__logo sidebar__toolbar-brand"><span className="sidebar__logo-echo">Echo</span><span className="sidebar__logo-agent">Pilot</span></span>
          )}
          <div className="sidebar__toolbar-actions" role="group" aria-label="侧边栏工具">
            {collapseSidebar && <InlineButton
              type="button"
              className="sidebar__icon-btn"
              aria-label="收起侧边栏"
              aria-expanded="true"
              aria-controls="app-sidebar"
              data-tip={shortcutHint("收起侧边栏", toggleShortcut)}
              onClick={collapseSidebar}
            >
              <SidebarToggleIcon size="md" />
            </InlineButton>}
            <InlineButton type="button" className="sidebar__icon-btn" aria-label="搜索全部任务"
              data-tip={shortcutHint("搜索全部任务", searchShortcut)} onClick={onOpenSearch}>
              <SearchIcon size="md" />
            </InlineButton>
            {taskFilter}
          </div>
        </div>
      )}
      {!registerWindowNavigation && !IS_WINDOWS && (
        <div className="sidebar__logo-row" {...(IS_MACOS ? { "data-tauri-drag-region": true } : {})}>
          <div className="sidebar__logo-col" {...(IS_MACOS ? { "data-tauri-drag-region": true } : {})}>
            <span className="sidebar__logo"><span className="sidebar__logo-echo">Echo</span><span className="sidebar__logo-agent">Pilot</span></span>
          </div>
        </div>
      )}

      <nav className="sidebar__nav" aria-label="主导航">
        <InlineButton
          type="button"
          className="sidebar__nav-item sidebar__nav-item--new-task"
          aria-label="新建任务"
          data-tip={sidebarLayout?.collapsed ? "新建任务" : undefined}
          onClick={onNewSession}
        >
          <EchoNewTaskIcon size={18} />
          <span>新建任务</span>
        </InlineButton>
        {onOpenAssistant && <InlineButton id="sidebar-assistant-entry" type="button"
          className={"sidebar__nav-item" + (activeNav === "我的助理" ? " sidebar__nav-item--active" : "")}
          aria-label="Echo" aria-description={assistantUnread > 0 ? `${assistantUnread} 条未读消息` : undefined}
          aria-current={activeNav === "我的助理" ? "page" : undefined}
          data-tip={sidebarLayout?.collapsed ? "Echo" : undefined} onClick={onOpenAssistant}>
          <AssistantNavIcon size={18} aria-hidden="true" /><span>Echo</span>
          {assistantUnread > 0 && <span className="project-unread-badge" aria-hidden="true">{assistantUnread > 99 ? "99+" : assistantUnread}</span>}
        </InlineButton>}
        {menuLayout.primary.map(id => {
          const { label, route, icon: Icon } = SIDEBAR_MENU_ITEMS[id];
          const isActive = isSidebarMenuItemActive(id, activeNav);
          return (
            <InlineButton
              key={id}
              aria-label={label}
              aria-description={id === "automation" && automationStatus ? automationResultLabels[automationStatus] : undefined}
              aria-current={isActive ? "page" : undefined}
              data-tip={sidebarLayout?.collapsed ? label : undefined}
              title={!sidebarLayout?.collapsed && id === "capabilities" ? "管理专家、技能与连接器" : undefined}
              className={
                "sidebar__nav-item" +
                (isActive ? " sidebar__nav-item--active" : "")
              }
              onClick={() => navigateMenu(route)}
            >
              <Icon size={18} />
              <span>{label}</span>
              {id === "automation" && automationStatus && <AutomationNavStatus status={automationStatus} />}
            </InlineButton>
          );
        })}
        <MoreDropdown onNavigate={navigateMenu} activeNav={activeNav} items={menuLayout.more} automationStatus={automationStatus}
          onCreateProject={compact && onProjectAction ? () => onProjectAction({ kind: "create" }) : undefined}
          onCustomize={returnFocus => { menuReturnFocus.current = returnFocus; setCustomizingMenu(true); }} />
      </nav>
      {customizingMenu && <SidebarMenuCustomizer layout={menuLayout} returnFocus={menuReturnFocus.current}
        onSave={next => setMenuLayout(saveSidebarMenuLayout(next))}
        onClose={() => setCustomizingMenu(false)} />}

      <div ref={catalog.ref} className={`sidebar__content${batchMode ? " sidebar__content--batch" : ""}`}
        hidden={compact}
        data-catalog-ready={!batchMode && Object.keys(catalog.previews).length ? "" : undefined}>
        {sessionsError && (
          <div className="sidebar__empty" role="alert">
            <span>会话目录加载失败：{sessionsError}</span>
            {onRetrySessions && (
              <MaiaButton variant="ghost" type="button" className="btn btn--ghost" onClick={onRetrySessions}>
                重试
              </MaiaButton>
            )}
          </div>
        )}
        {sessionsLoading && (
          <div className="sidebar__empty" role="status">
            {independent.length === 0 ? "正在加载会话…" : "正在刷新会话…"}
          </div>
        )}
        {/* 项目分组: 仅展示真实项目实体。 */}
        {!batchMode && (projectCount > 0 || sharedCatalog.enabled || onProjectAction) && <div className="sidebar__list-section sidebar__list-section--projects">
        <div className="sidebar__section-head">
        <InlineButton
          id="sidebar-projects-heading"
          type="button"
          className="sidebar__section-label"
          aria-label="项目列表"
          aria-description={`${projectCount} 个项目${projectUnread > 0 ? `，${projectUnread} 条项目未读消息` : ""}`}
          aria-expanded={projectsOpen}
          aria-controls="sidebar-project-list"
          onClick={() => {
            if (projectsOpen) setSectionExpanded("projects", false);
            setProjectsOpen(!projectsOpen);
          }}
        >
          <span>项目 ({projectCount})</span>
          <ChevronDownIcon
            size="sm"
            aria-hidden="true"
            className={"sidebar__chevron" + (projectsOpen ? "" : " sidebar__chevron--collapsed")}
          />
          {projectUnread > 0 && <span className="project-unread-badge" aria-hidden="true">{projectUnread > 99 ? "99+" : projectUnread}</span>}
        </InlineButton>
        {(projectCount > 0 || projectScope !== "all") && <ActionMenu
          label="筛选项目" menuLabel="项目筛选"
          menuClassName="topbar-actions__menu sidebar__project-scope-menu"
          trigger={<><Settings2 size={16} strokeWidth={1.75} aria-hidden="true" />{projectScope !== "all" && <span className="task-filter-trigger__dot" />}</>}
          triggerClassName={`sidebar__section-action sidebar__section-action--hover${projectScope !== "all" ? " task-filter-trigger--active" : ""}`}
        >
          {({ close }) => PROJECT_SCOPES.map(({ id, label }) => <ActionMenuItem
            key={id} type="button" role="menuitemradio" aria-checked={projectScope === id} className="topbar-actions__item"
            onClick={() => {
              setProjectScope(id);
              setProjectsOpen(true);
              close(true);
            }}
          >
            <span>{label}</span>{projectScope === id && <Check size={15} aria-hidden="true" />}
          </ActionMenuItem>)}
        </ActionMenu>}
        {onProjectAction && <InlineButton type="button" className="sidebar__section-action sidebar__section-action--hover"
          aria-label="新建项目" data-tip="新建项目" onClick={() => onProjectAction({ kind: "create" })}>
          <AddIcon size="sm" />
        </InlineButton>}
        </div>
        {projectsOpen && (
          <SidebarCatalogList section="projects" catalog={catalog} label="项目列表">
            {visibleProjects.map((proj) => {
              const projectConversations = proj.conversations.filter((conversation) => (
                !(sessionSummaryById.get(conversation.sessionId)?.archived ?? conversation.archived)
                && !hiddenSessionIds.has(conversation.sessionId)
                && !blocked.has(conversation.sessionId)
              ));
              const tasks = personalTasks.get(proj.id);
              const standalone = tasks?.standalone ?? [];
              const hasTasks = projectConversations.length > 0 || standalone.length > 0;
              const open = hasTasks && !collapsedProjects[proj.id];
              const ProjectIcon = open ? FolderOpen : FolderClosed;
              const tasksId = `sidebar-project-conversations-${proj.id}`;
              const currentProject = activeNav === "项目" && projectView?.projectId === proj.id;
              const activeTaskId = currentProject && open && tasks ? projectView.taskId : undefined;
              const selected = currentProject && !activeTaskId;
              const sharedId = sharedCatalog.enabled ? sharedProjectId(proj, sharedCatalog.account) : undefined;
              const sharedProject = sharedId ? sharedCatalog.projects.find(project => project.id === sharedId) : undefined;
              const canRename = !sharedId || sharedProject?.role === "admin";
              const isSharedRecord = Boolean(sharedId || proj.sharedProjects && Object.keys(proj.sharedProjects).length);
              const projectDirectory = proj.cwd;
              return (
                <div key={proj.id} className="sidebar__node-wrap" data-catalog-project={proj.id} data-project-expanded={open || undefined}>
                  <div
                    className={"sidebar__node sidebar__node--project" + (selected ? " sidebar__node--active" : "")}
                    data-catalog-project-heading
                    title={proj.name}
                    onContextMenu={openProjectMenu}
                    onKeyDown={event => { if (isSessionMenuShortcut(event)) openProjectMenu(event); }}
                  >
                    {hasTasks && <InlineButton type="button" className="sidebar__node-disclosure"
                      aria-expanded={open} aria-controls={open ? tasksId : undefined}
                      aria-label={`${open ? "收起" : "展开"}${proj.name}的任务列表`}
                      data-tip={open ? "收起任务列表" : "展开任务列表"}
                      onClick={() => { cancelProjectOpen(); toggleProject(proj.id); }}>
                      <ProjectIcon size={18} strokeWidth={1.75} aria-hidden="true" />
                    </InlineButton>}
                    <InlineButton
                      type="button"
                      className="sidebar__node-open"
                      aria-current={selected ? "page" : undefined}
                      onBlur={cancelProjectOpen}
                      onClick={event => activateProjectName(event, proj.id, hasTasks)}
                    >
                      {!hasTasks && <FolderClosed size={18} strokeWidth={1.75} aria-hidden="true" />}
                      <span className="sidebar__node-name">{proj.name}</span>
                    </InlineButton>
                    {!!sharedProject?.unreadCount && <span className="project-unread-badge" aria-label={`${sharedProject.unreadCount} 条未读消息`}>
                      {sharedProject.unreadCount > 99 ? "99+" : sharedProject.unreadCount}
                    </span>}
                    {onProjectAction && <ActionMenu
                      label={`${proj.name} 项目操作`} menuLabel={`${proj.name} 项目菜单`}
                      trigger={<MoreDotsIcon size="sm" />}
                      triggerClassName="sidebar__node-action sidebar__node-action--more"
                    >
                      {({ close, triggerRef }) => <>
                        {onOpenProject && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => { close(true); onOpenProject(proj.id); }}>
                          <FolderOpen size={16} />打开项目
                        </ActionMenuItem>}
                        <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => {
                          close(true);
                          openWorkBackup({ mode: "export", projectId: proj.id });
                        }}><Download size={16} />备份项目…</ActionMenuItem>
                        <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => {
                          close(true);
                          openWorkBackup({ mode: "export", discussionId: proj.id });
                        }}><Download size={16} />备份本机讨论…</ActionMenuItem>
                        {canRename && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => { close(true); onProjectAction({ kind: "rename", projectId: proj.id }); }}>
                          <Pencil size={16} />重命名
                        </ActionMenuItem>}
                        {projectDirectory && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => {
                          close(true);
                          void openLocalPath(projectDirectory, { type: "directory", onToast });
                        }}>
                          <FolderClosed size={16} />打开工作文件夹
                        </ActionMenuItem>}
                        <div role="separator" className="context-menu__divider" />
                        <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item context-menu__item--danger"
                          onClick={() => { close(true); onProjectAction({ kind: "remove", projectId: proj.id }); }}>
                          <DeleteIcon size="sm" />{isSharedRecord ? "移除本机记录" : "删除项目"}
                        </ActionMenuItem>
                        {sharedProject?.role === "admin" && renderSharedProjectDeleteItem(sharedProject.id, { close, triggerRef })}
                      </>}
                    </ActionMenu>}
                    <InlineButton
                      type="button"
                      className="sidebar__node-action"
                      aria-label={`在${proj.name}中新建任务`}
                      data-tip="新建任务"
                      onClick={() => onOpenProjectDraft?.(proj.id)}
                    >
                      <SquarePen size={15} strokeWidth={1.75} aria-hidden="true" />
                    </InlineButton>
                  </div>
                  {open && (
                    <div id={tasksId} className="sidebar__children">
                      {standalone.map(row => {
                        const summary = row.sessionId ? sessionSummaryById.get(row.sessionId) : undefined;
                        const label = PROJECT_TASK_STATES[projectTaskState(row, summary)].label;
                        const active = activeTaskId === row.id;
                        const title = row.title || "未命名任务";
                        return <div key={`task:${row.id}`} data-project-id={proj.id} data-task-id={row.id}
                          className={`sidebar__conv${active ? " sidebar__conv--active" : ""}`}>
                          <InlineButton type="button" className="sidebar__conv-select" aria-current={active ? "page" : undefined}
                            aria-label={`${title} · ${label}`} data-tip={title} data-tip-meta={label}
                            data-tip-placement="right" data-tip-boundary=".sidebar"
                            onClick={() => onProjectAction?.({ kind: "task", projectId: proj.id, taskId: row.id })}>
                            <span className="sidebar__conv-line">
                              <span className="sidebar__conv-title">{title}</span>
                              <span className="sidebar__project-task-status">{label}</span>
                            </span>
                          </InlineButton>
                        </div>;
                      })}
                      {projectConversations.map((conversation) => {
                        const summary = sessionSummaryById.get(conversation.sessionId);
                        return renderConv({
                          sessionId: conversation.sessionId,
                          title: projectSessionTitle(summary?.title, conversation.title),
                          cwd: summary?.cwd || proj.cwd || "",
                          updatedAt: summary?.updatedAt || conversation.createdAt,
                          pinned: summary?.pinned,
                          archived: summary?.archived ?? conversation.archived,
                          status: summary?.status,
                        }, proj.id, !!activeTaskId && tasks?.bySession.get(conversation.sessionId) === activeTaskId);
                      })}
                    </div>
                  )}
                </div>
              );
            })}
            {visibleRemoteProjects.map(project => {
              const id = `shared:${project.id}`;
              const selected = activeNav === "项目" && projectView?.projectId === id;
              return <div key={id} className="sidebar__node-wrap" data-catalog-project={id}>
                <div className={"sidebar__node sidebar__node--project" + (selected ? " sidebar__node--active" : "")}
                  data-catalog-project-heading title={project.name}
                  onContextMenu={openProjectMenu}
                  onKeyDown={event => { if (isSessionMenuShortcut(event)) openProjectMenu(event); }}>
                  <InlineButton type="button" className="sidebar__node-open" aria-current={selected ? "page" : undefined}
                    onClick={() => onOpenProject?.(id)}>
                    <FolderClosed size={18} strokeWidth={1.75} aria-hidden="true" />
                    <span className="sidebar__node-name">{project.name}</span>
                  </InlineButton>
                  {!!project.unreadCount && <span className="project-unread-badge" aria-label={`${project.unreadCount} 条未读消息`}>
                    {project.unreadCount > 99 ? "99+" : project.unreadCount}
                  </span>}
                  {onProjectAction && project.role === "admin" && <ActionMenu
                    label={`${project.name} 项目操作`} menuLabel={`${project.name} 项目菜单`}
                    trigger={<MoreDotsIcon size="sm" />}
                    triggerClassName="sidebar__node-action sidebar__node-action--more"
                  >
                    {menu => renderSharedProjectDeleteItem(project.id, menu)}
                  </ActionMenu>}
                </div>
              </div>;
            })}
            {projectScope !== "all" && visibleProjectCount === 0 && <div className="sidebar__empty">没有匹配的项目</div>}
            {sharedCatalog.enabled && sharedCatalog.error && <div className="sidebar__empty" role="alert">
              <span>{sharedCatalog.error}</span>
              <MaiaButton variant="ghost" type="button" className="btn btn--ghost" onClick={() => void sharedCatalog.reload()}>重试共享项目</MaiaButton>
            </div>}
            {sharedCatalog.enabled && sharedCatalog.loading && projectCount === 0
              && <div className="sidebar__empty" role="status">正在加载共享项目…</div>}
          </SidebarCatalogList>
        )}
        </div>}

        <div className="sidebar__list-section sidebar__list-section--tasks">
        {(!showEmptyTaskState || registerWindowNavigation || batchMode) && <div className="sidebar__section-head">
          {batchMode ? <div className="sidebar__section-label sidebar__section-label--static">{taskHeading}</div> : <InlineButton
            ref={tasksHeadingRef}
            type="button"
            className="sidebar__section-label"
            aria-label="任务列表"
            aria-description={`已加载 ${scopedIndependentCount} 项任务${hasFilter ? `，匹配 ${filteredIndependent.length} 项` : ""}`}
            aria-expanded={tasksOpen}
            aria-controls="sidebar-task-list"
            onClick={() => {
              if (tasksOpen) setSectionExpanded("tasks", false);
              setTasksOpen(!tasksOpen);
            }}
          >
            {taskHeading}
            <ChevronDownIcon
              size="sm"
              aria-hidden="true"
              className={"sidebar__chevron" + (tasksOpen ? "" : " sidebar__chevron--collapsed")}
            />
          </InlineButton>}
          {registerWindowNavigation && taskFilter}
        </div>}
        {(tasksOpen || (!registerWindowNavigation && showEmptyTaskState)) && (
          <SidebarCatalogList section="tasks" catalog={catalog} label="任务列表" alwaysExpanded={batchMode}>
            {filteredIndependent.length === 0 && scopedIndependentCount > 0 && (
              <div className="sidebar__empty sidebar__empty--filter">{sessionHistory?.hasMore ? "已加载历史中没有匹配的任务" : "无匹配筛选条件的任务"}</div>
            )}
            {filteredIndependent.length === 0 && scopedIndependentCount === 0 && !sessionsLoading && (
              <div className={showEmptyTaskState ? "sidebar__empty-state" : "sidebar__empty"}>
                {sessionHistory?.hasMore ? "已加载历史中暂无任务" : "暂无任务"}
              </div>
            )}
            {sortedTasks.map(session => renderConv(session))}
          </SidebarCatalogList>
        )}
        {tasksOpen && sessionHistory?.hasMore && (
          <InlineButton type="button" className="sidebar__catalog-more sidebar__history-load"
            disabled={sessionHistory.loading || sessionsLoading}
            onClick={() => {
              if (!batchMode) setSectionExpanded("tasks", true);
              sessionHistory.loadMore();
            }}>
            {sessionHistory.loading ? "正在加载历史…" : "加载更多历史"}
          </InlineButton>
        )}
        {tasksOpen && sessionHistory?.incomplete && (
          <div className="sidebar__empty sidebar__history-status">
            <span role="status">部分历史暂未列出，可用搜索查找。</span>
            <MaiaButton variant="ghost" type="button" className="btn btn--ghost" disabled={sessionsLoading}
              onClick={sessionHistory.refresh}>刷新历史</MaiaButton>
          </div>
        )}
        </div>
      </div>

      {batchMode && <div className="sidebar__batch-bar" role="group" aria-label="批量任务操作" hidden={compact}>
        <div className="sidebar__batch-header">
          <label className="sidebar__batch-selection">
            <BatchCheckbox checked={allSelected} mixed={!allSelected && batchSelection.length > 0}
              label={allSelected ? "取消全选" : "全选可管理项"} disabled={!selectableTasks.length || batchBusy}
              onChange={checked => setSelectedTasks(checked ? new Set(selectableTasks.map(session => session.sessionId)) : new Set())} />
            <span>全选</span>
            <span className="sidebar__batch-count" role="status">已选 {batchSelection.length} 项</span>
          </label>
          <IconButton ref={batchExitRef} className="sidebar__batch-close" label="退出批量操作" title="退出批量操作 (Esc)"
            disabled={batchBusy} onClick={exitBatchMode}><CloseIcon size="sm" /></IconButton>
        </div>
        <div className="sidebar__batch-actions">
          <Button size="compact" className="sidebar__batch-action" disabled={!batchSelection.length || batchBusy}
            onClick={() => openWorkBackup({ mode: "export", sessionIds: batchSelection.map(s => s.sessionId) })}>
            <Download size={15} aria-hidden="true" />备份
          </Button>
          <Button size="compact" className="sidebar__batch-action" disabled={!batchSelection.length || batchBusy}
            onClick={event => requestBatchAction("archive", event.currentTarget)}><ArchiveIcon size="sm" />归档</Button>
          <Button size="compact" variant="danger" className="sidebar__batch-action" aria-label="永久删除" disabled={!batchSelection.length || batchBusy}
            onClick={event => requestBatchAction("delete", event.currentTarget)}><DeleteIcon size="sm" />删除</Button>
          <Button size="compact" variant="ghost" className="sidebar__batch-action"
            disabled={!batchSelection.length || batchBusy}
            onClick={event => setMoveDialog({ session: batchSelection[0], batch: batchSelection.map(session => session.sessionId), returnFocus: event.currentTarget })}>
            <FolderClosed size={15} aria-hidden="true" />移入项目
          </Button>
        </div>
      </div>}

      <div className="sidebar__footer">
        {compact ? [...footerTools, account] : [account, ...footerTools]}
      </div>

      {contextMenu && (
        <SessionContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          sessionId={contextMenu.sessionId}
          sessionTitle={contextMenu.sessionTitle}
          openedFromKeyboard={contextMenu.openedFromKeyboard}
          returnFocus={contextMenu.returnFocus}
          isPinned={contextMenu.isPinned}
          isArchived={contextMenu.isArchived}
          onClose={(restoreFocus = true) => {
            const returnFocus = contextMenu.returnFocus;
            const shouldRestoreFocus = restoreFocus && !skipMenuFocusRestoreRef.current;
            skipMenuFocusRestoreRef.current = false;
            setContextMenu(null);
            if (shouldRestoreFocus) requestAnimationFrame(() => returnFocus?.focus({ preventScroll: true }));
          }}
          onRename={handleRename}
          onDelete={requestDeleteSession}
          onPin={handlePin}
          onBackup={sessionId => openWorkBackup({ mode: "export", sessionIds: [sessionId] })}
          onBatch={!batchMode && !contextMenu.projectId && selectableTasks.some(session => session.sessionId === contextMenu.sessionId)
            ? startBatchMode : undefined}
          onArchive={handleArchive}
          onViewTask={menuTaskId && menuProjectId && onProjectAction
            ? () => onProjectAction({ kind: "task", projectId: menuProjectId, taskId: menuTaskId })
            : undefined}
          onDetach={contextMenu.projectId && !bound.has(contextMenu.sessionId)
            ? (sessionId) => detachFromProject(contextMenu.projectId!, sessionId)
            : undefined}
          onMoveToProject={!contextMenu.projectId && !bound.has(contextMenu.sessionId) ? openMoveDialog : undefined}
          onOpenWorkspace={menuWorkspace ? () => { void openSessionWorkspaceFolder(menuWorkspace, { onToast }); } : undefined}
          onWeixin={async (sessionId) => {
            try { onToast?.(await weixinHandoff(sessionId)); }
            catch (error) { onToast?.(`微信交接失败：${String(error).replace(/^Error:\s*/, "")}`); }
          }}
        />
      )}
      {moveDialog && (
        <MoveToProjectDialog
          sessionTitle={moveDialog.session.title || "未命名会话"}
          sessionCwd={moveDialog.batch ? "" : moveDialog.session.cwd}
          batchSize={moveDialog.batch?.length}
          projects={projects}
          returnFocus={moveDialog.returnFocus}
          onMove={moveToProject}
          onCreateProject={onProjectAction ? () => { setMoveDialog(null); onProjectAction({ kind: "create" }); } : undefined}
          onClose={() => setMoveDialog(null)}
        />
      )}
      {dialog}
    </aside>
    </>
  );
}
