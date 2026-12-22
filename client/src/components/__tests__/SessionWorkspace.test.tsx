import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionWorkspace } from "@/lib/use-session-workspace";
import { agentSessionWorkspaceStatus, filesystemPickDirectory } from "@/lib/agent-client";
import { SessionWorkspaceDirectory } from "../SessionWorkspace";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@/lib/tauri-kb-reader", () => ({ isTauriAvailable: () => true }));
vi.mock("@/lib/agent-client", () => ({ agentSessionWorkspaceStatus: vi.fn(), filesystemPickDirectory: vi.fn() }));
const reload = vi.fn(async () => {});
const toast = vi.fn();
const openDirectory = vi.fn();
const continueInWorkspace = vi.fn();
function Fixture({ id = "s1", cwd = "/original", sessionRestoring = false }: { id?: string; cwd?: string; sessionRestoring?: boolean }) {
  const workspace = useSessionWorkspace(id, cwd, { sessionRestoring, refreshSignal: null, onReload: reload, onToast: toast });
  return <><SessionWorkspaceDirectory workspace={workspace} onOpen={openDirectory} onContinueInWorkspace={continueInWorkspace} />
    <button disabled={!workspace.canSend || workspace.busy}>发送任务</button></>;
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(agentSessionWorkspaceStatus).mockReset().mockImplementation(async (_id, cwd) => ({ cwd, status: "ready" }));
  vi.mocked(filesystemPickDirectory).mockReset().mockResolvedValue(null);
});

