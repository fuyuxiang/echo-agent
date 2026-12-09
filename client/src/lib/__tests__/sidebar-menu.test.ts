import { afterEach, describe, expect, it } from "vitest";
import {
  SIDEBAR_MENU_STORAGE_KEY, isSidebarMenuItemActive, loadSidebarMenuLayout,
  moveSidebarMenuItem, normalizeSidebarMenuLayout, saveSidebarMenuLayout,
} from "../sidebar-menu";

afterEach(() => localStorage.removeItem(SIDEBAR_MENU_STORAGE_KEY));

describe("sidebar menu preferences", () => {
  it("repairs stale, duplicated and malformed entries without losing destinations", () => {
    const result = normalizeSidebarMenuLayout({
      primary: ["automation", "coding", "retired", "automation", "__proto__", null],
      more: ["projects", "automation"],
    });
    expect(result).toEqual({
      primary: ["automation", "capabilities", "meetings"],
      more: ["organization", "knowledge"],
    });
    expect(normalizeSidebarMenuLayout({ primary: "projects" })).toEqual(normalizeSidebarMenuLayout(null));
  });

  it("falls back to defaults when storage is corrupted", () => {
    localStorage.setItem(SIDEBAR_MENU_STORAGE_KEY, "{broken");
    expect(loadSidebarMenuLayout()).toEqual(normalizeSidebarMenuLayout(null));
  });

  it("updates the previous saved defaults while keeping deliberate customizations", () => {
    const previousDefault = { primary: ["organization", "meetings", "capabilities"], more: ["knowledge", "automation"] } as const;
    localStorage.setItem(SIDEBAR_MENU_STORAGE_KEY, JSON.stringify(previousDefault));
    expect(loadSidebarMenuLayout()).toEqual(normalizeSidebarMenuLayout(null));

    const customized = { ...previousDefault, more: ["automation", "knowledge"] };
    localStorage.setItem(SIDEBAR_MENU_STORAGE_KEY, JSON.stringify(customized));
    expect(loadSidebarMenuLayout()).toEqual(customized);

    const saved = saveSidebarMenuLayout(normalizeSidebarMenuLayout(previousDefault));
    expect(loadSidebarMenuLayout()).toEqual(saved);
  });

  it("moves between groups and respects before/after insertion boundaries", () => {
    const initial = normalizeSidebarMenuLayout(null);
    const moved = moveSidebarMenuItem(initial, "knowledge", "primary", 0);
    const reordered = moveSidebarMenuItem(moved, "knowledge", "primary", 2);
    expect(reordered.primary).toEqual(["capabilities", "knowledge", "meetings"]);
    expect(reordered.more).toEqual(["organization", "automation"]);
    expect(initial.primary).toHaveLength(2);
    expect(moveSidebarMenuItem(reordered, "knowledge", "primary", 1)).toEqual(reordered);
  });

  it("persists ordering and permits either group to be empty", () => {
    let layout = normalizeSidebarMenuLayout(null);
    for (const id of [...layout.more]) layout = moveSidebarMenuItem(layout, id, "primary");
    saveSidebarMenuLayout(layout);
    expect(loadSidebarMenuLayout()).toEqual(layout);
    expect(loadSidebarMenuLayout().more).toEqual([]);
    for (const id of [...layout.primary]) layout = moveSidebarMenuItem(layout, id, "more");
    saveSidebarMenuLayout(layout);
    expect(loadSidebarMenuLayout().primary).toEqual([]);
    expect(loadSidebarMenuLayout().more).toHaveLength(5);
  });

  it("recognizes aliases independently of the entry's placement", () => {
    expect(isSidebarMenuItemActive("automation", "自动化")).toBe(true);
    expect(isSidebarMenuItemActive("meetings", "录音转写")).toBe(true);
    expect(isSidebarMenuItemActive("meetings", "自动化")).toBe(false);
    expect(isSidebarMenuItemActive("capabilities", "插件")).toBe(true);
    expect(isSidebarMenuItemActive("organization", "插件")).toBe(false);
  });
});
