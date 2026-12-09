import {
  BuildingIcon, EchoExpertNavIcon,
  MoreMenuImaKnowledgeIcon,
} from "@/foundation/components/Icon/icons";
import { AudioLines, Timer } from "lucide-react";
import { createIcon } from "@/foundation/components/Icon/Icon";
import { CAPABILITY_SECTION_LABEL, isCapabilityView } from "./capability-navigation";

const MeetingNavIcon = createIcon(AudioLines, { strokeWidth: "var(--echo-icon-stroke-width, 1.75)" });
const TimerNavIcon = createIcon(Timer, { strokeWidth: "var(--echo-icon-stroke-width, 1.75)" });

export const SIDEBAR_MENU_ITEMS = {
  organization: { label: "组织", route: "组织", icon: BuildingIcon },
  meetings: { label: "会议纪要", route: "录音转写", icon: MeetingNavIcon },
  capabilities: { label: CAPABILITY_SECTION_LABEL, route: "专家·技能·连接器", icon: EchoExpertNavIcon },
  knowledge: { label: "知识库", route: "知识库", icon: MoreMenuImaKnowledgeIcon },
  automation: { label: "定时任务", route: "自动化", icon: TimerNavIcon },
} as const;

export type SidebarMenuId = keyof typeof SIDEBAR_MENU_ITEMS;
export type SidebarMenuGroup = "primary" | "more";
export type SidebarMenuLayout = Record<SidebarMenuGroup, SidebarMenuId[]>;
export const SIDEBAR_MENU_STORAGE_KEY = "echoagent.sidebar-menu.v1";
const SIDEBAR_MENU_LAYOUT_VERSION = 2;

const DEFAULT_LAYOUT: SidebarMenuLayout = {
  primary: ["capabilities", "meetings"],
  more: ["organization", "knowledge", "automation"],
};

/** Keep every available destination exactly once, including after upgrades. */
export function normalizeSidebarMenuLayout(value: unknown): SidebarMenuLayout {
  const source = value && typeof value === "object" ? value as Partial<SidebarMenuLayout> : {};
  const seen = new Set<SidebarMenuId>();
  const layout: SidebarMenuLayout = { primary: [], more: [] };
  for (const group of ["primary", "more"] as const) {
    const entries = Array.isArray(source[group]) ? source[group] : [];
    for (const id of entries) {
      if (typeof id === "string" && Object.prototype.hasOwnProperty.call(SIDEBAR_MENU_ITEMS, id) && !seen.has(id)) {
        seen.add(id);
        layout[group].push(id);
      }
    }
  }
  for (const group of ["primary", "more"] as const) {
    for (const id of DEFAULT_LAYOUT[group]) {
      if (!seen.has(id)) layout[group].push(id);
    }
  }
  return layout;
}

export function loadSidebarMenuLayout(): SidebarMenuLayout {
  try {
    const saved = JSON.parse(localStorage.getItem(SIDEBAR_MENU_STORAGE_KEY) ?? "null");
    const layout = normalizeSidebarMenuLayout(saved);
    // Adopt the new defaults for installs that saved the previous default layout.
    if (saved?.version === undefined
      && layout.primary.join(",") === "organization,meetings,capabilities"
      && layout.more.join(",") === "knowledge,automation") {
      return normalizeSidebarMenuLayout(null);
    }
    return layout;
  } catch {
    return normalizeSidebarMenuLayout(null);
  }
}

export function saveSidebarMenuLayout(layout: SidebarMenuLayout): SidebarMenuLayout {
  const normalized = normalizeSidebarMenuLayout(layout);
  // Let the editor report storage failures rather than claim the preference was saved.
  localStorage.setItem(SIDEBAR_MENU_STORAGE_KEY, JSON.stringify({ ...normalized, version: SIDEBAR_MENU_LAYOUT_VERSION }));
  return normalized;
}

/** `index` is an insertion boundary in the original target list. */
export function moveSidebarMenuItem(
  layout: SidebarMenuLayout, id: SidebarMenuId, group: SidebarMenuGroup,
  index = layout[group].length,
): SidebarMenuLayout {
  const previousIndex = layout[group].indexOf(id);
  const next = {
    primary: layout.primary.filter(item => item !== id),
    more: layout.more.filter(item => item !== id),
  };
  const insertion = previousIndex >= 0 && previousIndex < index ? index - 1 : index;
  next[group].splice(Math.max(0, Math.min(insertion, next[group].length)), 0, id);
  return next;
}

export function isSidebarMenuItemActive(id: SidebarMenuId, activeNav: string): boolean {
  return activeNav === SIDEBAR_MENU_ITEMS[id].route
    || (id === "capabilities" && isCapabilityView(activeNav));
}
