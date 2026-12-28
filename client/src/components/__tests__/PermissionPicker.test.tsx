import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PermissionMode, PermissionModeStatus } from "@/lib/agent-client";
import { syncPendingTaskPermission, usePermissionModeStore } from "@/stores/permission-mode-store";
import { useSessionsStore } from "@/stores/sessions-store";
import { PermissionPicker } from "../PermissionPicker";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn(),
  taskWrite: vi.fn(),
  groupRead: vi.fn(),
  groupWrite: vi.fn(),
}));
vi.mock("@/lib/agent-client", () => ({
  permissionModeGet: mocks.read,
  desktopPermissionModeSet: mocks.write,
  permissionModeSet: mocks.taskWrite,
}));
vi.mock("@/features/groups/group-client", () => ({
  groupPermissionModeGet: mocks.groupRead,
  groupPermissionModeSet: mocks.groupWrite,
}));

function status(mode: PermissionMode = "ask", overrides: Partial<PermissionModeStatus> = {}): PermissionModeStatus {
  return {
    configuredPermissionMode: mode,
    permissionMode: mode,
    autoModeAvailable: true,
    alwaysApproveAvailable: true,
    locked: false,
    runtimeSyncState: "offline",
    modeRevision: 1,
    ...overrides,
  };
}

// Base UI waits for the browser to focus the trigger before showing its menu.
async function openMenu(user: ReturnType<typeof userEvent.setup>, trigger: HTMLElement) {
  await user.click(trigger);
  await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "true"));
  await screen.findByRole("menu", { name: "权限模式" });
}

// Disabled menu items stay focusable so their lock reason can be read.
function expectLockedOptions() {
  for (const option of screen.getAllByRole("menuitemradio")) {
    expect(option).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(option);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(mocks.write).not.toHaveBeenCalled();
  }
}

