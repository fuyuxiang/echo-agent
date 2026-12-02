import { useLayoutEffect, useRef } from "react";
import { EchoNewTaskIcon, SearchIcon, SidebarToggleIcon } from "@/foundation/components/Icon/icons";
import { shortcutHint, useShortcut } from "@/lib/keyboard-shortcuts";

/** Window-owned navigation stays mounted while the sidebar and pages change. */
export function WindowSidebarNavigation({ collapsed, onToggle, onNewTask, onOpenSearch }: {
  collapsed: boolean;
  onToggle: () => void;
  onNewTask: () => void;
  onOpenSearch: () => void;
}) {
  const label = collapsed ? "展开侧边栏" : "收起侧边栏";
  const toggleShortcut = useShortcut("sidebar");
  const searchShortcut = useShortcut("search");
  const toggleRef = useRef<HTMLButtonElement>(null);
  const quickActionsRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!collapsed && quickActionsRef.current?.contains(document.activeElement)) {
      toggleRef.current?.focus({ preventScroll: true });
    }
  }, [collapsed]);

  return (
    <>
    <div className="window-native-drag-region" data-tauri-drag-region aria-hidden="true" />
    <div className="window-sidebar-navigation" role="group" aria-label="侧边栏工具">
      <button
        ref={toggleRef}
        type="button"
        className="main-topbar__btn window-sidebar-toggle"
        aria-label={label}
        aria-expanded={!collapsed}
        aria-controls="app-sidebar"
        data-tip={shortcutHint(label, toggleShortcut)}
        onClick={onToggle}
      >
        <SidebarToggleIcon size="md" />
      </button>
      <span className="sidebar__logo window-sidebar-brand" hidden={collapsed} data-tauri-drag-region>
        Echo<span>Pilot</span>
      </span>
      <div ref={quickActionsRef} className="window-sidebar-quick-actions" hidden={!collapsed}>
        <button type="button" className="main-topbar__btn" aria-label="搜索全部任务"
          data-tip={shortcutHint("搜索全部任务", searchShortcut)} onClick={onOpenSearch}>
          <SearchIcon size="md" />
        </button>
        <button type="button" className="main-topbar__btn" aria-label="新建任务" data-tip="新建任务" onClick={onNewTask}>
          <EchoNewTaskIcon size="md" />
        </button>
      </div>
    </div>
    </>
  );
}
