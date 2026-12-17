import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PermissionMode, PermissionModeStatus } from "@/lib/agent-client";
import { usePermissionModeStore } from "@/stores/permission-mode-store";
import { PermissionPicker } from "../PermissionPicker";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn(),
}));
vi.mock("@/lib/agent-client", () => ({
  permissionModeGet: mocks.read,
  desktopPermissionModeSet: mocks.write,
}));

function status(mode: PermissionMode = "ask", overrides: Partial<PermissionModeStatus> = {}): PermissionModeStatus {
  return {
    configuredPermissionMode: mode,
    permissionMode: mode,
    autoModeAvailable: true,
    alwaysApproveAvailable: true,
    locked: false,
    runtimeSyncState: "offline",
    ...overrides,
  };
}

describe("desktop permission mode", () => {
  beforeEach(() => {
    usePermissionModeStore.setState({ capabilityStatus: null, projectPermissionRead: null, statuses: {} });
    mocks.read.mockReset().mockResolvedValue(status());
    mocks.write.mockReset().mockImplementation(async mode => status(mode));
  });

  it("reads one global preference and changes ordinary modes directly across surfaces", async () => {
    const user = userEvent.setup();
    render(<><PermissionPicker sessionId="old-task" /><PermissionPicker triggerLabel="设置页权限" /></>);
    await user.click(screen.getByRole("button", { name: "请求批准" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitemradio")).toHaveLength(3);
    expect(within(menu).getByText("编辑外部文件和使用互联网时始终询问")).toBeVisible();
    expect(within(menu).getByText("仅对检测到的风险操作请求批准")).toBeVisible();
    expect(within(menu).getByText("可不受限制地访问互联网和你电脑上的任何文件")).toBeVisible();
    expect(within(menu).queryByText("仅限当前任务")).toBeNull();
    await user.click(within(menu).getByRole("menuitemradio", { name: /^帮我批准/ }));
    expect(mocks.read).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith("auto", false);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await screen.findByRole("button", { name: "帮我批准" });
    await user.click(screen.getByRole("button", { name: "设置页权限" }));
    expect(screen.getByRole("menuitemradio", { name: /^帮我批准/ })).toHaveAttribute("aria-checked", "true");
  });

  it("requires explicit confirmation to persist full access and keeps the previous choice on cancel", async () => {
    const user = userEvent.setup();
    render(<PermissionPicker />);
    const open = async () => {
      await user.click(screen.getByRole("button", { name: "请求批准" }));
      await user.click(screen.getByRole("menuitemradio", { name: /^完全访问/ }));
      return screen.getByRole("alertdialog", { name: "开启完全访问权限？" });
    };
    const confirmation = await open();
    expect(confirmation).toHaveTextContent("在本机全局生效");
    expect(mocks.write).not.toHaveBeenCalled();
    await user.click(within(confirmation).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(mocks.write).not.toHaveBeenCalled();
    await user.click(within(await open()).getByRole("button", { name: "开启完全访问" }));
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith("always-approve", true);
    await screen.findByRole("button", { name: "完全访问权限" });
    await user.click(screen.getByRole("button", { name: "完全访问权限" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^请求批准/ }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(mocks.write).toHaveBeenLastCalledWith("ask", false);
  });

  it("shows a saved mode from native and respects organization locks", async () => {
    const user = userEvent.setup();
    mocks.read.mockResolvedValue(status("auto", { locked: true, lockedReason: "组织策略锁定" }));
    render(<PermissionPicker />);
    await user.click(await screen.findByRole("button", { name: "帮我批准" }));
    expect(screen.getByRole("menu")).toHaveTextContent("组织策略锁定");
    for (const option of screen.getAllByRole("menuitemradio")) expect(option).toBeDisabled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("preserves the current mode when the native write fails", async () => {
    const user = userEvent.setup();
    mocks.write.mockRejectedValue(new Error("配置无法保存"));
    render(<PermissionPicker />);
    await user.click(screen.getByRole("button", { name: "请求批准" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^帮我批准/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("配置无法保存");
    expect(screen.getByRole("menuitemradio", { name: /^请求批准/ })).toHaveAttribute("aria-checked", "true");
  });

  it("keeps a newer global update when a preference read resolves late", async () => {
    let finishRead!: (value: PermissionModeStatus) => void;
    mocks.read.mockImplementation(() => new Promise(resolve => { finishRead = resolve; }));
    render(<PermissionPicker />);
    await act(async () => {
      usePermissionModeStore.getState().setStatus(status("auto"));
      finishRead(status());
    });
    expect(screen.getByRole("button", { name: "帮我批准" })).toBeVisible();
  });
});
