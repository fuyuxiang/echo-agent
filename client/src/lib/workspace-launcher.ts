import { useCallback, useEffect, useState } from "react";
import { Folder, GitCompareArrows, MessageSquare, Terminal } from "lucide-react";

export const WORKSPACE_LAUNCHER_ITEMS = {
  sideChat: { label: "侧边聊天", icon: MessageSquare },
  changes: { label: "变更", icon: GitCompareArrows },
  terminal: { label: "终端", icon: Terminal },
  fileTree: { label: "任务文件", icon: Folder },
} as const;
export type WorkspaceLauncherId = keyof typeof WORKSPACE_LAUNCHER_ITEMS;
export interface WorkspaceLauncherLayout {
  order: WorkspaceLauncherId[];
  pinned: WorkspaceLauncherId[];
}
export const WORKSPACE_LAUNCHER_STORAGE_KEY = "echoagent.workspace-launcher.v1";
const CHANGE_EVENT = "echoagent:workspace-launcher-changed";
const DEFAULT_ORDER = Object.keys(WORKSPACE_LAUNCHER_ITEMS) as WorkspaceLauncherId[];

function knownItems(value: unknown): WorkspaceLauncherId[] {
  return Array.isArray(value) ? [...new Set(value.filter((id): id is WorkspaceLauncherId =>
    typeof id === "string" && Object.prototype.hasOwnProperty.call(WORKSPACE_LAUNCHER_ITEMS, id)))] : [];
}

/** Unknown and retired entries are ignored; every available tool stays in the menu. */
export function normalizeWorkspaceLauncherLayout(value: unknown): WorkspaceLauncherLayout {
  const source = value && typeof value === "object" ? value as Partial<WorkspaceLauncherLayout> : {};
  const order = knownItems(source.order);
  return {
    order: [...order, ...DEFAULT_ORDER.filter(id => !order.includes(id))],
    pinned: Array.isArray(source.pinned) ? knownItems(source.pinned) : [...DEFAULT_ORDER],
  };
}

export function loadWorkspaceLauncherLayout(): WorkspaceLauncherLayout {
  try {
    return normalizeWorkspaceLauncherLayout(JSON.parse(localStorage.getItem(WORKSPACE_LAUNCHER_STORAGE_KEY) ?? "null"));
  } catch { return normalizeWorkspaceLauncherLayout(null); }
}

export function saveWorkspaceLauncherLayout(value: WorkspaceLauncherLayout): WorkspaceLauncherLayout {
  const layout = normalizeWorkspaceLauncherLayout(value);
  // Do not claim a pin or customization was saved when storage rejects the write.
  localStorage.setItem(WORKSPACE_LAUNCHER_STORAGE_KEY, JSON.stringify(layout));
  window.dispatchEvent(new Event(CHANGE_EVENT));
  return layout;
}

export function moveWorkspaceLauncherItemTo(layout: WorkspaceLauncherLayout, id: WorkspaceLauncherId, target: number): WorkspaceLauncherLayout {
  const order = [...layout.order];
  const index = order.indexOf(id);
  if (index >= 0 && Number.isInteger(target) && target >= 0 && target < order.length) {
    order.splice(index, 1);
    order.splice(target, 0, id);
  }
  return { order, pinned: [...layout.pinned] };
}

export function moveWorkspaceLauncherItem(layout: WorkspaceLauncherLayout, id: WorkspaceLauncherId, offset: -1 | 1): WorkspaceLauncherLayout {
  return moveWorkspaceLauncherItemTo(layout, id, layout.order.indexOf(id) + offset);
}

/** Preferences apply across sessions and all open launchers in this app. */
export function useWorkspaceLauncherLayout() {
  const [layout, setLayout] = useState(loadWorkspaceLauncherLayout);
  useEffect(() => {
    const refresh = () => setLayout(loadWorkspaceLauncherLayout());
    const storage = (event: StorageEvent) => {
      if (event.key === WORKSPACE_LAUNCHER_STORAGE_KEY || event.key === null) refresh();
    };
    window.addEventListener(CHANGE_EVENT, refresh);
    window.addEventListener("storage", storage);
    return () => {
      window.removeEventListener(CHANGE_EVENT, refresh);
      window.removeEventListener("storage", storage);
    };
  }, []);
  const save = useCallback((next: WorkspaceLauncherLayout) => {
    setLayout(saveWorkspaceLauncherLayout(next));
  }, []);
  return { layout, save };
}
