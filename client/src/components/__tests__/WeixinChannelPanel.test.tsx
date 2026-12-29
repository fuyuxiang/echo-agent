// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const backend = vi.hoisted(() => ({
  invoke: vi.fn(),
  status: vi.fn(),
  qrStart: vi.fn(),
  qrPoll: vi.fn(),
  setWorkspaces: vi.fn(),
  revokeSession: vi.fn(),
  disconnect: vi.fn(),
  qrImage: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: backend.invoke }));
vi.mock("qrcode", () => ({ default: { toDataURL: backend.qrImage } }));
vi.mock("@/lib/weixin-client", () => ({
  weixinStatus: backend.status,
  weixinQrStart: backend.qrStart,
  weixinQrPoll: backend.qrPoll,
  weixinQrCancel: vi.fn(async () => {}),
  weixinSetWorkspaces: backend.setWorkspaces,
  weixinRevokeSession: backend.revokeSession,
  weixinDisconnect: backend.disconnect,
}));

import { WeixinChannelPanel } from "../WeixinChannelPanel";

const connectedStatus = {
  connected: true,
  online: true,
  botId: "bot-1",
  allowedWorkspaces: ["/repo/A"],
  defaultWorkspace: "/repo/A",
  sharedSessions: [],
  pendingReplies: 0,
};

