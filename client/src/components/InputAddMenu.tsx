import { InlineButton } from "@/components/Button";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { ArrowLeft, AudioLines, BookOpen, ChevronRight, Paperclip, Plus, Settings, Upload } from "lucide-react";
import {
  AddIcon,
  ExpertTabIcon,
  SkillTabIcon,
  ConnectorTabIcon,
} from "@/foundation/components/Icon/icons";
import { skillsList, agentsList, mcpList } from "@/lib/agent-client";
import { CAPABILITY_SECTION_LABEL, type ComposerCapabilityDestination, type OpenComposerCapability } from "@/lib/capability-navigation";
import type { AgentEntry, McpServerEntry, SkillInfo } from "@/lib/types";
import { SIDEBAR_MENU_ITEMS } from "@/lib/sidebar-menu";
import { useKnowledgeSourceOptions, type KnowledgePickerOptions } from "./KnowledgePicker";

interface InputAddMenuProps {
  onPickFiles: () => void;
  filesOnly?: boolean;
  knowledge?: KnowledgePickerOptions;
  disabled?: boolean;
  /** Chat readiness may block actions while local meeting history remains accessible. */
  allowMeetingHistoryWhileDisabled?: boolean;
  onSelectExpert?: (agent: AgentEntry) => void;
  onSelectSkill?: (skillName: string, displayName?: string) => void;
  cwd?: string;
  onInstallSkill?: () => void;
  onOpenCapability?: OpenComposerCapability;
  meetingMinutesAvailable?: boolean;
  onOpenMeetingMinutes?: () => void;
}

type CatalogId = "experts" | "skills" | "connectors";
type SubmenuId = "knowledge-sources" | CatalogId;
type MenuItemId = "add-files" | "meeting-minutes" | SubmenuId;
type SubmenuStyle = CSSProperties & { "--iam-submenu-top": string };
type SubmenuSide = "left" | "right";

interface MenuItem {
  id: MenuItemId;
  label: string;
  icon: React.ReactNode;
  description?: string;
}

const SUBMENU_GAP = 4;
const SUBMENU_VIEWPORT_INSET = 8;
// Shared with CSS so we can choose explicit panel navigation before a hover opens it.
const SUBMENU_WIDTH_REM = 17.5;
const SUBMENU_CONTROLS = "button:not([disabled]), select:not([disabled])";

const ADD_FILES_ITEM: MenuItem = { id: "add-files", label: "添加文件", icon: <Paperclip size={16} /> };
const KNOWLEDGE_ITEM: MenuItem = { id: "knowledge-sources", label: "知识来源", icon: <BookOpen size={16} /> };

const MEETING_ITEM: MenuItem = {
  id: "meeting-minutes",
  label: SIDEBAR_MENU_ITEMS.meetings.label,
  description: "查看历史会议，录音、转写并生成纪要",
  icon: <AudioLines size={16} />,
};

const CATALOG_ITEMS: MenuItem[] = [
  { id: "experts", label: "专家", icon: <ExpertTabIcon size="md" /> },
  { id: "skills", label: "技能", icon: <SkillTabIcon size="md" /> },
  { id: "connectors", label: "连接器", icon: <ConnectorTabIcon size="md" /> },
];

function hasSubmenu(id: MenuItemId): id is SubmenuId {
  return id !== "add-files" && id !== "meeting-minutes";
}

function focusSubmenuItem(element: HTMLElement | null | undefined) {
  if (!element) return;
  // Native focus scrolling can move the entire chat when the menu extends
  // outside its composer. Reveal options only in the submenu's own scroller.
  element.focus({ preventScroll: true });
  const scroller = element.closest<HTMLElement>(".iam-submenu__scroll");
  if (!scroller) return;
  const item = element.getBoundingClientRect();
  const viewport = scroller.getBoundingClientRect();
  if (item.top < viewport.top) scroller.scrollTop += item.top - viewport.top;
  else if (item.bottom > viewport.bottom) scroller.scrollTop += item.bottom - viewport.bottom;
}

