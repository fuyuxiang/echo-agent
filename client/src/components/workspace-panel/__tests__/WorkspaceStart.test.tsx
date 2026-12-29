import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceStart } from "../WorkspaceStart";
import { WORKSPACE_LAUNCHER_STORAGE_KEY, loadWorkspaceLauncherLayout } from "@/lib/workspace-launcher";

const props = { onView: vi.fn(), onFile: vi.fn(), onWeb: vi.fn() };
const openMenu = () => fireEvent.click(screen.getByRole("button", { name: "更多工具" }));
const openCustomizer = () => { openMenu(); fireEvent.click(screen.getByRole("menuitem", { name: "自定义" })); };
const home = () => within(screen.getByRole("group", { name: "常用入口" }));

beforeEach(() => { localStorage.removeItem(WORKSPACE_LAUNCHER_STORAGE_KEY); vi.clearAllMocks(); });
afterEach(() => vi.restoreAllMocks());

describe("workspace launcher customization", () => {
  it("toggles a pin without opening a tool or closing the menu, and persists after remount", async () => {
    const view = render(<WorkspaceStart {...props} />);
    openMenu();
    const menu = screen.getByRole("menu", { name: "工作区工具" });
    await waitFor(() => expect(menu).toBeVisible());
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "取消固定变更" }));
    expect(menu).toBeVisible();
    expect(screen.getByRole("menuitemcheckbox", { name: "固定变更" })).toHaveAttribute("aria-checked", "false");
    expect(home().queryByRole("button", { name: "变更" })).not.toBeInTheDocument();
    expect(props.onView).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: "变更" }));
    expect(props.onView).toHaveBeenCalledWith("changes");
    view.unmount();
    render(<WorkspaceStart {...props} />);
    expect(home().queryByRole("button", { name: "变更" })).not.toBeInTheDocument();
  });

  it("keeps all tools accessible when every home card is unpinned", () => {
    render(<WorkspaceStart {...props} />);
    openMenu();
    for (const label of ["侧边聊天", "变更", "终端", "任务文件"]) {
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: `取消固定${label}` }));
    }
    expect(screen.queryByRole("group", { name: "常用入口" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("menuitem")).toHaveLength(5);
    expect(loadWorkspaceLauncherLayout().pinned).toEqual([]);
  });

  it("edits the cards in place, cancels drafts and saves visibility and keyboard ordering", async () => {
    render(<WorkspaceStart {...props} />);
    openCustomizer();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    let editor = within(screen.getByRole("region", { name: "自定义快捷入口" }));
    fireEvent.click(editor.getByRole("checkbox", { name: "在首页显示变更" }));
    fireEvent.keyDown(editor.getByRole("checkbox", { name: "在首页显示变更" }), { key: "Escape" });
    expect(home().getByRole("button", { name: "变更" })).toBeVisible();
    await waitFor(() => expect(screen.getByRole("button", { name: "更多工具" })).toHaveFocus());
    openCustomizer();
    editor = within(screen.getByRole("region", { name: "自定义快捷入口" }));
    fireEvent.click(editor.getByRole("checkbox", { name: "在首页显示变更" }));
    const handle = editor.getByRole("button", { name: "调整任务文件顺序" });
    handle.focus();
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(handle).toHaveFocus();
    fireEvent.click(editor.getByRole("button", { name: "完成" }));
    expect(home().getAllByRole("button").map(button => button.textContent)).toEqual(["侧边聊天", "任务文件", "终端"]);
    await waitFor(() => expect(screen.getByRole("button", { name: "更多工具" })).toHaveFocus());
    expect(loadWorkspaceLauncherLayout().order).toEqual(["sideChat", "changes", "fileTree", "terminal"]);
  });

  it("keeps the existing pin and the edited draft when storage is unavailable", () => {
    render(<WorkspaceStart {...props} />);
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
    openMenu();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "取消固定变更" }));
    expect(screen.getByRole("alert")).toHaveTextContent("保存失败");
    expect(home().getByRole("button", { name: "变更" })).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "自定义" }));
    const editor = within(screen.getByRole("region", { name: "自定义快捷入口" }));
    fireEvent.click(editor.getByRole("checkbox", { name: "在首页显示变更" }));
    fireEvent.click(editor.getByRole("button", { name: "完成" }));
    expect(editor.getByRole("alert")).toHaveTextContent("保存失败");
    expect(editor.getByRole("checkbox", { name: "在首页显示变更" })).not.toBeChecked();
    write.mockRestore();
    fireEvent.click(editor.getByRole("button", { name: "完成" }));
    expect(home().queryByRole("button", { name: "变更" })).not.toBeInTheDocument();
  });
});