describe("WeixinChannelPanel", () => {
  afterEach(() => vi.restoreAllMocks());

  async function capturePoll() {
    const timers = vi.spyOn(window, "setInterval");
    render(<WeixinChannelPanel />);
    await screen.findByRole("heading", { name: "已连接" });
    await waitFor(() => expect(timers).toHaveBeenCalledWith(expect.any(Function), 10_000));
    return timers.mock.calls.find(([, delay]) => delay === 10_000)![0] as () => void;
  }

  it("在首次微信消息到达前提示怎样接收桌面附件", async () => {
    backend.status.mockResolvedValueOnce({ ...connectedStatus, contextReady: false, pendingReplies: 1 });
    render(<WeixinChannelPanel />);
    expect(await screen.findByText(/请先在微信给 ClawBot 发一条消息/)).toBeInTheDocument();
    expect(screen.getByText("1 条消息或附件等待发送。")).toBeInTheDocument();
    backend.status.mockResolvedValueOnce({ ...connectedStatus, contextReady: true });
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(screen.queryByText(/请先在微信给 ClawBot 发一条消息/)).toBeNull());
  });

  it("解除绑定后忽略旧轮询响应", async () => {
    let resolvePoll!: (status: typeof connectedStatus) => void;
    const pending = new Promise<typeof connectedStatus>(resolve => { resolvePoll = resolve; });
    backend.disconnect.mockResolvedValue(undefined);
    const callback = await capturePoll();
    backend.status.mockReturnValueOnce(pending);
    act(callback);
    fireEvent.click(screen.getByRole("button", { name: "解除绑定" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "解除绑定" }));
    await screen.findByRole("heading", { name: "绑定微信" });
    await act(async () => { resolvePoll(connectedStatus); await pending; });
    expect(screen.queryByRole("heading", { name: "已连接" })).toBeNull();
    expect(screen.getByRole("heading", { name: "绑定微信" })).toBeInTheDocument();
  });

  it("慢状态轮询不重叠", async () => {
    const callback = await capturePoll();
    let finish!: (status: typeof connectedStatus) => void;
    const pending = new Promise<typeof connectedStatus>(resolve => { finish = resolve; });
    backend.status.mockReturnValueOnce(pending);
    act(() => { callback(); callback(); });
    expect(backend.status).toHaveBeenCalledTimes(2);
    await act(async () => { finish(connectedStatus); await pending; });
  });

  it("保存授权后旧轮询不会恢复旧授权范围", async () => {
    const callback = await capturePoll();
    let finish!: (status: typeof connectedStatus) => void;
    const pending = new Promise<typeof connectedStatus>(resolve => { finish = resolve; });
    backend.status.mockReturnValueOnce(pending);
    act(callback);
    fireEvent.click(screen.getByRole("checkbox", { name: /\/repo\/B/ }));
    const save = screen.getByRole("button", { name: "保存微信设置" });
    fireEvent.click(save);
    await waitFor(() => expect(backend.setWorkspaces).toHaveBeenCalledOnce());
    await waitFor(() => expect(save).toBeDisabled());
    await act(async () => { finish(connectedStatus); await pending; });
    expect(save).toBeDisabled();
  });

  it("解绑后丢弃仍在途中的授权保存结果", async () => {
    let finish!: (status: typeof connectedStatus) => void;
    const pending = new Promise<typeof connectedStatus>(resolve => { finish = resolve; });
    backend.setWorkspaces.mockReturnValueOnce(pending);
    backend.disconnect.mockResolvedValue(undefined);
    render(<WeixinChannelPanel />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /\/repo\/B/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存微信设置" }));
    fireEvent.click(screen.getByRole("button", { name: "解除绑定" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "解除绑定" }));
    await screen.findByRole("heading", { name: "绑定微信" });
    await act(async () => { finish(connectedStatus); await pending; });
    expect(screen.queryByRole("heading", { name: "已连接" })).toBeNull();
    expect(screen.getByRole("button", { name: "获取绑定二维码" })).toBeEnabled();
  });

  it("撤销交接后旧轮询不会恢复交接列表", async () => {
    const shared = { ...connectedStatus, sharedSessions: [{ sessionId: "session-one", cwd: "/repo/B", title: "单独任务" }] };
    backend.status.mockResolvedValue(shared);
    backend.revokeSession.mockResolvedValue(connectedStatus);
    const callback = await capturePoll();
    let finish!: (status: typeof shared) => void;
    const pending = new Promise<typeof shared>(resolve => { finish = resolve; });
    backend.status.mockReturnValueOnce(pending);
    act(callback);
    expect(screen.getByRole("heading", { name: "单独交接的任务" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "撤销 单独任务 的单独交接授权" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "单独交接的任务" })).toBeNull());
    await act(async () => { finish(shared); await pending; });
    expect(screen.queryByRole("heading", { name: "单独交接的任务" })).toBeNull();
  });

  it("解绑失败后仍可重试授权操作，不被已失效的保存请求锁住", async () => {
    let finish!: (status: typeof connectedStatus) => void;
    const pending = new Promise<typeof connectedStatus>(resolve => { finish = resolve; });
    backend.setWorkspaces.mockReturnValueOnce(pending);
    backend.disconnect.mockRejectedValueOnce(new Error("解绑失败"));
    render(<WeixinChannelPanel />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /\/repo\/B/ }));
    const save = screen.getByRole("button", { name: "保存微信设置" });
    fireEvent.click(save);
    fireEvent.click(screen.getByRole("button", { name: "解除绑定" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "解除绑定" }));
    await within(dialog).findByText("解绑失败");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await act(async () => { finish(connectedStatus); await pending; });
    expect(save).toBeEnabled();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    backend.invoke.mockResolvedValue(["/repo/A", "/repo/B"]);
    backend.status.mockResolvedValue(connectedStatus);
    backend.setWorkspaces.mockImplementation(async (workspaces: string[], defaultWorkspace: string) => ({
      ...connectedStatus,
      allowedWorkspaces: workspaces,
      defaultWorkspace,
    }));
    backend.qrStart.mockResolvedValue({ qrUrl: "https://example.test/bind" });
    backend.qrPoll.mockResolvedValue({ status: "expired", connected: false });
    backend.qrImage.mockResolvedValue("data:image/png;base64,cXI=");
  });

  it("从 Echo 发起绑定时直接生成扫码卡片", async () => {
    backend.status.mockResolvedValue({
      connected: false, allowedWorkspaces: [], sharedSessions: [], pendingReplies: 0, online: false,
    });
    render(<WeixinChannelPanel initialMode="bind" />);
    expect(await screen.findByRole("img", { name: "微信绑定二维码" })).toBeVisible();
    expect(backend.qrStart).toHaveBeenCalledTimes(1);
  });

  it("换绑遇到原会话不可用时保留刷新入口，收到确认后才关闭", async () => {
    const onConnected = vi.fn();
    backend.qrPoll.mockResolvedValueOnce({ status: "binded_redirect", connected: false })
      .mockResolvedValueOnce({ status: "confirmed", connected: true });
    render(<WeixinChannelPanel initialMode="rebind" onConnected={onConnected} />);
    expect(await screen.findByText(/请在微信解除.*绑定后重新扫码/)).toBeVisible();
    expect(screen.getByText(/首次绑定后，请在微信给 ClawBot 发一条消息/)).toBeVisible();
    expect(onConnected).not.toHaveBeenCalled();
    expect(backend.invoke).not.toHaveBeenCalled();
    expect(screen.getByText(/绑定后.*桌面 Echo.*项目和任务权限.*无需逐个授权/)).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "新任务默认工作区" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "刷新二维码" }));
    await waitFor(() => expect(onConnected).toHaveBeenCalledOnce());
    expect(backend.qrStart).toHaveBeenCalledTimes(2);
  });

  it("本机仍有凭据但微信会话失效时，发起绑定仍显示扫码页", async () => {
    const onConnected = vi.fn();
    backend.status.mockResolvedValueOnce({ ...connectedStatus, online: false, sessionExpired: true });
    render(<WeixinChannelPanel initialMode="bind" onConnected={onConnected} />);
    expect(await screen.findByRole("img", { name: "微信绑定二维码" })).toBeVisible();
    expect(onConnected).not.toHaveBeenCalled();
  });

  it("微信设置说明桌面权限，调整新任务默认位置不额外授权，保存失败保留选择", async () => {
    const onClose = vi.fn();
    backend.setWorkspaces.mockRejectedValueOnce("保存未完成");
    render(<WeixinChannelPanel initialMode="permissions" onClose={onClose} />);
    const workspace = await screen.findByRole("combobox", { name: "新任务默认工作区" });
    expect(workspace).toHaveValue("/repo/A");
    expect(screen.getByText(/项目、任务和任务成果.*桌面 Echo.*当前账号.*无需逐个授权/)).toBeVisible();
    expect(screen.getByText(/给《春季上新》项目发个任务，整理上线清单/)).toBeVisible();
    expect(screen.getByText(/\/文件 相对路径.*审批.*提问/)).toBeVisible();
    expect(screen.queryByText(/已连接|解除绑定|重新绑定|连接详情|微信指令/)).toBeNull();
    const save = screen.getByRole("button", { name: "保存" });
    expect(save).toBeDisabled();
    fireEvent.change(workspace, { target: { value: "/repo/B" } });
    expect(screen.getByRole("checkbox", { name: "/repo/B" })).not.toBeChecked();
    fireEvent.click(save);
    expect(await screen.findByText(/保存未完成/)).toBeVisible();
    expect(workspace).toHaveValue("/repo/B");
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(save);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(backend.setWorkspaces).toHaveBeenLastCalledWith(["/repo/A"], "/repo/B");
  });

  it("未指定工作区时不默认勾选，开启额外权限后仍自动创建独立任务目录", async () => {
    backend.status.mockResolvedValueOnce({ ...connectedStatus, allowedWorkspaces: [], defaultWorkspace: "" });
    render(<WeixinChannelPanel initialMode="permissions" />);
    const workspace = await screen.findByRole("combobox", { name: "新任务默认工作区" });
    expect(workspace).toHaveDisplayValue("每次自动创建独立任务目录");
    for (const box of screen.getAllByRole("checkbox")) expect(box).not.toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: "/repo/A" }));
    expect(workspace).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(backend.setWorkspaces).toHaveBeenCalledWith(["/repo/A"], ""));
  });

  it("取消勾选工作区后仍保留既有的新任务默认位置", async () => {
    render(<WeixinChannelPanel initialMode="permissions" />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "/repo/A" }));
    expect(screen.getByRole("combobox", { name: "新任务默认工作区" })).toHaveValue("/repo/A");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(backend.setWorkspaces).toHaveBeenCalledWith([], "/repo/A"));
  });

  it("微信设置撤销交接需要确认，取消编辑不会写入工作区", async () => {
    const onClose = vi.fn();
    backend.status.mockResolvedValueOnce({
      ...connectedStatus, sharedSessions: [{ sessionId: "session-one", cwd: "/repo/B", title: "单独任务" }],
    });
    backend.revokeSession.mockResolvedValueOnce(connectedStatus);
    render(<WeixinChannelPanel initialMode="permissions" onClose={onClose} />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "/repo/B" }));
    const revoke = screen.getByRole("button", { name: /撤销 单独任务/ });
    fireEvent.click(revoke);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/完成通知.*仍可.*操作/)).toBeVisible();
    expect(backend.revokeSession).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "撤销交接" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(backend.revokeSession).toHaveBeenCalledWith("session-one");
    expect(screen.queryByText("单独任务")).toBeNull();
    expect(screen.getByRole("checkbox", { name: "/repo/B" })).toBeChecked();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(backend.setWorkspaces).not.toHaveBeenCalled();
  });

  it("微信设置发现绑定已失效时不切换到扫码页", async () => {
    backend.status.mockResolvedValueOnce({ ...connectedStatus, connected: false, online: false });
    render(<WeixinChannelPanel initialMode="permissions" onClose={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/请先绑定微信/);
    expect(screen.queryByRole("button", { name: /二维码/ })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(backend.qrStart).not.toHaveBeenCalled();
  });

  it("在消息通道中加载微信状态并保存工作区授权", async () => {
    render(<WeixinChannelPanel />);

    expect(await screen.findByRole("heading", { name: "普通文件和后台通知（可选）" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "已连接" })).toBeInTheDocument();
    expect(backend.status).toHaveBeenCalledOnce();
    expect(backend.invoke).toHaveBeenCalledWith("weixin_task_workspaces");
    expect(screen.getByRole("checkbox", { name: /\/repo\/A/ })).toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: /\/repo\/B/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存微信设置" }));

    await waitFor(() => expect(backend.setWorkspaces).toHaveBeenCalledWith(["/repo/A", "/repo/B"], "/repo/A"));
    expect(screen.getByRole("button", { name: "保存微信设置" })).toBeDisabled();
  });

  it("默认工作区可恢复为自动创建，保留额外授权", async () => {
    render(<WeixinChannelPanel />);
    fireEvent.change(await screen.findByRole("combobox", { name: "新任务默认工作区" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "保存微信设置" }));
    await waitFor(() => expect(backend.setWorkspaces).toHaveBeenCalledWith(["/repo/A"], ""));
    expect(screen.getByRole("combobox", { name: "新任务默认工作区" })).toHaveValue("");
  });

  it("工作区读取失败时仍展示绑定状态并允许重试", async () => {
    backend.invoke.mockRejectedValueOnce("暂时无法读取");
    render(<WeixinChannelPanel />);
    expect(await screen.findByRole("heading", { name: "已连接" })).toBeInTheDocument();
    expect(screen.getByText(/工作区列表读取失败/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("checkbox", { name: /\/repo\/A/ })).toBeChecked();
  });

  it("已授权但不在当前目录列表的工作区仍可取消授权", async () => {
    backend.status.mockResolvedValueOnce({
      ...connectedStatus,
      allowedWorkspaces: ["/repo/old"],
      defaultWorkspace: "/repo/old",
    });
    render(<WeixinChannelPanel />);
    const stale = await screen.findByRole("checkbox", { name: "/repo/old" });
    expect(stale).toBeChecked();
    fireEvent.click(stale);
    fireEvent.click(screen.getByRole("button", { name: "保存微信设置" }));
    expect(screen.getByRole("combobox", { name: "新任务默认工作区" })).toHaveValue("/repo/old");
    await waitFor(() => expect(backend.setWorkspaces).toHaveBeenCalledWith([], "/repo/old"));
  });

  it("绑定状态读取失败时可重试而不丢失工作区数据", async () => {
    backend.status.mockRejectedValueOnce("凭据暂时不可用");
    render(<WeixinChannelPanel />);
    expect(await screen.findByText(/绑定状态读取失败/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("heading", { name: "已连接" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /\/repo\/A/ })).toBeChecked();
  });

  it("未绑定时仍能获取二维码并展示扫码入口", async () => {
    backend.status.mockResolvedValueOnce({
      connected: false,
      online: false,
      allowedWorkspaces: [],
      sharedSessions: [],
      pendingReplies: 0,
    });
    render(<WeixinChannelPanel />);

    fireEvent.click(await screen.findByRole("button", { name: "获取绑定二维码" }));
    expect(await screen.findByRole("img", { name: "微信绑定二维码" })).toBeInTheDocument();
    expect(backend.qrStart).toHaveBeenCalledOnce();
    expect(backend.qrPoll).toHaveBeenCalledOnce();
  });
});
