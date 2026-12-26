import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/kb-source-storage", () => ({ hydrateKnowledgeSources: vi.fn(async () => {}) }));
vi.mock("@/lib/artifact-catalog", async original => ({ ...await original<object>(), indexTaskArtifacts: vi.fn() }));
vi.mock("@/stores/projects-store", async original => ({
  ...await original<object>(), hydrateProjectsFromBackend: vi.fn(async () => {}),
}));
vi.mock("../ThemeProvider", () => ({ ThemeProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("../TitleBar", () => ({ TitleBar: () => null }));
vi.mock("../HomePage", () => ({ HomePage: () => <div>首页</div> }));
vi.mock("../TasksPanel", () => ({ TasksPanel: () => null }));
vi.mock("../TopbarActions", () => ({ TopbarActions: () => null }));
vi.mock("../FolderTrustDialog", () => ({ FolderTrustDialog: () => null }));
vi.mock("../Sidebar", () => ({ Sidebar: ({ onSelect, onNavigate, onOpenSearch }: {
  onSelect: (id: string) => void; onNavigate: (label: string) => void; onOpenSearch: () => void;
}) => <>
  <button onClick={() => onSelect("source")}>打开源会话</button>
  <button onClick={onOpenSearch}>打开搜索</button>
  <button onClick={() => onNavigate("项目")}>导航项目</button>
</> }));
vi.mock("../ChatView", () => ({ ChatView: ({ notice }: { notice?: ReactNode }) => <div>真实会话已加载{notice}</div> }));
vi.mock("@/features/groups/GroupChat", () => ({
  GroupChat: ({ group, onBack, backLabel, loadError }: {
    group: { name: string }; onBack: () => void; backLabel: string; loadError?: string | null;
  }) => <div>专家团工作区<span>{group.name}</span>{loadError && <p role="alert">{loadError}</p>}
    <button onClick={onBack}>{backLabel}</button></div>,
}));
vi.mock("../PlaceholderPage", () => ({ PlaceholderPage: ({ label }: { label: string }) => <span>{label}页面</span> }));
const sessionCatalog = vi.hoisted(() => vi.fn<() => Promise<import("@/lib/types").SessionSummary[]>>());
vi.mock("@/lib/agent-client", async original => ({
  ...await original<object>(), agentInit: vi.fn(), agentAuthStatus: vi.fn(), providersList: vi.fn(),
  agentListWorkspaces: vi.fn(async () => []),
  agentListSessionHistory: vi.fn(async () => ({
    sessions: await sessionCatalog(),
    nextCursor: null,
    nextArchiveCursor: null,
    incomplete: false,
  })),
  agentFindSessionSummary: vi.fn(async (sessionId: string) =>
    (await sessionCatalog()).find(entry => entry.sessionId === sessionId) ?? null),
  agentRecoverSession: vi.fn(async () => ({ modelId: 'model-a' })), subscribeAgentEvents: vi.fn(async () => () => {}),
  replayPendingAgentInteractions: vi.fn(async () => {}),
  internalReload: vi.fn(async () => {}),
}));

const trayReview = vi.hoisted(() => ({ onAction: null as null | ((action: { id: string; kind: string; targetId?: string }) => Promise<void>) }));
vi.mock("@/lib/use-desktop-tray", () => ({ useDesktopTray: (_ready: boolean, action: typeof trayReview.onAction) => { trayReview.onAction = action; } }));
import { useOrgSessionStore } from "@/stores/org-session-store";
import { useGroupStore } from "@/features/groups/group-store";
import type { Group } from "@/features/groups/group-client";
import { TrayActionCancelled } from "@/lib/desktop-tray-connection";
import App from "@/App";
import * as client from "@/lib/agent-client";
import { useSessionsStore } from "@/stores/sessions-store";
import { useSessionStore } from "@/stores/session-store";
import { useProjectsStore } from "@/stores/projects-store";

const auth = { ready: true, runtimeReady: true, synchronized: true, providers: ['model-a'], runtimeModels: ['model-a'], defaultModelId: 'model-a' };
beforeAll(async () => { await import("../SettingsPanel"); });
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear();
  vi.mocked(listen).mockImplementation(async () => () => {});
  useGroupStore.setState({ groups: [], currentId: null, current: null, error: null, selectionError: null, snapshotChanges: new Map() });
  useSessionsStore.setState(useSessionsStore.getInitialState()); useSessionStore.setState(useSessionStore.getInitialState());
  useProjectsStore.setState({ ...useProjectsStore.getInitialState(), projects: [] });
  vi.mocked(client.agentInit).mockResolvedValue({ ok: true, cwd: '/workspace', auth } as never);
  vi.mocked(client.agentAuthStatus).mockResolvedValue(auth);
  vi.mocked(client.providersList).mockResolvedValue({ providers: [], models: [{ modelId: 'model-a', name: '模型 A', providerId: 'p' }] } as never);
  vi.mocked(sessionCatalog).mockResolvedValue([{ sessionId: 'source', title: '源会话', cwd: '/workspace', currentModelId: 'model-a' }] as never);
  vi.mocked(client.agentRecoverSession).mockReset().mockResolvedValue({ modelId: 'model-a' });
  vi.mocked(invoke).mockImplementation(async command =>
    ['notification_take_pending_opens', 'pending_external_operations'].includes(command) ? [] : null);
});
afterEach(() => vi.unstubAllGlobals());
async function start() {
  render(<App />); await screen.findByText('首页'); await waitFor(() => expect(sessionCatalog).toHaveBeenCalled());
  await act(async () => { useOrgSessionStore.setState({ session: { accountId: "active-org" } as never }); }); fireEvent.click(screen.getByRole('button', { name: '打开源会话' }));
  await screen.findByText('真实会话已加载');
  act(() => useSessionStore.getState().setMessages([{ id: 'user', role: 'user', complete: true, parts: [{ kind: 'text', text: '保留当前上下文' }] }]));
}
const groupFixture = (id = 'test-team'): Group => ({
  id, projectBinding: { projectId: "project", accountId: "active-org" }, name: id, goal: '产品评审', cwd: '/workspace', sourceSessionId: null,
  sourceTeamId: null, coordinatorId: 'coordinator', members: [], messages: [],
  works: [], decisions: [], archived: false, pinned: false, paused: false,
  updatedAt: 1, revision: 1,
});
function prepareGroup(group: Group, snapshot: () => Promise<Group>) {
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "group_snapshot") return snapshot();
    if (command === "group_list") return [group];
    if (command === "notification_take_pending_opens") return [];
    return null;
  });
  act(() => useGroupStore.setState({ groups: [group], current: null, currentId: null, error: null }));
}
const openGroup = (group: Group) => trayReview.onAction!({ id: '1', kind: 'group', targetId: group.id });

