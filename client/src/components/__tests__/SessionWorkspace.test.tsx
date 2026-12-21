import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionWorkspace } from "@/lib/use-session-workspace";
import { agentSessionWorkspaceStatus, filesystemPickDirectory } from "@/lib/agent-client";
import { SessionWorkspaceDirectory, SessionWorkspaceNotice } from "../SessionWorkspace";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@/lib/tauri-kb-reader", () => ({ isTauriAvailable: () => true }));
vi.mock("@/lib/agent-client", () => ({ agentSessionWorkspaceStatus: vi.fn(), filesystemPickDirectory: vi.fn() }));
const reload = vi.fn(async () => {});
const toast = vi.fn();
const openDirectory = vi.fn();
const continueInWorkspace = vi.fn();
type FixtureProps = {
  id?: string; cwd?: string; sessionRestoring?: boolean; sessionNeedsModelSetup?: boolean;
  sessionRestoreError?: string; surfaceVisible?: boolean; directoryActions?: boolean; managedTaskWorkspace?: boolean;
};
function useFixture({
  id = "s1", cwd = "/original", sessionRestoring = false, sessionNeedsModelSetup = false,
  sessionRestoreError, surfaceVisible = true,
}: FixtureProps) {
  return useSessionWorkspace(id, cwd, {
    sessionRestoring, sessionNeedsModelSetup, sessionRestoreError, surfaceVisible, refreshSignal: null, onReload: reload, onToast: toast,
  });
}
function StateProbe({ workspace }: { workspace: ReturnType<typeof useSessionWorkspace> }) {
  return <span data-testid="workspace-state" data-notice={workspace.notice ?? ""} data-checking={String(workspace.checking)} />;
}
function Fixture({ directoryActions, managedTaskWorkspace, ...props }: FixtureProps) {
  const workspace = useFixture(props);
  return <><StateProbe workspace={workspace} />
    <SessionWorkspaceDirectory workspace={workspace} managedTaskWorkspace={managedTaskWorkspace} onOpen={openDirectory} showActions={directoryActions} onContinueInWorkspace={continueInWorkspace} />
    <SessionWorkspaceNotice workspace={workspace} managedTaskWorkspace={managedTaskWorkspace} onContinueInWorkspace={continueInWorkspace} />
    <button disabled={!workspace.canSend || workspace.busy}>发送任务</button></>;
}
function NoticeFixture({ managedTaskWorkspace, ...props }: FixtureProps) {
  const workspace = useFixture(props);
  return <><StateProbe workspace={workspace} />
    <SessionWorkspaceNotice workspace={workspace} managedTaskWorkspace={managedTaskWorkspace} onContinueInWorkspace={continueInWorkspace} />
    <button disabled={!workspace.canSend || workspace.busy}>发送任务</button></>;
}
const MISSING = "此对话的工作目录可能已被重命名或删除";
const UNBOUND = "此对话尚未连接，请重新连接工作目录";
const UNAVAILABLE = "此对话的工作目录暂时无法访问";
const settled = () => waitFor(() => expect(screen.getByTestId("workspace-state")).toHaveAttribute("data-checking", "false"));
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(agentSessionWorkspaceStatus).mockReset().mockImplementation(async (_id, cwd) => ({ cwd, status: "ready" }));
  vi.mocked(filesystemPickDirectory).mockReset().mockResolvedValue(null);
});