describe("fixed session workspace", () => {
  it("opens the bound directory directly from Files", async () => {
    render(<Fixture />);
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
    expect(screen.getByText("/original")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开文件夹" }));
    expect(openDirectory).toHaveBeenCalledOnce();
    expect(toast).not.toHaveBeenCalled();
  });

  it("keeps sending available for a missing managed folder without a recovery notice", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "missing", recoverable: true });
    render(<Fixture />);
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "打开文件夹" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "恢复连接" })).toBeNull();
    expect(screen.queryByRole("button", { name: "在新目录继续" })).toBeNull();
    expect(toast).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "打开文件夹" }));
    expect(toast).toHaveBeenCalledExactlyOnceWith("该对话的工作目录可能已被重命名或删除");
    expect(openDirectory).not.toHaveBeenCalled();
  });

  it("preserves a missing directory, blocks send, and reloads the same session on recovery", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValueOnce({ cwd: "/original", status: "missing", message: "not found" });
    render(<Fixture />);
    await screen.findByRole("button", { name: "在新目录继续" });
    expect(toast).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "打开文件夹" }));
    expect(toast).toHaveBeenCalledExactlyOnceWith("该对话的工作目录可能已被重命名或删除");
    fireEvent.click(screen.getByRole("button", { name: "在新目录继续" }));
    expect(continueInWorkspace).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "恢复连接" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "打开文件夹" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(vi.mocked(agentSessionWorkspaceStatus).mock.calls.every(([id, cwd]) => id === "s1" && cwd === "/original")).toBe(true);
  });

  it("reauthorizes only the original directory; another folder starts a separate task", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "unavailable" });
    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce("/other").mockResolvedValueOnce(null);
    render(<Fixture />);
    await waitFor(() => expect(screen.getByRole("button", { name: "恢复连接" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "重新授权" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining("原目录")));
    expect(filesystemPickDirectory).toHaveBeenCalledWith("/original");
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "重新授权" }));
    await waitFor(() => expect(filesystemPickDirectory).toHaveBeenCalledTimes(2));
    expect(reload).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", { name: "重新授权" })).toBeEnabled());
  });

  it("reauthorization reloads history only after the original folder becomes available", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValueOnce({ cwd: "/original", status: "unavailable" });
    vi.mocked(filesystemPickDirectory).mockResolvedValue("/original");
    render(<Fixture />);
    await waitFor(() => expect(screen.getByRole("button", { name: "恢复连接" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "重新授权" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
  });

  it("ignores a late unavailable result from the previous session", async () => {
    let resolve!: (value: { cwd: string; status: "missing" }) => void;
    vi.mocked(agentSessionWorkspaceStatus).mockImplementationOnce(() => new Promise(accept => { resolve = accept; }));
    const view = render(<Fixture />);
    view.rerender(<Fixture id="s2" cwd="/second" />);
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
    await act(async () => resolve({ cwd: "/original", status: "missing" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByText("/second")).toBeInTheDocument();
  });

  it("only reports a disconnected session after restoration ends", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValueOnce({cwd:"/original",status:"ready",loaded:false})
      .mockResolvedValueOnce({cwd:"/original",status:"ready",loaded:false})
      .mockResolvedValue({cwd:"/original",status:"ready",loaded:true});
    const view = render(<Fixture sessionRestoring />);
    fireEvent.focus(window);
    expect(agentSessionWorkspaceStatus).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();

    view.rerender(<Fixture />);
    await waitFor(() => expect(toast).toHaveBeenCalledExactlyOnceWith("此对话尚未连接，请重新连接工作目录"));
    expect(screen.getByRole("button", {name:"发送任务"})).toBeDisabled();
    fireEvent.click(screen.getByRole("button", {name:"恢复连接"}));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole("button", {name:"发送任务"})).toBeEnabled());
  });

  it("旧任务的恢复请求不会锁住新任务，也不会把旧目录结果带入新任务", async () => {
    let finish!: () => void;
    reload.mockImplementationOnce(() => new Promise<void>(resolve => {finish=resolve;}));
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValueOnce({cwd:"/original",status:"missing"});
    const view = render(<Fixture />);
    await waitFor(() => expect(screen.getByRole("button", { name: "恢复连接" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", {name:"恢复连接"}));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", {name:"发送任务"})).toBeDisabled();
    view.rerender(<Fixture id="s2" cwd="/second" />);
    await waitFor(() => expect(screen.getByRole("button", {name:"发送任务"})).toBeEnabled());
    await act(async () => finish());
    expect(screen.getByText("/second")).toBeInTheDocument();
    expect(screen.queryByText("/original")).toBeNull();
    expect(screen.getByRole("button", {name:"发送任务"})).toBeEnabled();
  });

  it("目录缺失时自动检查保持静默，只有点击打开文件夹才提示", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "missing", message: "ENOENT /original" });
    render(<Fixture />);
    await screen.findByRole("button", { name: "恢复连接" });
    expect(toast).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "打开文件夹" }));
    expect(toast).toHaveBeenCalledExactlyOnceWith("该对话的工作目录可能已被重命名或删除");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("查看原因")).toBeNull();
    expect(screen.queryByText("ENOENT /original")).toBeNull();
    fireEvent.focus(window);
    await waitFor(() => expect(agentSessionWorkspaceStatus).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "恢复连接" }));
    await waitFor(() => expect(agentSessionWorkspaceStatus).toHaveBeenCalledTimes(3));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "ready", loaded: true });
    fireEvent.click(screen.getByRole("button", { name: "恢复连接" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "missing" });
    fireEvent.focus(window);
    await screen.findByRole("button", { name: "恢复连接" });
    expect(toast).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "打开文件夹" }));
    expect(toast).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenLastCalledWith("该对话的工作目录可能已被重命名或删除");
  });

  it("访问失败使用独立文案，不把权限或检查失败说成目录被删除", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockRejectedValue(new Error("EACCES /original"));
    render(<Fixture />);
    await waitFor(() => expect(toast).toHaveBeenCalledExactlyOnceWith("此对话的工作目录暂时无法访问"));
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
    fireEvent.focus(window);
    await waitFor(() => expect(agentSessionWorkspaceStatus).toHaveBeenCalledTimes(2));
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("切换到另一个失效会话会提示新会话，旧结果不会串入", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockImplementation(async (_id, cwd) => ({ cwd, status: "unavailable" }));
    const view = render(<Fixture />);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    view.rerender(<Fixture id="s2" cwd="/second" />);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    expect(screen.getByText("/second")).toBeInTheDocument();
    expect(screen.queryByText("/original")).toBeNull();
  });
});
