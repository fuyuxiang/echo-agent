import { InlineButton } from "@/components/Button";
import { SidebarToggleIcon } from "@/foundation/components/Icon/icons";
import { shortcutHint, useShortcut } from "@/lib/keyboard-shortcuts";

/** Window-owned navigation stays mounted while the sidebar and pages change. */
export function WindowSidebarNavigation({ collapsed, onToggle }: {
  collapsed: boolean;
  onToggle: () => void;
}) {
  const label = collapsed ? "展开侧边栏" : "收起侧边栏";
  const toggleShortcut = useShortcut("sidebar");

  return (
    <>
    <div className="window-native-drag-region" data-tauri-drag-region aria-hidden="true" />
    <div className="window-sidebar-navigation" role="group" aria-label="侧边栏工具">
      <InlineButton
        type="button"
        className="main-topbar__btn window-sidebar-toggle"
        aria-label={label}
        aria-expanded={!collapsed}
        aria-controls="app-sidebar"
        data-tip={shortcutHint(label, toggleShortcut)}
        onClick={onToggle}
      >
        <SidebarToggleIcon size="md" />
      </InlineButton>
      <span className="sidebar__logo window-sidebar-brand" hidden={collapsed} data-tauri-drag-region>
        Echo<span>Pilot</span>
      </span>
    </div>
    </>
  );
}