describe("fixed session workspace", () => {
  it("announces the workspace state through a persistent live region", async () => {
    const view = render(<NoticeFixture />);
    await settled();
    const live = view.container.querySelector('[aria-live="polite"]');
    expect(live).toBeInTheDocument();
    expect(live).toHaveTextContent("");
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "missing", continuable: true });
    fireEvent.focus(window);
    expect(await screen.findByText(MISSING)).toBeVisible();
    expect(live).toHaveTextContent(`工作目录状态：${MISSING}`);
    expect(screen.queryByRole("status")).toBeNull();
  });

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
    expect(screen.getByRole("button", { name: "打开文件夹" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "恢复连接" })).toBeNull();
    expect(screen.queryByRole("button", { name: "在新目录继续" })).toBeNull();
    expect(screen.getByTestId("workspace-state")).toHaveAttribute("data-notice", "");
    expect(toast).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("preserves a missing directory, blocks send, and reloads the same session on recovery", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValueOnce({ cwd: "/original", status: "missing", message: "not found", continuable: true });
    render(<Fixture />);
    await settled();
    expect(screen.getByTestId("workspace-state")).toHaveAttribute("data-notice", MISSING);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "打开文件夹" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "重新授权" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "在新目录继续" }));
    expect(continueInWorkspace).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "恢复连接" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "打开文件夹" })).toBeEnabled();
    expect(screen.getByTestId("workspace-state")).toHaveAttribute("data-notice", "");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(vi.mocked(agentSessionWorkspaceStatus).mock.calls.every(([id, cwd]) => id === "s1" && cwd === "/original")).toBe(true);
  });

  it("shows the missing-folder state beside the composer and explains what continuing keeps", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "missing", message: "ENOENT /original", continuable: true });
    render(<NoticeFixture />);
    const notice = await screen.findByRole("region", { name: "工作目录状态" });
    expect(notice).toHaveTextContent(MISSING);
    expect(notice).toHaveTextContent("/original");
    expect(notice).not.toHaveTextContent("ENOENT /original");
    expect(notice).toHaveTextContent("在新目录继续会创建新的接续对话，只保留对话记录，不会迁移原目录中的文件或成果。");
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "重新授权" })).toBeNull();
    expect(screen.getByRole("button", { name: "在新目录继续" })).toHaveClass("btn--primary");
    expect(screen.getByRole("button", { name: "恢复连接" })).toHaveClass("btn--ghost");
    fireEvent.click(screen.getByRole("button", { name: "在新目录继续" }));
    expect(continueInWorkspace).toHaveBeenCalledOnce();
    expect(toast).not.toHaveBeenCalled();
  });

  it("names a managed task folder in the notice instead of exposing its internal path", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/base/Tasks/01900000-0000-7000-8000-000000000000", status: "unavailable" });
    render(<NoticeFixture managedTaskWorkspace />);
    const notice = await screen.findByRole("region", { name: "工作目录状态" });
    expect(notice).toHaveTextContent("任务文件夹");
    expect(notice).not.toHaveTextContent("/base/Tasks/01900000-0000-7000-8000-000000000000");
    expect(notice.querySelector(".chatview__workspace-notice__path")).toHaveAttribute("title", "/base/Tasks/01900000-0000-7000-8000-000000000000");
    expect(notice).toHaveTextContent("此对话的工作目录暂时无法访问");
  });

  it("promotes reconnect when continuing in another folder is unavailable", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "missing", continuable: true });
    function NoContinueNotice() {
      return <SessionWorkspaceNotice workspace={useFixture({})} />;
    }
    render(<NoContinueNotice />);
    expect(await screen.findByText(MISSING)).toBeVisible();
    expect(screen.getByRole("button", { name: "恢复连接" })).toHaveClass("btn--primary");
    expect(screen.queryByRole("button", { name: "在新目录继续" })).toBeNull();
  });

  it("does not offer continuing for a project-bound session and explains why", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "missing", continuable: false });
    render(<NoticeFixture />);
    const notice = await screen.findByRole("region", { name: "工作目录状态" });
    expect(notice).toHaveTextContent(MISSING);
    expect(notice).toHaveTextContent("此对话只能在原工作目录继续，无法切换到新目录。原目录恢复后再点「恢复连接」。");
    expect(notice).not.toHaveTextContent("不会迁移原目录中的文件或成果");
    expect(screen.queryByRole("button", { name: "在新目录继续" })).toBeNull();
    expect(screen.getByRole("button", { name: "恢复连接" })).toHaveClass("btn--primary");
  });

  it("keeps recovery actions in the composer notice instead of duplicating them in the directory panel", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "missing", continuable: true });
    render(<Fixture />);
    expect(await screen.findByRole("region", { name: "工作目录状态" })).toHaveTextContent(MISSING);
    const notice = screen.getByRole("region", { name: "工作目录状态" });
    const directory = screen.getByRole("region", { name: "本任务工作目录" });
    expect(within(notice).getByRole("button", { name: "恢复连接" })).toBeVisible();
    expect(within(notice).getByRole("button", { name: "在新目录继续" })).toBeVisible();
    expect(within(directory).queryByRole("button", { name: "恢复连接" })).toBeNull();
    expect(within(directory).queryByRole("button", { name: "在新目录继续" })).toBeNull();
    expect(within(directory).getByRole("button", { name: "打开文件夹" })).toBeDisabled();
  });

  it("offers the same recovery actions inside a full-view directory panel", async () => {
    vi.mocked(agentSessionWorkspaceStatus)
      .mockResolvedValueOnce({ cwd: "/original", status: "missing", continuable: true })
      .mockResolvedValue({ cwd: "/original", status: "ready", loaded: true });
    render(<Fixture directoryActions />);
    const directory = screen.getByRole("region", { name: "本任务工作目录" });
    expect(await screen.findByText(MISSING)).toBeVisible();
    expect(within(directory).getByRole("button", { name: "恢复连接" })).toBeEnabled();
    fireEvent.click(within(directory).getByRole("button", { name: "在新目录继续" }));
    expect(continueInWorkspace).toHaveBeenCalledOnce();
    fireEvent.click(within(directory).getByRole("button", { name: "恢复连接" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
  });

  it("offers continuing in another folder only after the original folder is gone", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "unavailable" });
    render(<NoticeFixture />);
    const notice = await screen.findByRole("region", { name: "工作目录状态" });
    expect(notice).toHaveTextContent(UNAVAILABLE);
    expect(screen.getByRole("button", { name: "重新授权" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "重新授权" })).toHaveClass("btn--primary");
    expect(screen.getByRole("button", { name: "恢复连接" })).toHaveClass("btn--ghost");
    expect(screen.queryByRole("button", { name: "在新目录继续" })).toBeNull();
    expect(notice).not.toHaveTextContent("不会迁移原目录中的文件或成果");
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
    expect(screen.getByTestId("workspace-state")).toHaveAttribute("data-notice", "");
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByText("/second")).toBeInTheDocument();
  });

  it("only reports a disconnected session after restoration ends", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValueOnce({ cwd: "/original", status: "ready", loaded: false })
      .mockResolvedValueOnce({ cwd: "/original", status: "ready", loaded: false })
      .mockResolvedValue({ cwd: "/original", status: "ready", loaded: true });
    const view = render(<NoticeFixture sessionRestoring />);
    fireEvent.focus(window);
    expect(agentSessionWorkspaceStatus).not.toHaveBeenCalled();
    expect(screen.queryByText(UNBOUND)).toBeNull();
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();

    view.rerender(<NoticeFixture />);
    expect(await screen.findByText(UNBOUND)).toBeVisible();
    expect(screen.queryByRole("button", { name: "重新授权" })).toBeNull();
    expect(screen.getByRole("button", { name: "恢复连接" })).toHaveClass("btn--primary");
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "恢复连接" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
    expect(screen.queryByText(UNBOUND)).toBeNull();
  });

  it("restore failures keep the error banner authoritative instead of blaming the workspace", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "ready", loaded: false });
    render(<NoticeFixture sessionRestoreError="历史回放失败" />);
    await settled();
    expect(agentSessionWorkspaceStatus).toHaveBeenCalledOnce();
    expect(screen.queryByText(UNBOUND)).toBeNull();
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
    fireEvent.focus(window);
    await waitFor(() => expect(agentSessionWorkspaceStatus).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(UNBOUND)).toBeNull();
  });

  it("keeps the reconnect notice when the restore error equals the workspace status", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "ready", loaded: false, message: "历史回放失败" });
    render(<NoticeFixture sessionRestoreError="历史回放失败" />);
    expect(await screen.findByText(UNBOUND)).toBeVisible();
  });

  it("keeps directory diagnoses alongside a restore error banner", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "missing", message: "not found", continuable: true });
    render(<NoticeFixture sessionRestoreError="历史回放失败" />);
    expect(await screen.findByText(MISSING)).toBeVisible();
    expect(screen.getByRole("button", { name: "在新目录继续" })).toBeEnabled();
  });

  it("waits until the covered task surface returns before checking and notifying", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "ready", loaded: false });
    const view = render(<NoticeFixture surfaceVisible={false} />);
    expect(agentSessionWorkspaceStatus).not.toHaveBeenCalled();
    expect(screen.queryByText(UNBOUND)).toBeNull();
    view.rerender(<NoticeFixture surfaceVisible />);
    expect(await screen.findByText(UNBOUND)).toBeVisible();
    expect(agentSessionWorkspaceStatus).toHaveBeenCalledOnce();
  });

  it("discards an in-flight check when the task becomes covered and rechecks on return", async () => {
    let finish!: (value: { cwd: string; status: "missing" }) => void;
    vi.mocked(agentSessionWorkspaceStatus).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<NoticeFixture />);
    await waitFor(() => expect(agentSessionWorkspaceStatus).toHaveBeenCalledOnce());
    view.rerender(<NoticeFixture surfaceVisible={false} />);
    await act(async () => finish({ cwd: "/original", status: "missing" }));
    expect(screen.queryByText(MISSING)).toBeNull();
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "missing" });
    view.rerender(<NoticeFixture surfaceVisible />);
    expect(await screen.findByText(MISSING)).toBeVisible();
  });

  it("finishes an in-flight recovery when another surface covers the task", async () => {
    let finishRecoveryCheck!: (value: { cwd: string; status: "ready"; loaded: boolean }) => void;
    vi.mocked(agentSessionWorkspaceStatus)
      .mockResolvedValueOnce({ cwd: "/original", status: "missing" })
      .mockImplementationOnce(() => new Promise(resolve => { finishRecoveryCheck = resolve; }))
      .mockResolvedValue({ cwd: "/original", status: "ready", loaded: true });
    const view = render(<NoticeFixture />);
    expect(await screen.findByText(MISSING)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "恢复连接" }));
    await waitFor(() => expect(agentSessionWorkspaceStatus).toHaveBeenCalledTimes(2));
    view.rerender(<NoticeFixture surfaceVisible={false} />);
    await act(async () => finishRecoveryCheck({ cwd: "/original", status: "ready", loaded: true }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    view.rerender(<NoticeFixture surfaceVisible />);
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
    expect(screen.queryByText(MISSING)).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });

  it("does not trust a covered result until the return check finishes", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValueOnce({ cwd: "/original", status: "missing", continuable: true });
    const view = render(<NoticeFixture />);
    expect(await screen.findByText(MISSING)).toBeVisible();
    view.rerender(<NoticeFixture surfaceVisible={false} />);
    let finishReturnCheck!: (value: { cwd: string; status: "ready"; loaded: boolean }) => void;
    vi.mocked(agentSessionWorkspaceStatus).mockImplementationOnce(() => new Promise(resolve => { finishReturnCheck = resolve; }));
    view.rerender(<NoticeFixture surfaceVisible />);
    await waitFor(() => expect(agentSessionWorkspaceStatus).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("workspace-state")).toHaveAttribute("data-checking", "true");
    expect(screen.getByRole("button", { name: "正在检查…" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
    await act(async () => finishReturnCheck({ cwd: "/original", status: "ready", loaded: true }));
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
    expect(screen.queryByText(MISSING)).toBeNull();
  });

  it("does not ask to reconnect the workspace while model setup is pending", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "ready", loaded: false });
    render(<NoticeFixture sessionNeedsModelSetup />);
    await settled();
    expect(screen.queryByRole("region", { name: "工作目录状态" })).toBeNull();
    expect(screen.queryByRole("button", { name: "恢复连接" })).toBeNull();
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
  });

  it("旧任务的恢复请求不会锁住新任务，也不会把旧目录结果带入新任务", async () => {
    let finish!: () => void;
    reload.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValueOnce({ cwd: "/original", status: "missing" });
    const view = render(<Fixture />);
    await waitFor(() => expect(screen.getByRole("button", { name: "恢复连接" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "恢复连接" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
    view.rerender(<Fixture id="s2" cwd="/second" />);
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
    await act(async () => finish());
    expect(screen.getByText("/second")).toBeInTheDocument();
    expect(screen.queryByText("/original")).toBeNull();
    expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled();
  });

  it("keeps the persistent notice stable across rechecks and shows it again after a new failure", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "missing", message: "ENOENT /original" });
    render(<NoticeFixture />);
    expect(await screen.findByText(MISSING)).toBeVisible();
    expect(screen.getAllByText(MISSING)).toHaveLength(1);
    expect(screen.queryByText("ENOENT /original")).toBeNull();
    fireEvent.focus(window);
    await waitFor(() => expect(agentSessionWorkspaceStatus).toHaveBeenCalledTimes(2));
    expect(screen.getAllByText(MISSING)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "恢复连接" }));
    await waitFor(() => expect(agentSessionWorkspaceStatus).toHaveBeenCalledTimes(3));
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "ready", loaded: true });
    fireEvent.click(screen.getByRole("button", { name: "恢复连接" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "发送任务" })).toBeEnabled());
    expect(screen.queryByText(MISSING)).toBeNull();
    vi.mocked(agentSessionWorkspaceStatus).mockResolvedValue({ cwd: "/original", status: "missing" });
    fireEvent.focus(window);
    expect(await screen.findByText(MISSING)).toBeVisible();
  });

  it("访问失败使用独立文案，不把权限或检查失败说成目录被删除", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockRejectedValue(new Error("EACCES /original"));
    render(<NoticeFixture />);
    expect(await screen.findByText(UNAVAILABLE)).toBeVisible();
    expect(screen.queryByText(MISSING)).toBeNull();
    expect(screen.getByRole("button", { name: "发送任务" })).toBeDisabled();
    fireEvent.focus(window);
    await waitFor(() => expect(agentSessionWorkspaceStatus).toHaveBeenCalledTimes(2));
    expect(screen.getAllByText(UNAVAILABLE)).toHaveLength(1);
    expect(toast).not.toHaveBeenCalled();
  });

  it("switching to another failing session shows the new session's directory without stale results", async () => {
    vi.mocked(agentSessionWorkspaceStatus).mockImplementation(async (_id, cwd) => ({ cwd, status: "missing" }));
    const view = render(<NoticeFixture />);
    expect(await screen.findByText(MISSING)).toBeVisible();
    expect(screen.getByText("/original")).toBeInTheDocument();
    view.rerender(<NoticeFixture id="s2" cwd="/second" />);
    await waitFor(() => expect(screen.getByText("/second")).toBeInTheDocument());
    expect(screen.queryByText("/original")).toBeNull();
    expect(screen.getAllByText(MISSING)).toHaveLength(1);
  });
});