export function InputAddMenu({
  onPickFiles,
  filesOnly = false,
  knowledge,
  disabled = false,
  allowMeetingHistoryWhileDisabled = false,
  onSelectExpert,
  onSelectSkill,
  cwd,
  onInstallSkill,
  onOpenCapability,
  meetingMinutesAvailable = false,
  onOpenMeetingMinutes,
}: InputAddMenuProps) {
  const [open, setOpen] = useState(false);
  const mainMenuId = useId();
  const submenuId = useId();
  const [hoveredItem, setHoveredItem] = useState<SubmenuId | null>(null);
  const [submenuTop, setSubmenuTop] = useState(0);
  const [submenuSide, setSubmenuSide] = useState<SubmenuSide>("right");
  const [submenuLeft, setSubmenuLeft] = useState<number | null>(null);
  const [submenuPanel, setSubmenuPanel] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const mainMenuRef = useRef<HTMLDivElement>(null);
  const mainItemRefs = useRef(new Map<MenuItemId, HTMLButtonElement>());
  const submenuRef = useRef<HTMLDivElement>(null);
  const loadGenerationRef = useRef(0);
  const focusFirstItemOnOpenRef = useRef(false);
  const pendingSubmenuFocusRef = useRef(false);
  const pendingMainFocusRef = useRef<MenuItemId | null>(null);
  const previousPanelRef = useRef(false);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [experts, setExperts] = useState<AgentEntry[]>([]);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [connectors, setConnectors] = useState<McpServerEntry[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogErrors, setCatalogErrors] = useState<Partial<Record<CatalogId, string>>>({});
  const hasKnowledge = Boolean(knowledge && !filesOnly);
  const knowledgeSessionId = knowledge?.sessionId;
  const { selected, syncing, renderOptions } = useKnowledgeSourceOptions(hasKnowledge ? knowledge : undefined);
  const knowledgeCount = hasKnowledge ? selected.length : 0;
  const knowledgeDescription = knowledgeCount > 0 ? `已选择 ${knowledgeCount} 个知识来源` : undefined;
  const knowledgeDisabled = !hasKnowledge || knowledge?.disabled;
  const showingKnowledge = hoveredItem === "knowledge-sources" && !knowledgeDisabled;
  const hasMeetingHistory = Boolean(meetingMinutesAvailable && onOpenMeetingMinutes);
  const meetingHistoryOnly = disabled && allowMeetingHistoryWhileDisabled && hasMeetingHistory;
  const triggerDisabled = disabled && !meetingHistoryOnly;
  const fileItems = [ADD_FILES_ITEM];
  if (hasKnowledge) fileItems.push(KNOWLEDGE_ITEM);
  if (hasMeetingHistory) fileItems.push(MEETING_ITEM);
  const menuGroups = filesOnly ? [fileItems] : [fileItems, CATALOG_ITEMS];
  const flatItems = menuGroups.flat();
  const submenuAvailable = hoveredItem === "knowledge-sources" ? showingKnowledge : hoveredItem !== null;
  const showingPanel = submenuPanel && !disabled && submenuAvailable;
  const submenuLoading = showingKnowledge ? syncing : catalogLoading;

  const clearHoverTimers = useCallback(() => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    hoverTimerRef.current = null;
    leaveTimerRef.current = null;
  }, []);

  const loadData = useCallback(async () => {
    const generation = ++loadGenerationRef.current;
    setCatalogLoading(true);
    setCatalogErrors({});
    const [expertResult, skillResult, connectorResult] = await Promise.allSettled([
      agentsList(cwd),
      skillsList(cwd),
      mcpList(),
    ]);
    if (generation !== loadGenerationRef.current) return;

    const nextErrors: Partial<Record<CatalogId, string>> = {};
    if (expertResult.status === "fulfilled") setExperts(expertResult.value);
    else nextErrors.experts = "专家加载失败";
    if (skillResult.status === "fulfilled") {
      setSkills(skillResult.value.filter((skill) => skill.enabled));
    } else {
      nextErrors.skills = "技能加载失败";
    }
    if (connectorResult.status === "fulfilled") {
      setConnectors(connectorResult.value.filter((server) => server.enabled));
    } else {
      nextErrors.connectors = "连接器加载失败";
    }
    setCatalogErrors(nextErrors);
    setCatalogLoading(false);
  }, [cwd]);

  useLayoutEffect(() => {
    loadGenerationRef.current += 1;
    setExperts([]);
    setSkills([]);
    setCatalogErrors({});
  }, [cwd]);

  useEffect(() => {
    if (open && !meetingHistoryOnly) void loadData();
    if (meetingHistoryOnly) {
      loadGenerationRef.current += 1;
      setCatalogLoading(false);
      setHoveredItem(null);
      pendingSubmenuFocusRef.current = false;
      clearHoverTimers();
    }
  }, [open, meetingHistoryOnly, loadData, clearHoverTimers]);

  useEffect(() => {
    if (!open || !focusFirstItemOnOpenRef.current) return;
    mainItemRefs.current.get(meetingHistoryOnly ? "meeting-minutes" : "add-files")?.focus({ preventScroll: true });
    focusFirstItemOnOpenRef.current = false;
  }, [open, meetingHistoryOnly]);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        clearHoverTimers();
        focusFirstItemOnOpenRef.current = false;
        pendingSubmenuFocusRef.current = false;
        setOpen(false);
        setHoveredItem(null);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, clearHoverTimers]);

  useEffect(() => {
    if (!triggerDisabled) return;
    clearHoverTimers();
    focusFirstItemOnOpenRef.current = false;
    setOpen(false);
    setHoveredItem(null);
  }, [triggerDisabled, clearHoverTimers]);

  useLayoutEffect(() => {
    clearHoverTimers();
    setHoveredItem((current) => current === "knowledge-sources" ? null : current);
  }, [clearHoverTimers, knowledgeDisabled, knowledgeSessionId]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        clearHoverTimers();
        focusFirstItemOnOpenRef.current = false;
        pendingSubmenuFocusRef.current = false;
        setOpen(false);
        setHoveredItem(null);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, clearHoverTimers]);

  // Cleanup timers
  useEffect(() => {
    return () => {
      loadGenerationRef.current += 1;
      clearHoverTimers();
    };
  }, [clearHoverTimers]);

  const handleItemEnter = (id: MenuItemId) => {
    if (leaveTimerRef.current) { clearTimeout(leaveTimerRef.current); leaveTimerRef.current = null; }
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    if (disabled || !hasSubmenu(id) || (id === "knowledge-sources" && knowledgeDisabled)) {
      setHoveredItem(null);
      return;
    }
    // A replacement panel must never appear underneath a hovering pointer.
    if (submenuPanel) return;
    hoverTimerRef.current = setTimeout(() => openSubmenu(id), 150);
  };

  const handleItemLeave = () => {
    if (hoverTimerRef.current) { clearTimeout(hoverTimerRef.current); hoverTimerRef.current = null; }
    handleSubmenuLeave();
  };

  const handleSubmenuEnter = () => {
    if (leaveTimerRef.current) { clearTimeout(leaveTimerRef.current); leaveTimerRef.current = null; }
  };

  const handleSubmenuLeave = () => {
    if (submenuPanel) return;
    handleSubmenuEnter();
    leaveTimerRef.current = setTimeout(() => {
      // The organization scope list is portalled outside the submenu.
      if (!submenuRef.current?.querySelector('select[aria-expanded="true"]')) setHoveredItem(null);
    }, 200);
  };

  const close = (restoreFocus = true) => {
    clearHoverTimers();
    focusFirstItemOnOpenRef.current = false;
    pendingSubmenuFocusRef.current = false;
    pendingMainFocusRef.current = null;
    setOpen(false);
    setHoveredItem(null);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  };

  const returnToMainMenu = () => {
    clearHoverTimers();
    pendingSubmenuFocusRef.current = false;
    pendingMainFocusRef.current = hoveredItem;
    setHoveredItem(null);
  };

  useLayoutEffect(() => {
    if (!open || hoveredItem || !pendingMainFocusRef.current) return;
    mainItemRefs.current.get(pendingMainFocusRef.current)?.focus({ preventScroll: true });
    pendingMainFocusRef.current = null;
  }, [open, hoveredItem]);

  const focusSubmenu = () => {
    pendingSubmenuFocusRef.current = true;
    window.requestAnimationFrame(() => {
      if (!pendingSubmenuFocusRef.current) return;
      const firstItem = submenuRef.current?.querySelector(".iam-submenu__scroll")?.querySelector<HTMLElement>(SUBMENU_CONTROLS);
      if (firstItem) {
        focusSubmenuItem(firstItem);
        pendingSubmenuFocusRef.current = false;
      } else {
        focusSubmenuItem(submenuRef.current?.querySelector<HTMLButtonElement>('.iam-sub-back, .iam-submenu__actions button') ?? submenuRef.current);
      }
    });
  };

  useEffect(() => {
    if (!hoveredItem || submenuLoading || !pendingSubmenuFocusRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      if (!pendingSubmenuFocusRef.current) return;
      const firstItem = submenuRef.current?.querySelector(".iam-submenu__scroll")?.querySelector<HTMLElement>(SUBMENU_CONTROLS);
      focusSubmenuItem(firstItem ?? submenuRef.current?.querySelector<HTMLButtonElement>('.iam-sub-back, .iam-submenu__actions button') ?? submenuRef.current);
      pendingSubmenuFocusRef.current = false;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [catalogErrors, connectors, experts, hoveredItem, skills, submenuLoading]);

  const openSubmenu = (id: SubmenuId, moveFocus = false) => {
    if (disabled || (id === "knowledge-sources" && knowledgeDisabled)) return;
    clearHoverTimers();
    if (hoveredItem !== id) {
      pendingSubmenuFocusRef.current = false;
      setSubmenuTop(mainItemRefs.current.get(id)?.offsetTop ?? 0);
      setHoveredItem(id);
    }
    if (moveFocus || submenuPanel) focusSubmenu();
  };

  const updateSubmenuPosition = useCallback(() => {
    const popover = popoverRef.current;
    if (!popover) return;
    const popoverRect = popover.getBoundingClientRect();
    const fontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const submenu = submenuRef.current;
    const submenuWidth = submenu?.getBoundingClientRect().width || submenu?.offsetWidth
      || Math.min(SUBMENU_WIDTH_REM * fontSize, window.innerWidth - SUBMENU_VIEWPORT_INSET * 2);
    const roomOnRight = window.innerWidth
      - SUBMENU_VIEWPORT_INSET
      - popoverRect.right
      - SUBMENU_GAP;
    const roomOnLeft = popoverRect.left - SUBMENU_VIEWPORT_INSET - SUBMENU_GAP;
    const nextPanel = Math.max(roomOnRight, roomOnLeft) < submenuWidth;
    if (nextPanel && submenu && mainMenuRef.current?.contains(document.activeElement)) {
      pendingSubmenuFocusRef.current = true;
    }
    setSubmenuPanel(nextPanel);
    if (nextPanel && hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (nextPanel && leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    const nextSide: SubmenuSide = roomOnRight >= submenuWidth || roomOnRight >= roomOnLeft
      ? "right"
      : "left";
    setSubmenuSide((current) => current === nextSide ? current : nextSide);
    if (!hoveredItem || !submenu) return;
    const anchor = mainItemRefs.current.get(hoveredItem);
    if (!anchor) return;
    const originTop = nextPanel ? 0 : popoverRect.top + popover.clientTop;
    const submenuHeight = Math.max(submenu.offsetHeight, submenu.getBoundingClientRect().height);
    const preferredTop = nextPanel ? popoverRect.bottom - popover.clientTop - submenuHeight : anchor.offsetTop;
    const minTop = SUBMENU_VIEWPORT_INSET - originTop;
    const maxTop = window.innerHeight - SUBMENU_VIEWPORT_INSET - originTop - submenuHeight;
    setSubmenuTop(Math.max(minTop, Math.min(preferredTop, Math.max(minTop, maxTop))));
    const nextLeft = nextPanel
      ? Math.max(
        SUBMENU_VIEWPORT_INSET,
        Math.min(popoverRect.left, window.innerWidth - SUBMENU_VIEWPORT_INSET - submenuWidth),
      )
      : null;
    setSubmenuLeft((current) => current === nextLeft ? current : nextLeft);
  }, [hoveredItem]);

  useLayoutEffect(() => {
    if (!open) return;

    updateSubmenuPosition();
    const frame = window.requestAnimationFrame(updateSubmenuPosition);
    window.addEventListener("resize", updateSubmenuPosition);
    window.addEventListener("scroll", updateSubmenuPosition, true);
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(updateSubmenuPosition);
    if (submenuRef.current) observer?.observe(submenuRef.current);
    if (popoverRef.current) observer?.observe(popoverRef.current);
    if (containerRef.current?.parentElement) observer?.observe(containerRef.current.parentElement);

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", updateSubmenuPosition);
      window.removeEventListener("scroll", updateSubmenuPosition, true);
      observer?.disconnect();
    };
  }, [open, catalogErrors, catalogLoading, connectors.length, experts.length, hoveredItem, skills.length, submenuPanel, updateSubmenuPosition]);

  useLayoutEffect(() => {
    // Resizing a flyout into a panel hides its parent; carry keyboard focus with it.
    const wasPanel = previousPanelRef.current;
    previousPanelRef.current = showingPanel;
    if (hoveredItem && (
      (showingPanel && (pendingSubmenuFocusRef.current || mainMenuRef.current?.contains(document.activeElement)))
      || (wasPanel && !showingPanel && document.activeElement === document.body)
    )) focusSubmenu();
  }, [showingPanel]);

  const handleItemClick = (id: MenuItemId, moveFocusToSubmenu = false) => {
    if (disabled && (!meetingHistoryOnly || id !== "meeting-minutes")) return;
    if (id === "add-files") {
      close();
      onPickFiles();
      return;
    }
    if (id === "meeting-minutes") {
      close(false);
      onOpenMeetingMinutes?.();
      return;
    }
    openSubmenu(id, moveFocusToSubmenu);
  };

  const handleTriggerClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (triggerDisabled) return;
    event.stopPropagation();
    clearHoverTimers();
    pendingSubmenuFocusRef.current = false;
    const openedFromKeyboard = event.detail === 0;
    setHoveredItem(null);
    setOpen((current) => {
      const willOpen = !current;
      focusFirstItemOnOpenRef.current = willOpen && openedFromKeyboard;
      return willOpen;
    });
  };

  const handleMainKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    item: MenuItem,
  ) => {
    const enabledItems = flatItems.filter(({ id }) => !mainItemRefs.current.get(id)?.disabled);
    const index = enabledItems.findIndex(({ id }) => id === item.id);
    const focusAt = (nextIndex: number) => {
      if (enabledItems.length === 0) return;
      const normalized = (nextIndex + enabledItems.length) % enabledItems.length;
      mainItemRefs.current.get(enabledItems[normalized].id)?.focus({ preventScroll: true });
    };
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusAt(index + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusAt(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusAt(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusAt(enabledItems.length - 1);
    } else if (hasSubmenu(item.id) && ["ArrowRight", "Enter", " "].includes(event.key)) {
      event.preventDefault();
      openSubmenu(item.id, true);
    }
  };

  const handleSubmenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || (event.target instanceof HTMLSelectElement
      && event.target.getAttribute("aria-expanded") === "true")) return;
    const items = Array.from(
      submenuRef.current?.querySelectorAll<HTMLElement>(SUBMENU_CONTROLS) ?? [],
    );
    const index = items.indexOf(document.activeElement as HTMLElement);
    const focusAt = (nextIndex: number) => {
      if (items.length === 0) return;
      focusSubmenuItem(items[(nextIndex + items.length) % items.length]);
    };
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusAt(index + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusAt(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusAt(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusAt(items.length - 1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      returnToMainMenu();
    }
  };

  const handleSelectExpert = (agent: AgentEntry) => {
    if (disabled) return;
    close();
    onSelectExpert?.(agent);
  };

  const handleSelectSkill = (skill: SkillInfo) => {
    if (disabled) return;
    close();
    onSelectSkill?.(skill.name, skill.displayName);
  };

  const runCatalogAction = (action: () => void) => {
    if (disabled) return;
    close();
    action();
  };

  const openCapability = (destination: ComposerCapabilityDestination) => {
    if (onOpenCapability) runCatalogAction(() => onOpenCapability(destination, cwd));
  };

  const renderCatalogState = (id: CatalogId, hasItems: boolean, emptyLabel: string) => {
    const error = catalogErrors[id];
    if (error) {
      return (
        <div className="iam-sub-state iam-sub-state--error" role="none">
          <span role="alert">{error}，请重试。</span>
          <InlineButton type="button" className="iam-sub-retry" role="menuitem" onClick={() => {
            pendingSubmenuFocusRef.current = true;
            void loadData();
          }}>
            重试
          </InlineButton>
        </div>
      );
    }
    if (!hasItems && catalogLoading) {
      return <div className="iam-sub-empty" role="status">正在加载…</div>;
    }
    if (!hasItems) return <div className="iam-sub-empty">{emptyLabel}</div>;
    return null;
  };

  const renderSubmenu = () => {
    if (disabled || !hoveredItem || !submenuAvailable) return null;

    const label = flatItems.find((item) => item.id === hoveredItem)?.label;
    let items: React.ReactNode = null;
    let actions: React.ReactNode = null;

    if (showingKnowledge) items = renderOptions(() => close(false));

    if (hoveredItem === "experts") {
      items = (
        <>
          {renderCatalogState("experts", experts.length > 0, "暂无已安装专家")}
          {experts.map((e) => (
          <InlineButton
            key={e.path || e.name}
            type="button"
            className="iam-sub-item"
            role="menuitem"
            onClick={() => handleSelectExpert(e)}
          >
            <span className="iam-sub-avatar" aria-hidden="true">{(e.name || "?")[0]}</span>
            <span className="iam-sub-text">
              <span className="iam-sub-name">{e.name}</span>
              {e.description && <span className="iam-sub-desc">{e.description.slice(0, 40)}</span>}
            </span>
          </InlineButton>
          ))}
        </>
      );
      if (onOpenCapability) actions = <>
        <InlineButton type="button" className="iam-sub-action" role="menuitem" onClick={() => openCapability({ route: CAPABILITY_SECTION_LABEL, create: true })}>
          <Plus size={16} aria-hidden="true" />创建专家
        </InlineButton>
        <InlineButton type="button" className="iam-sub-action" role="menuitem" onClick={() => openCapability({ route: CAPABILITY_SECTION_LABEL })}>
          <Settings size={16} aria-hidden="true" />管理专家
        </InlineButton>
      </>;
    }

    if (hoveredItem === "skills") {
      items = (
        <>
          {renderCatalogState("skills", skills.length > 0, "暂无已启用技能")}
          {skills.map((s) => (
          <InlineButton
            key={s.name}
            type="button"
            className="iam-sub-item"
            role="menuitem"
            onClick={() => handleSelectSkill(s)}
          >
            <SkillTabIcon size="sm" />
            <span className="iam-sub-text">
              <span className="iam-sub-name">{s.displayName || s.name}</span>
              {s.description && <span className="iam-sub-desc">{s.description.slice(0, 40)}</span>}
            </span>
          </InlineButton>
          ))}
        </>
      );
      if (onInstallSkill || onOpenCapability) actions = <>
        {onInstallSkill && <InlineButton type="button" className="iam-sub-action" role="menuitem" onClick={() => runCatalogAction(onInstallSkill)}>
          <Upload size={16} aria-hidden="true" />从本地添加技能
        </InlineButton>}
        {onOpenCapability && <InlineButton type="button" className="iam-sub-action" role="menuitem" onClick={() => openCapability({ route: "技能" })}>
          <Settings size={16} aria-hidden="true" />管理技能
        </InlineButton>}
      </>;
    }

    if (hoveredItem === "connectors") {
      items = (
        <>
          {renderCatalogState("connectors", connectors.length > 0, "暂无已启用连接器")}
          {connectors.slice(0, 8).map((server) => (
              <InlineButton
                key={server.name}
                type="button"
                className="iam-sub-item"
                role="menuitem"
                onClick={() => openCapability({ route: "连接器", serverName: server.name })}
              >
                <ConnectorTabIcon size="sm" />
                <span className="iam-sub-text">
                  <span className="iam-sub-name">{server.name}</span>
                  {server.target && <span className="iam-sub-desc">{server.target}</span>}
                </span>
              </InlineButton>
            ))}
        </>
      );
      if (onOpenCapability) actions = <>
        <InlineButton type="button" className="iam-sub-action" role="menuitem" onClick={() => openCapability({ route: "连接器", configure: true })}>
          <Settings size={16} aria-hidden="true" />配置连接器
        </InlineButton>
        <InlineButton type="button" className="iam-sub-action" role="menuitem" onClick={() => openCapability({ route: "连接器" })}>
          <ConnectorTabIcon size="sm" />管理连接器
        </InlineButton>
      </>;
    }

    if (!items) return null;

    return (
      <div
        id={submenuId}
        className={`iam-submenu iam-submenu--${submenuSide}${submenuPanel ? " iam-submenu--panel" : ""}`}
        style={{
          "--iam-submenu-top": `${submenuTop}px`,
          left: submenuLeft ?? undefined,
          right: submenuLeft === null ? undefined : "auto",
        } as SubmenuStyle}
        role="menu"
        tabIndex={-1}
        aria-label={showingKnowledge ? "选择知识来源" : `${label}子菜单`}
        aria-busy={showingKnowledge ? syncing : undefined}
        ref={submenuRef}
        onKeyDown={handleSubmenuKeyDown}
        onMouseEnter={handleSubmenuEnter}
        onMouseLeave={handleSubmenuLeave}
      >
        {submenuPanel && <div className="iam-submenu__header">
          <InlineButton type="button" className="iam-sub-back" role="menuitem" aria-label="返回添加菜单" onClick={returnToMainMenu}>
            <ArrowLeft size={16} />返回
          </InlineButton>
          <span className="iam-submenu__title">{label}</span>
        </div>}
        <div className={`iam-submenu__scroll${showingKnowledge ? " iam-submenu__scroll--knowledge" : ""}`}>{items}</div>
        {actions && <div className="iam-submenu__actions" role="group" aria-label="目录操作">{actions}</div>}
      </div>
    );
  };

  return (
    <div className="iam-wrap" ref={containerRef} style={{ "--iam-catalog-width": `${SUBMENU_WIDTH_REM}rem` } as CSSProperties}
      onKeyDown={(event) => {
        // Continue normal Tab navigation from the trigger after dismissing the menu.
        if (event.key === "Tab") close();
      }}>
      <InlineButton
        type="button"
        className="echo-composer__add"
        onClick={handleTriggerClick}
        disabled={triggerDisabled}
        aria-label="添加"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? (showingPanel ? submenuId : mainMenuId) : undefined}
        aria-description={knowledgeDescription}
        title={hasKnowledge ? "添加文件、知识来源或工具" : "添加文件、工具或扩展能力"}
        ref={triggerRef}
      >
        <AddIcon size="md" />
        {hasKnowledge && knowledgeCount > 0 && <span className="iam-knowledge-indicator" aria-hidden="true" />}
      </InlineButton>

      {open && !triggerDisabled && (
        <div
          className={`iam-popover${showingPanel ? " iam-popover--catalog" : ""}`}
          id={mainMenuId}
          role={showingPanel ? "presentation" : "menu"}
          aria-label={showingPanel ? undefined : "添加内容"}
          ref={popoverRef}
          onMouseDown={(event) => {
            if (event.button !== 0) return;
            const button = event.target instanceof Element ? event.target.closest("button") : null;
            if (!button || button.disabled) return;
            // Native pointer focus scrolls clipped composer ancestors too.
            // Keep focus visible without moving the workbench before click.
            event.preventDefault();
            button.focus({ preventScroll: true });
          }}
        >
          <div className="iam-main-menu" ref={mainMenuRef} aria-hidden={showingPanel || undefined}>
          {menuGroups.map((group, gi) => (
            <div key={gi}>
              {gi > 0 && <div className="iam-divider" />}
              <div className="iam-group">
                {group.map((item) => {
                  const isKnowledge = item.id === "knowledge-sources";
                  const itemDisabled = (meetingHistoryOnly && item.id !== "meeting-minutes") || (isKnowledge && knowledgeDisabled);
                  const isSubmenu = hasSubmenu(item.id);
                  return (
                  <InlineButton
                    type="button"
                    key={item.id}
                    className={
                      "iam-item"
                      + (hoveredItem === item.id ? " iam-item--active" : "")
                      + (itemDisabled ? " iam-item--disabled" : "")
                    }
                    onMouseEnter={() => handleItemEnter(item.id)}
                    onMouseLeave={handleItemLeave}
                    onClick={(event) => handleItemClick(item.id, event.detail === 0)}
                    disabled={itemDisabled}
                    role="menuitem"
                    aria-haspopup={isSubmenu ? "menu" : undefined}
                    aria-expanded={isSubmenu ? hoveredItem === item.id && !itemDisabled : undefined}
                    aria-controls={isSubmenu && hoveredItem === item.id && !itemDisabled ? submenuId : undefined}
                    data-tip={item.description}
                    aria-description={isKnowledge ? knowledgeDescription : item.description}
                    ref={(element) => {
                      if (element) mainItemRefs.current.set(item.id, element);
                      else mainItemRefs.current.delete(item.id);
                    }}
                    onKeyDown={(event) => handleMainKeyDown(event, item)}
                  >
                    <span className="iam-item__icon">{item.icon}</span>
                    <span className="iam-item__label">{item.label}</span>
                    {isKnowledge && knowledgeCount > 0 && <span className="iam-knowledge-count" aria-hidden="true">已选 {knowledgeCount}</span>}
                    {isSubmenu && (
                      <span className="iam-item__chevron">
                        <ChevronRight size={14} strokeWidth={1.5} />
                      </span>
                    )}
                  </InlineButton>
                  );
                })}
              </div>
            </div>
          ))}
          </div>
          {renderSubmenu()}
        </div>
      )}
    </div>
  );
}