describe("desktop permission mode", () => {
  beforeEach(() => {
    usePermissionModeStore.setState({ capabilityStatus: null, projectPermissionRead: null, statuses: {}, pending: {} });
    useSessionsStore.setState(useSessionsStore.getInitialState());
    mocks.read.mockReset().mockImplementation(async sessionId => status("ask", { sessionId }));
    mocks.write.mockReset().mockImplementation(async mode => status(mode));
    mocks.taskWrite.mockReset().mockImplementation(async (sessionId, mode) => ({
      ...status(mode, { sessionId, modeRevision: 2, runtimeSyncState: "synced" }),
      runtimeSynced: true,
      defaultStatus: status(mode, { modeRevision: 2 }),
    }));
    mocks.groupRead.mockReset().mockResolvedValue(status("auto"));
    mocks.groupWrite.mockReset().mockImplementation(async (_groupId, mode) => status(mode));
  });

  it("updates the active task and new-task default without altering a historical task", async () => {
    const user = userEvent.setup();
    render(<><PermissionPicker sessionId="task-b" /><PermissionPicker sessionId="task-a" triggerLabel="历史任务" /><PermissionPicker triggerLabel="设置页权限" /></>);
    await openMenu(user, screen.getByRole("button", { name: "请求批准" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitemradio")).toHaveLength(3);
    expect(within(menu).getByText("编辑外部文件和使用互联网时始终询问")).toBeVisible();
    expect(within(menu).getByText("仅对检测到的风险操作请求批准")).toBeVisible();
    expect(within(menu).getByText("可不受限制地访问互联网和你电脑上的任何文件")).toBeVisible();
    expect(within(menu).queryByText("仅限当前任务")).toBeNull();
    await user.click(within(menu).getByRole("menuitemradio", { name: /^帮我批准/ }));
    expect(mocks.read).toHaveBeenCalledWith("task-b");
    expect(mocks.read).toHaveBeenCalledWith("task-a");
    expect(mocks.read).toHaveBeenCalledWith();
    expect(mocks.taskWrite).toHaveBeenCalledExactlyOnceWith("task-b", "auto", false, 1);
    expect(mocks.write).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await screen.findByRole("button", { name: "帮我批准" });
    await openMenu(user, screen.getByRole("button", { name: "历史任务" }));
    expect(screen.getByRole("menuitemradio", { name: /^请求批准/ })).toHaveAttribute("aria-checked", "true");
    await openMenu(user, screen.getByRole("button", { name: "设置页权限" }));
    expect(screen.getByRole("menuitemradio", { name: /^帮我批准/ })).toHaveAttribute("aria-checked", "true");
  });

  it("remembers an explicit selection of the historical task's current mode", async () => {
    const user = userEvent.setup();
    usePermissionModeStore.getState().setStatus(status("auto"));
    render(<PermissionPicker sessionId="old-task" />);
    await openMenu(user, screen.getByRole("button", { name: "请求批准" }));
    expect(usePermissionModeStore.getState().capabilityStatus?.permissionMode).toBe("auto");
    await user.click(screen.getByRole("menuitemradio", { name: /^请求批准/ }));
    expect(mocks.taskWrite).toHaveBeenCalledExactlyOnceWith("old-task", "ask", false, 1);
    expect(usePermissionModeStore.getState().capabilityStatus?.permissionMode).toBe("ask");
  });

  it("keeps a confirmed history-only choice local to its task until attachment", async () => {
    const user = userEvent.setup();
    const view = render(<PermissionPicker sessionId="history" deferred />);
    await openMenu(user, screen.getByRole("button", { name: "请求批准" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^完全访问/ }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("下次发送时生效");
    expect(usePermissionModeStore.getState().pending.history).toBeUndefined();
    await user.click(screen.getByRole("button", { name: "开启完全访问" }));
    expect(screen.getByText("完全访问权限（待生效）")).toBeVisible();
    expect(usePermissionModeStore.getState().statuses.history.permissionMode).toBe("ask");
    expect(usePermissionModeStore.getState().capabilityStatus).toBeNull();
    view.rerender(<PermissionPicker sessionId="other" />);
    expect(screen.getByRole("button", { name: "请求批准" })).toBeVisible();
    await syncPendingTaskPermission("other");
    expect(mocks.taskWrite).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
    await act(() => syncPendingTaskPermission("history"));
    await syncPendingTaskPermission("history");
    expect(mocks.taskWrite).toHaveBeenCalledExactlyOnceWith("history", "always-approve", true, 1);
    expect(usePermissionModeStore.getState().statuses.history.permissionMode).toBe("always-approve");
    expect(usePermissionModeStore.getState().pending.history).toBeUndefined();
  });

  it("replaces an earlier pending choice when the workspace has already been restored", async () => {
    const user = userEvent.setup();
    const view = render(<PermissionPicker sessionId="history" deferred />);
    await openMenu(user, screen.getByRole("button", { name: "请求批准" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^帮我批准/ }));
    view.rerender(<PermissionPicker sessionId="history" />);
    await openMenu(user, screen.getByRole("button", { name: "帮我批准" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^请求批准/ }));
    await syncPendingTaskPermission("history");
    expect(mocks.taskWrite).toHaveBeenCalledExactlyOnceWith("history", "ask", false, 1);
    expect(usePermissionModeStore.getState().pending.history).toBeUndefined();
  });

  it("blocks dispatch on a failed sync and never substitutes the live mode silently", async () => {
    const store = usePermissionModeStore.getState();
    store.setPending("history", { mode: "ask", confirmed: false, expectedRevision: 1 });
    mocks.taskWrite.mockRejectedValueOnce(new Error("任务权限已变化，请重新确认"))
      .mockResolvedValueOnce({ ...status("always-approve", { sessionId: "history" }), runtimeSynced: false });
    await expect(syncPendingTaskPermission("history")).rejects.toThrow("任务权限已变化");
    await expect(syncPendingTaskPermission("history")).rejects.toThrow("任务权限尚未生效");
    expect(usePermissionModeStore.getState().pending.history.mode).toBe("ask");
    store.clearSession("history");
    expect(usePermissionModeStore.getState().pending.history).toBeUndefined();
  });

  it("never retries a failed live full-access confirmation as a pending choice", async () => {
    const user = userEvent.setup();
    usePermissionModeStore.getState().setPending("history", { mode: "auto", confirmed: false, expectedRevision: 1 });
    mocks.taskWrite.mockRejectedValueOnce(new Error("未保存权限"));
    render(<PermissionPicker sessionId="history" />);
    await openMenu(user, screen.getByRole("button", { name: "帮我批准" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^完全访问/ }));
    await user.click(screen.getByRole("button", { name: "开启完全访问" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("未保存权限");
    await user.click(screen.getByRole("button", { name: "取消" }));
    await syncPendingTaskPermission("history");
    expect(mocks.taskWrite).toHaveBeenCalledExactlyOnceWith("history", "always-approve", true, 1);
    expect(screen.getByRole("button", { name: "请求批准" })).toBeVisible();
  });

  it("locks pending changes while the backend acknowledges them", async () => {
    const user = userEvent.setup();
    usePermissionModeStore.getState().setPending("history", { mode: "auto", confirmed: false, expectedRevision: 1 });
    let finish!: () => void;
    mocks.taskWrite.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ...status("auto", { sessionId: "history", runtimeSyncState: "synced" }), runtimeSynced: true });
    }));
    render(<PermissionPicker sessionId="history" />);
    let sync!: Promise<void>;
    act(() => { sync = syncPendingTaskPermission("history"); });
    await openMenu(user, screen.getByRole("button", { name: "帮我批准" }));
    expect(screen.getByRole("button", { name: "取消待生效设置" })).toBeDisabled();
    expectLockedOptions();
    await expect(syncPendingTaskPermission("history")).rejects.toThrow("正在同步任务权限");
    await act(async () => { finish(); await sync; });
    expect(mocks.taskWrite).toHaveBeenCalledExactlyOnceWith("history", "auto", false, 1);
    expect(screen.queryByText("取消待生效设置")).toBeNull();
  });

  it("does not carry an open full access confirmation into another session", async () => {
    const user = userEvent.setup();
    mocks.read.mockImplementation(async sessionId => status(sessionId === "a" ? "always-approve" : "ask", { sessionId }));
    const view = render(<PermissionPicker sessionId="a" />);
    await openMenu(user, await screen.findByRole("button", { name: "完全访问权限" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^完全访问/ }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("其他已有任务不受影响");
    view.rerender(<PermissionPicker sessionId="b" />);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await openMenu(user, await screen.findByRole("button", { name: "请求批准" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^完全访问/ }));
    await user.click(screen.getByRole("button", { name: "开启完全访问" }));
    expect(mocks.taskWrite).toHaveBeenCalledExactlyOnceWith("b", "always-approve", true, 1);
  });

  it("keeps group writes isolated from the ordinary task defaults", async () => {
    const user = userEvent.setup();
    usePermissionModeStore.getState().setStatus(status("ask"));
    render(<PermissionPicker groupId="g" />);
    await openMenu(user, await screen.findByRole("button", { name: "专家团权限：帮我批准" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^完全访问/ }));
    await user.click(screen.getByRole("button", { name: "开启完全访问" }));
    expect(mocks.groupWrite).toHaveBeenCalledExactlyOnceWith("g", "always-approve", true, 1);
    expect(usePermissionModeStore.getState().capabilityStatus?.permissionMode).toBe("ask");
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("keeps the group revision captured before full access confirmation", async () => {
    const user = userEvent.setup();
    render(<PermissionPicker groupId="g" groupPermissionRevision={1} />);
    await openMenu(user, await screen.findByRole("button", { name: "专家团权限：帮我批准" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^完全访问/ }));
    mocks.groupRead.mockResolvedValue(status("ask", { modeRevision: 2 }));
    mocks.groupWrite.mockRejectedValue(new Error("专家团权限已变化，请重新确认"));
    await user.click(screen.getByRole("button", { name: "开启完全访问" }));
    expect(mocks.groupWrite).toHaveBeenCalledExactlyOnceWith("g", "always-approve", true, 1);
    await screen.findByRole("button", { name: "专家团权限：请求批准" });
    expect(screen.getByRole("alert")).toHaveTextContent("专家团权限已变化，请重新确认");
    expect(screen.getByRole("button", { name: "开启完全访问" })).toBeEnabled();
  });

  it("retains a newer group status when the previous write responds late", async () => {
    const user = userEvent.setup();
    let finish!: () => void;
    mocks.groupWrite.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(status("ask", { modeRevision: 2 }));
    }));
    const view = render(<PermissionPicker groupId="g" groupPermissionRevision={1} />);
    await openMenu(user, await screen.findByRole("button", { name: "专家团权限：帮我批准" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^请求批准/ }));
    mocks.groupRead.mockResolvedValue(status("always-approve", { modeRevision: 3 }));
    view.rerender(<PermissionPicker groupId="g" groupPermissionRevision={3} />);
    await screen.findByRole("button", { name: "专家团权限：完全访问权限" });

    await act(async () => { finish(); });
    expect(screen.getByRole("button", { name: "专家团权限：完全访问权限" })).toBeVisible();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it.each([
    ["ask", "auto"], ["ask", "always-approve"],
    ["auto", "ask"], ["auto", "always-approve"],
    ["always-approve", "ask"], ["always-approve", "auto"],
  ] as const)("switches %s to %s only after the backend confirms the active task", async (from, to) => {
    const user = userEvent.setup();
    const labels = { ask: "请求批准", auto: "帮我批准", "always-approve": "完全访问权限" };
    mocks.read.mockResolvedValue(status(from, { sessionId: "live", modeRevision: 5 }));
    let finish!: () => void;
    mocks.taskWrite.mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ ...status(to, { sessionId: "live", modeRevision: 6 }),
        defaultStatus: status(to, { modeRevision: 9 }) });
    }));
    render(<PermissionPicker sessionId="live" />);
    await openMenu(user, await screen.findByRole("button", { name: labels[from] }));
    await user.click(screen.getByRole("menuitemradio", { name: new RegExp(`^${labels[to]}`) }));
    if (to === "always-approve") {
      expect(mocks.taskWrite).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "开启完全访问" }));
    }
    expect(mocks.taskWrite).toHaveBeenCalledExactlyOnceWith("live", to, to === "always-approve", 5);
    expect(usePermissionModeStore.getState().statuses.live.permissionMode).toBe(from);
    await act(async () => { finish(); });
    expect(screen.getByRole("button", { name: labels[to] })).toBeVisible();
    expect(usePermissionModeStore.getState().capabilityStatus?.permissionMode).toBe(to);
  });

  it("does not apply an unscoped read to a historical task and can retry", async () => {
    const user = userEvent.setup();
    mocks.read.mockResolvedValueOnce(status("always-approve"));
    render(<PermissionPicker sessionId="history" />);
    await openMenu(user, screen.getByRole("button", { name: "请求批准" }));
    expect(screen.getByRole("menuitemradio", { name: /^完全访问/ })).toHaveAttribute("aria-disabled", "true");
    await user.click(await screen.findByRole("button", { name: "重试读取权限" }));
    expect(screen.getByRole("menuitemradio", { name: /^帮我批准/ })).not.toHaveAttribute("aria-disabled", "true");
    expect(usePermissionModeStore.getState().capabilityStatus).toBeNull();
  });

  it("allows retrying the saved mode after a runtime synchronization error", async () => {
    const user = userEvent.setup();
    mocks.read.mockResolvedValue(status("ask", { sessionId: "live", runtimeSyncState: "failed", runtimeSyncError: "请重新选择" }));
    render(<PermissionPicker sessionId="live" />);
    await openMenu(user, screen.getByRole("button", { name: "请求批准" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("请重新选择");
    await user.click(screen.getByRole("menuitemradio", { name: /^请求批准/ }));
    expect(mocks.taskWrite).toHaveBeenCalledExactlyOnceWith("live", "ask", false, 1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps newer task and default revisions when a prior write returns late", async () => {
    const user = userEvent.setup();
    let finish!: () => void;
    mocks.taskWrite.mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ ...status("auto", { sessionId: "task-a", modeRevision: 2 }),
        defaultStatus: status("auto", { modeRevision: 2 }) });
    }));
    const view = render(<PermissionPicker sessionId="task-a" />);
    await openMenu(user, screen.getByRole("button", { name: "请求批准" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^帮我批准/ }));
    view.rerender(<PermissionPicker sessionId="task-b" />);
    await waitFor(() => expect(usePermissionModeStore.getState().statuses["task-b"]).toBeDefined());
    await act(async () => {
      const { setStatus } = usePermissionModeStore.getState();
      setStatus(status("ask", { sessionId: "task-a", modeRevision: 3 }));
      setStatus(status("always-approve", { modeRevision: 4 }));
      finish();
    });
    expect(usePermissionModeStore.getState().statuses["task-a"].permissionMode).toBe("ask");
    expect(useSessionsStore.getState().pendingSessionPatches["task-a"].permissionMode).toBe("ask");
    expect(usePermissionModeStore.getState().capabilityStatus?.permissionMode).toBe("always-approve");
    expect(screen.getByRole("button", { name: "请求批准" })).toBeVisible();
  });

  it("requires explicit confirmation to persist full access and keeps the previous choice on cancel", async () => {
    const user = userEvent.setup();
    render(<PermissionPicker />);
    const open = async () => {
      await openMenu(user, screen.getByRole("button", { name: "请求批准" }));
      await user.click(screen.getByRole("menuitemradio", { name: /^完全访问/ }));
      return screen.getByRole("alertdialog", { name: "开启完全访问权限？" });
    };
    const confirmation = await open();
    expect(confirmation).toHaveTextContent("已有任务不受影响");
    expect(mocks.write).not.toHaveBeenCalled();
    await user.click(within(confirmation).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(mocks.write).not.toHaveBeenCalled();
    await user.click(within(await open()).getByRole("button", { name: "开启完全访问" }));
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith("always-approve", true, 1);
    await screen.findByRole("button", { name: "完全访问权限" });
    await openMenu(user, screen.getByRole("button", { name: "完全访问权限" }));
    await user.click(screen.getByRole("menuitemradio", { name: /^请求批准/ }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(mocks.write).toHaveBeenLastCalledWith("ask", false, 1);
  });

  it("shows a saved mode from native and respects organization locks", async () => {
    const user = userEvent.setup();
    mocks.read.mockResolvedValue(status("auto", { locked: true, lockedReason: "组织策略锁定" }));
    render(<PermissionPicker />);
    await openMenu(user, await screen.findByRole("button", { name: "帮我批准" }));
    expect(screen.getByRole("menu")).toHaveTextContent("组织策略锁定");
    expectLockedOptions();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("refreshes a task on a policy change without using another task's preference", async () => {
    const user = userEvent.setup();
    mocks.read.mockResolvedValueOnce(status("auto", { sessionId: "live" }))
      .mockResolvedValueOnce(status("ask", { sessionId: "live", locked: true }));
    render(<PermissionPicker sessionId="live" />);
    await screen.findByRole("button", { name: "帮我批准" });
    act(() => usePermissionModeStore.getState().setStatus(status("always-approve")));
    expect(mocks.read).toHaveBeenCalledTimes(1);
    act(() => usePermissionModeStore.getState().setStatus(status("ask", { locked: true })));
    await openMenu(user, await screen.findByRole("button", { name: "请求批准" }));
    expect(mocks.read).toHaveBeenLastCalledWith("live");
    expectLockedOptions();
  });

  it("preserves the current mode when the native write fails", async () => {
    const user = userEvent.setup();
    mocks.write.mockRejectedValue(new Error("配置无法保存"));
    render(<PermissionPicker />);
    await openMenu(user, screen.getByRole("button", { name: "请求批准" }));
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