describe('catalog search navigation', () => {
  it("opens a legacy development conversation without starting the retired runtime", async () => {
    const workspaces = JSON.stringify([{ cwd: "/workspace", sessionCount: 1 }]);
    localStorage.setItem("echo-coding-workspaces", workspaces);
    vi.mocked(sessionCatalog).mockResolvedValue([{
      sessionId: "source", title: "代码开发：历史任务", cwd: "/workspace", currentModelId: "model-a",
    }] as never);
    await start();
    expect(client.agentRecoverSession).toHaveBeenCalledWith("source", "/workspace");
    expect(useSessionsStore.getState().currentSessionId).toBe("source");
    expect(vi.mocked(invoke).mock.calls.some(([method]) => method.startsWith("coding_"))).toBe(false);
    expect(vi.mocked(listen).mock.calls.some(([event]) => event.startsWith("coding://"))).toBe(false);
    expect(localStorage.getItem("echo-coding-workspaces")).toBe(workspaces);
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    fireEvent.click(screen.getByRole("button", { name: "查看迁移资料" }));
    expect(await screen.findByRole("heading", { name: "旧版工作台资料" })).toBeVisible();
    expect(screen.getByRole("button", { name: "导出旧版草稿和队列" })).toBeVisible();
    expect(await screen.findByRole("button", { name: "刷新操作列表" })).toBeVisible();
    const categories = screen.getByRole("navigation", { name: "设置分类" });
    fireEvent.click(within(categories).getByRole("button", { name: "数据管理" }));
    await waitFor(() => expect(screen.queryByText("核验目录限制", { exact: true })).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "旧版工作台资料" })).toBeVisible();
    expect(screen.getByRole("button", { name: "导出旧版草稿和队列" })).toBeVisible();
  });

  it('keeps the actual search open after a native load failure and retries the selected task', async () => {
    await start();
    const targetId = 'retry-target';
    act(() => useSessionsStore.getState().upsert({ sessionId: targetId, title: '另一个任务', cwd: '/workspace', currentModelId: 'model-a' }));
    let rejectLoad!: (error: Error) => void;
    const firstLoad = new Promise<never>((_, reject) => { rejectLoad = reject; });
    let targetAttempts = 0;
    const recoverSession = vi.mocked(client.agentRecoverSession);
    recoverSession.mockImplementation(async sessionId => {
      if (sessionId === targetId && ++targetAttempts === 1) return firstLoad;
      return { modelId: 'model-a' };
    });
    fireEvent.click(screen.getByRole('button', { name: '打开搜索' }));
    const search = await screen.findByRole('dialog', { name: '搜索会话' });
    fireEvent.click(within(search).getByRole('button', { name: '另一个任务 /workspace' }));
    await waitFor(() => expect(recoverSession).toHaveBeenCalledWith(targetId, '/workspace'));
    expect(within(search).getByRole('status')).toHaveTextContent('会话已打开，正在恢复历史');
    expect(within(search).getByRole('button', { name: '关闭搜索并进入会话' })).toBeEnabled();
    await act(async () => { rejectLoad(new Error('读取会话失败')); });
    expect(within(search).getByRole('alert')).toHaveTextContent('读取会话失败');
    expect(search).toBeInTheDocument();
    fireEvent.click(within(search).getByRole('button', { name: '重试打开' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '搜索会话' })).toBeNull());
    expect(recoverSession).toHaveBeenLastCalledWith(targetId, '/workspace');
    expect(targetAttempts).toBe(2);
    expect(useSessionsStore.getState().currentSessionId).toBe(targetId);
    expect(useSessionStore.getState().error).toBeNull();
  });

  it.each(["success", "failure"])("关闭搜索会取消尚未确认会话归属的选择 %s", async outcome => {
    await start();
    const targetId = "pending-search-target";
    act(() => useSessionsStore.getState().upsert({
      sessionId: targetId, title: "待确认任务", cwd: "/workspace", currentModelId: "model-a",
    }));
    let resolveOwner!: (owner: null) => void;
    let rejectOwner!: (error: Error) => void;
    const owner = new Promise<null>((resolve, reject) => { resolveOwner = resolve; rejectOwner = reject; });
    const ipc = vi.mocked(invoke);
    const defaultInvoke = ipc.getMockImplementation();
    ipc.mockImplementation(async (command, args) => {
      if (command === "group_owner" && args && "sessionId" in args && args.sessionId === targetId) return owner;
      return defaultInvoke?.(command, args);
    });

    const open = async () => {
      fireEvent.click(screen.getByRole("button", { name: "打开搜索" }));
      return screen.findByRole("dialog", { name: "搜索会话" });
    };
    const first = await open();
    fireEvent.click(within(first).getByRole("button", { name: "待确认任务 /workspace" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("group_owner", { sessionId: targetId }));
    expect(within(first).getByRole("status")).toHaveTextContent("正在打开");
    expect(useSessionsStore.getState().currentSessionId).toBe("source");
    fireEvent.click(within(first).getByRole("button", { name: "取消打开" }));
    const reopened = await open();

    await act(async () => {
      if (outcome === "success") resolveOwner(null);
      else rejectOwner(new Error("旧查询归属失败"));
    });
    expect(screen.getByRole("dialog", { name: "搜索会话" })).toBe(reopened);
    expect(screen.queryByText(/旧查询归属失败/)).not.toBeInTheDocument();
    expect(within(reopened).queryByRole("alert")).not.toBeInTheDocument();
    expect(useSessionsStore.getState().currentSessionId).toBe("source");
    expect(client.agentRecoverSession).not.toHaveBeenCalledWith(targetId, "/workspace");
  });

  it("关闭搜索后，迟到的专家团快照不会切换当前页面或选中专家团", async () => {
    await start();
    const targetId = "pending-group-search-target";
    const group = groupFixture("pending-search-group");
    act(() => useSessionsStore.getState().upsert({
      sessionId: targetId, title: "协作任务", cwd: "/workspace", currentModelId: "model-a",
    }));
    let finishSnapshot!: (group: Group) => void;
    const snapshot = new Promise<Group>(resolve => { finishSnapshot = resolve; });
    prepareGroup(group, () => snapshot);
    const ipc = vi.mocked(invoke);
    const defaultInvoke = ipc.getMockImplementation();
    ipc.mockImplementation(async (command, args) => {
      if (command === "group_owner" && args && "sessionId" in args && args.sessionId === targetId) return group.id;
      return defaultInvoke?.(command, args);
    });

    fireEvent.click(screen.getByRole("button", { name: "打开搜索" }));
    const search = await screen.findByRole("dialog", { name: "搜索会话" });
    try {
      fireEvent.click(within(search).getByRole("button", { name: "协作任务 /workspace" }));
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("group_snapshot", { groupId: group.id }));
      expect(within(search).getByRole("status")).toHaveTextContent("正在打开");
      fireEvent.keyDown(within(search).getByRole("textbox"), { key: "Escape" });
      expect(search).not.toBeInTheDocument();
    } finally {
      await act(async () => { finishSnapshot(group); });
    }
    expect(screen.queryByText("专家团工作区")).not.toBeInTheDocument();
    expect(useGroupStore.getState().currentId).toBeNull();
    expect(useSessionsStore.getState().currentSessionId).toBe("source");
  });

  it("通过搜索快捷键打开任务列表，方向键和 Esc 可用", async () => {
    await start();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const search = await screen.findByRole("dialog", { name: "搜索会话" });
    const input = within(search).getByRole("textbox", { name: "搜索会话标题或内容" });
    expect(input).toHaveFocus();
    expect(within(search).getByRole("heading", { name: "最近任务" })).toBeVisible();
    expect(within(search).queryByRole("button", { name: "新建任务" })).toBeNull();
    expect(within(search).queryByRole("button", { name: "查看项目" })).toBeNull();
    expect(within(search).queryByText(/Esc 关闭/)).toBeNull();

    fireEvent.keyDown(input, { key: "ArrowDown" });
    const result = within(search).getByRole("button", { name: "源会话 /workspace" });
    expect(result).toHaveFocus();
    fireEvent.keyDown(result, { key: "Escape" });
    expect(search).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const reopened = await screen.findByRole("dialog", { name: "搜索会话" });
    fireEvent.click(within(reopened).getByRole("button", { name: "关闭" }));
    expect(reopened).not.toBeInTheDocument();
    expect(useSessionsStore.getState().currentSessionId).toBe("source");
  });

});

