import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WORKSPACE_LAUNCHER_STORAGE_KEY, loadWorkspaceLauncherLayout, moveWorkspaceLauncherItem,
  normalizeWorkspaceLauncherLayout, saveWorkspaceLauncherLayout, moveWorkspaceLauncherItemTo,
} from "../workspace-launcher";

afterEach(() => { vi.restoreAllMocks(); localStorage.removeItem(WORKSPACE_LAUNCHER_STORAGE_KEY); });

describe("workspace launcher preferences", () => {
  it("keeps every destination once without re-pinning hidden entries", () => {
    expect(normalizeWorkspaceLauncherLayout({ order: ["fileTree", "old", "fileTree", "__proto__"], pinned: ["fileTree", "old"] }))
      .toEqual({ order: ["fileTree", "sideChat", "changes", "terminal"], pinned: ["fileTree"] });
    expect(normalizeWorkspaceLauncherLayout({ pinned: [] }).pinned).toEqual([]);
  });

  it("falls back on corrupt storage and remembers order and an empty home", () => {
    localStorage.setItem(WORKSPACE_LAUNCHER_STORAGE_KEY, "{broken");
    expect(loadWorkspaceLauncherLayout()).toEqual(normalizeWorkspaceLauncherLayout(null));
    const layout = { order: ["fileTree", "terminal", "changes", "sideChat"], pinned: [] } as const;
    saveWorkspaceLauncherLayout({ order: [...layout.order], pinned: [] });
    expect(loadWorkspaceLauncherLayout()).toEqual(layout);
  });

  it("reorders without mutating the input or changing pin choices", () => {
    const layout = normalizeWorkspaceLauncherLayout(null);
    const moved = moveWorkspaceLauncherItem(layout, "changes", -1);
    expect(moved.order).toEqual(["changes", "sideChat", "terminal", "fileTree"]);
    expect(moved.pinned).toEqual(layout.pinned);
    expect(layout.order[0]).toBe("sideChat");
    expect(moveWorkspaceLauncherItem(moved, "changes", -1)).toEqual(moved);
  });

  it("reports failed writes rather than publishing an unsaved preference", () => {
    const listener = vi.fn();
    window.addEventListener("echoagent:workspace-launcher-changed", listener);
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
    try {
      expect(() => saveWorkspaceLauncherLayout({ ...normalizeWorkspaceLauncherLayout(null), pinned: [] })).toThrow("full");
      expect(listener).not.toHaveBeenCalled();
    } finally { write.mockRestore(); window.removeEventListener("echoagent:workspace-launcher-changed", listener); }
  });

  it("moves a dragged card across the grid while keeping intermediate cards in order", () => {
    const initial = normalizeWorkspaceLauncherLayout(null);
    expect(moveWorkspaceLauncherItemTo(initial, "fileTree", 0).order).toEqual(["fileTree", "sideChat", "changes", "terminal"]);
    expect(moveWorkspaceLauncherItemTo(initial, "sideChat", 3).order).toEqual(["changes", "terminal", "fileTree", "sideChat"]);
    expect(moveWorkspaceLauncherItemTo(initial, "sideChat", -1)).toEqual(initial);
    expect(moveWorkspaceLauncherItemTo(initial, "sideChat", Number.NaN)).toEqual(initial);
  });
});