describe('desktop tray group navigation', () => {
  it('recovers a project tray action before the renderer catalog has loaded', async () => {
    await start();
    const group = groupFixture();
    prepareGroup(group, async () => group);
    act(() => useGroupStore.setState({ groups: [] }));
    await act(async () => { await openGroup(group); });
    await screen.findByText('专家团工作区');
    expect(useGroupStore.getState().current?.id).toBe(group.id);
    expect(useProjectsStore.getState().activeProjectId).toBe("shared:project");
    fireEvent.click(screen.getByRole("button", { name: "返回项目" }));
    expect(await screen.findByText("项目页面")).toBeVisible();
  });

  it("返回项目后，未完成的打开不会在后台恢复原专家团", async () => {
    const original = groupFixture("return-to-project-original");
    const target = groupFixture("return-to-project-pending");
    let emitChange!: (id: string) => void;
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === "group://changed") emitChange = id => handler({ payload: { groupId: id } } as never);
      return () => {};
    });
    await start();
    let finishTarget!: (error: Error) => void;
    const pending = new Promise<Group>((_, reject) => { finishTarget = reject; });
    let latest = original;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "group_list") return [latest, target];
      if (command === "group_snapshot") return args && "groupId" in args && args.groupId === original.id ? latest : pending;
      return [];
    });
    await act(async () => { await openGroup(original); });
    expect(await screen.findByText(original.name)).toBeVisible();
    const originalReads = () => vi.mocked(invoke).mock.calls.filter(([command, args]) =>
      command === "group_snapshot" && args && "groupId" in args && args.groupId === original.id).length;
    const before = originalReads();
    let opening!: Promise<void>;
    act(() => { opening = openGroup(target); });
    const cancelled = expect(opening).rejects.toBeInstanceOf(TrayActionCancelled);
    latest = { ...original, revision: 2 };
    act(() => emitChange(original.id));
    await waitFor(() => expect(useGroupStore.getState().groups.find(group => group.id === original.id)?.revision).toBe(2));
    fireEvent.click(await screen.findByRole("button", { name: "返回项目" }));
    expect(await screen.findByText("项目页面")).toBeVisible();
    await act(async () => { finishTarget(new Error("目标专家团暂时无法打开")); await cancelled; });
    expect(screen.getByText("项目页面")).toBeVisible();
    expect(useGroupStore.getState().currentId).toBeNull();
    expect(originalReads()).toBe(before);
  });

  it('preserves a newer page selection when the group snapshot finishes late', async () => {
    await start();
    const group = groupFixture();
    let finish!: (value: Group) => void;
    const gate = new Promise<Group>(resolve => { finish = resolve; });
    prepareGroup(group, () => gate);
    let opening!: Promise<void>;
    act(() => { opening = openGroup(group); });
    const cancelled = expect(opening).rejects.toBeInstanceOf(TrayActionCancelled);
    fireEvent.click(screen.getByRole('button', { name: '导航项目' }));
    await screen.findByText('项目页面');
    await act(async () => { finish(group); await cancelled; });
    expect(screen.getByText('项目页面')).toBeInTheDocument();
    expect(screen.queryByText('专家团工作区')).not.toBeInTheDocument();
  });

  it('preserves a newer session selection when the group snapshot finishes late', async () => {
    await start();
    const group = groupFixture();
    let finish!: (value: Group) => void;
    const gate = new Promise<Group>(resolve => { finish = resolve; });
    prepareGroup(group, () => gate);
    let opening!: Promise<void>;
    act(() => { opening = openGroup(group); });
    const cancelled = expect(opening).rejects.toBeInstanceOf(TrayActionCancelled);
    fireEvent.click(screen.getByRole('button', { name: '打开源会话' }));
    await act(async () => {});
    await act(async () => { finish(group); await cancelled; });
    expect(screen.getByText('真实会话已加载')).toBeInTheDocument();
    expect(useSessionsStore.getState().currentSessionId).toBe('source');
    expect(screen.queryByText('专家团工作区')).not.toBeInTheDocument();
  });

  it('keeps the current page on failure and allows a fresh successful retry', async () => {
    await start();
    const group = groupFixture();
    const snapshot = vi.fn().mockRejectedValueOnce(new Error('读取失败')).mockResolvedValue(group);
    prepareGroup(group, snapshot);
    await act(async () => { await expect(openGroup(group)).rejects.toThrow('读取失败'); });
    expect(screen.getByText('真实会话已加载')).toBeInTheDocument();
    await act(async () => { await openGroup(group); });
    await screen.findByText('专家团工作区');
  });

  it.each(['directory', 'snapshot'])('正常打开另一协作时不显示目录读取错误（%s 先返回）', async first => {
    await start();
    const original = groupFixture('原来的专家团');
    const target = groupFixture('已正常打开的专家团');
    prepareGroup(original, async () => original);
    await act(async () => { await openGroup(original); });
    expect(await screen.findByText(original.name)).toBeVisible();
    act(() => useGroupStore.setState({ groups: [original, target] }));
    let finishSnapshot!: (group: Group) => void;
    let failDirectory!: (error: Error) => void;
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === 'group_snapshot') return new Promise(resolve => { finishSnapshot = resolve; });
      if (command === 'group_list') return new Promise((_, reject) => { failDirectory = reject; });
      return null;
    });
    await act(async () => {
      const opening = openGroup(target);
      const refreshing = useGroupStore.getState().refresh();
      await waitFor(() => expect(finishSnapshot).toBeTypeOf('function'));
      if (first === 'directory') {
        failDirectory(new Error('合成目录读取失败'));
        await refreshing;
        finishSnapshot(target);
      } else {
        finishSnapshot(target);
        await opening;
        failDirectory(new Error('合成目录读取失败'));
      }
      await Promise.all([opening, refreshing]);
    });
    expect(await screen.findByText(target.name)).toBeVisible();
    expect(useGroupStore.getState().error).toBe('合成目录读取失败');
    expect(screen.queryByText('合成目录读取失败')).not.toBeInTheDocument();
  });

  it('consumes a stale standalone group action without opening any collaboration', async () => {
    await start();
    const group = { ...groupFixture(), projectBinding: null };
    const snapshot = vi.fn().mockResolvedValue(group);
    prepareGroup(group, snapshot);
    await act(async () => { await expect(openGroup(group)).rejects.toBeInstanceOf(TrayActionCancelled); });
    expect(snapshot).not.toHaveBeenCalled();
    expect(screen.getByText('真实会话已加载')).toBeVisible();
  });

  it('rejects archived groups before starting a native load', async () => {
    await start();
    const group = { ...groupFixture(), archived: true };
    const snapshot = vi.fn().mockResolvedValue(group);
    prepareGroup(group, snapshot);
    await act(async () => { await expect(openGroup(group)).rejects.toThrow('项目协作已归档'); });
    expect(snapshot).not.toHaveBeenCalled();
    expect(screen.getByText('真实会话已加载')).toBeInTheDocument();
  });



});
