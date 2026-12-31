import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps, ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useKnowledgeStore } from "@/stores/knowledge-store";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/kb-source-storage", () => ({ hydrateKnowledgeSources: vi.fn(async () => {}) }));
vi.mock("@/lib/artifact-catalog", async original => ({ ...await original<object>(), indexTaskArtifacts: vi.fn() }));
vi.mock("@/stores/projects-store", async (original) => ({
  ...await original<object>(), hydrateProjectsFromBackend: vi.fn(async () => {}),
}));
vi.mock("../ThemeProvider", () => ({ ThemeProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("../TitleBar", () => ({ TitleBar: () => null }));
vi.mock("../HomePage", () => ({ HomePage: (props: ComponentProps<typeof import("../HomePage").HomePage>) => <div>首页
  <button onClick={() => void props.onClientSlashCommand?.({ name: "flush", args: "" })}>无任务提取</button>
</div> }));
vi.mock("../SettingsPanel", () => ({ SettingsPanel: (props: ComponentProps<typeof import("../SettingsPanel").SettingsPanel>) => <div data-testid="memory-settings-context">{props.initialSection}:{props.sessionId}:{props.cwd}</div> }));
vi.mock("../PlaceholderPage", () => ({ PlaceholderPage: (props: ComponentProps<typeof import("../PlaceholderPage").PlaceholderPage>) => <button onClick={() => void props.onClientSlashCommand?.({ name: "flush", args: "" })}>非任务页提取</button> }));
vi.mock("../TasksPanel", () => ({ TasksPanel: () => null }));
vi.mock("../TopbarActions", () => ({ TopbarActions: () => null }));
vi.mock("../FolderTrustDialog", () => ({ FolderTrustDialog: () => null }));
vi.mock("../Sidebar", () => ({ Sidebar: ({ onSelect, onDeleteSession, onNavigate }: { onSelect: (id: string) => void; onDeleteSession?: (id: string, cwd: string) => Promise<void>; onNavigate?: (label: string) => void }) => <>
  <button onClick={() => onSelect("source")}>打开项目源会话</button>
  <button onClick={() => onSelect("other")}>打开其他会话</button>
  <button onClick={() => onSelect("fork")}>再次打开接续会话</button>
  <button onClick={() => void onDeleteSession?.("source", "/workspace")}>删除项目源会话</button>
  <button onClick={() => onNavigate?.("项目")}>进入项目管理</button>
</> }));
// Real App lifecycle/store/persistence code; child widgets expose their public
// callback. This is a jsdom regression, not a Native or model acceptance.
vi.mock("../ChatView", () => ({ ChatView: (props: ComponentProps<typeof import("../ChatView").ChatView>) => <div>
  <span data-testid="active-title">{props.title}</span>
  <span data-testid="task-refresh">{props.taskRefreshSignal}</span>
  <button onClick={() => void props.onRename?.("手动任务标题")}>重命名任务</button>
  <button onClick={() => void props.onClientSlashCommand?.({ name: "rename", args: "命令任务标题" })}>命令重命名</button>
  <button onClick={() => {const id=useSessionStore.getState().sessionId; if(id) void props.onPrepareRetry?.(id);}}>预检重试</button>
  <button onClick={() => void props.onForked?.("fork", "source", "/workspace")}>接收真实fork结果</button>
  <button onClick={() => void props.onForked?.("fork", "source", "/workspace", { ...fork, status: "completed" })}>接收已有接续摘要</button>
  <button onClick={() => void props.onSend("继续分叉")}>分叉下一轮</button>
  <button onClick={() => {
    const sessionId = useSessionStore.getState().sessionId;
    if (!sessionId) return;
    const recoveryQueueItemId = useMessageQueueStore.getState().enqueue(sessionId, "已保存的编辑稿", ["/workspace/report.md"], undefined, "paused");
    void props.onRetrySend?.({ sessionId, kind: "edit", displayText: "旧显示文本", promptText: "旧提示",
      attachments: [], recoveryQueueItemId, branchCwd: "/workspace" });
  }}>发送接续编辑稿</button>
  <button onClick={() => {
    const sessionId = useSessionStore.getState().sessionId;
    if (!sessionId) return;
    const recoveryQueueItemId = useMessageQueueStore.getState().enqueue(sessionId, "改过的问题",
      ["/workspace/report.md"], undefined, "paused", undefined, historyEditTarget);
    void props.onRetrySend?.({ sessionId, kind: "edit", displayText: "改过的问题", promptText: "改过的问题",
      attachments: ["/workspace/report.md"], recoveryQueueItemId, editTarget: historyEditTarget });
  }}>发送当前对话编辑稿</button>
  <button onClick={() => void props.onClientSlashCommand?.({ name: "flush", args: "" })}>提取任务记忆</button>
  <button onClick={() => void props.onClientSlashCommand?.({ name: "dream", args: "" })}>整理任务记忆</button>
  <button onClick={() => void props.onClientSlashCommand?.({ name: "remember", args: `workspace ${"🧠工作偏好".repeat(25)}` })}>记住长文本</button>
  <button onClick={() => void props.onClientSlashCommand?.({ name: "flush", args: "invalid" })}>错误参数提取</button>
</div> }));
const sessionCatalog = vi.hoisted(() => vi.fn<() => Promise<import("@/lib/types").SessionSummary[]>>());
vi.mock("@/lib/agent-client", async (original) => ({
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
  agentsValidateReferences: vi.fn(async () => {}),
  agentPrepareSend: vi.fn(async () => {}),
  agentRecoverSession: vi.fn(async () => ({ modelId: "model-a" })), agentSend: vi.fn(async () => {}), projectsSave: vi.fn(async () => {}),
  agentRenameSession: vi.fn(async () => {}),
  agentDeleteSession: vi.fn(async () => ({ memorySummariesDeleted: 1, memoryCleanupWarning: null })),
  memoryFlush: vi.fn(async () => true), memoryDream: vi.fn(async () => true),
  memoryRecordSave: vi.fn(async () => ({})),
  internalReload: vi.fn(async () => {}), subscribeAgentEvents: vi.fn(async () => () => {}),
  replayPendingAgentInteractions: vi.fn(async () => {}),
}));

import App from "@/App";
import * as client from "@/lib/agent-client";
import { resetSessionStatusPersistenceForTests } from "@/lib/session-status-persistence";
import { useSessionsStore } from "@/stores/sessions-store";
import { useSessionStore } from "@/stores/session-store";
import { useMessageQueueStore } from "@/stores/message-queue-store";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";

const catalog = [
  { sessionId: "source", cwd: "/workspace", title: "项目源标题", currentModelId: "model-a", permissionMode: "ask" as const },
  { sessionId: "other", cwd: "/workspace", title: "其他标题", currentModelId: "model-a" },
];
const fork = { ...catalog[0], sessionId: "fork" };
const historyEditTarget = { targetPromptIndex: 1, sourcePromptId: "second-prompt" };
const auth = { ready: true, queueAuthority: "auth-v1", runtimeReady: true, synchronized: true, providers: ["model-a"], runtimeModels: ["model-a"], defaultModelId: "model-a" };
const project = (pending: boolean): ProjectMeta => ({
  id: "project", name: "交付项目", cwd: "/project-workspace", instructions: "保留当前项目契约", createdAt: "2026-09-01T00:00:00Z",
  connectors: [], experts: [], skills: [], assets: [], members: [],
  plans: [{ id: "plan", title: "原计划", status: "completed", sessionId: "source" }],
  tasks: [{ id: "task", title: "原任务", scope: "personal", source: "user", status: "completed", sessionId: "source" }],
  conversations: [{ sessionId: "source", title: "项目源标题", createdAt: "2026-09-01T00:00:00Z", modelId: "model-a", pendingProjectContext: pending }],
});
async function start(pending = true) {
  useProjectsStore.setState({ projects: [project(pending)] }); render(<App />);
  await screen.findByText("首页"); await waitFor(() => expect(sessionCatalog).toHaveBeenCalled()); await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "打开项目源会话" })); await screen.findByTestId("active-title");
  await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("source"));
  // A fork copies persisted history. Its next prompt is not its first user turn.
  act(() => useSessionStore.getState().setMessages([{ id: "original-user", role: "user", complete: true, parts: [{ kind: "text", text: "已有历史" }] }]));
}
function completeFork() {
  vi.mocked(sessionCatalog).mockResolvedValue([...catalog, fork]);
  fireEvent.click(screen.getByRole("button", { name: "接收真实fork结果" }));
}
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear();
  useKnowledgeStore.setState({sessionSources:{},sessionOrganizationScopeIds:{}});
  vi.mocked(client.agentDeleteSession).mockResolvedValue({ memorySummariesDeleted: 1, memoryCleanupWarning: null });
  useSessionsStore.setState(useSessionsStore.getInitialState()); useSessionStore.setState(useSessionStore.getInitialState());
  useProjectsStore.setState({ ...useProjectsStore.getInitialState(), projects: [] });
  vi.mocked(client.agentInit).mockResolvedValue({ ok: true, cwd: "/workspace", auth } as never);
  vi.mocked(client.agentAuthStatus).mockResolvedValue(auth);
  vi.mocked(client.providersList).mockResolvedValue({ providers: [], models: [{ modelId: "model-a", name: "模型 A", providerId: "p" }] } as never);
  vi.mocked(sessionCatalog).mockResolvedValue(catalog);
  vi.mocked(client.agentRecoverSession).mockReset().mockResolvedValue({ modelId: "model-a" });
  vi.mocked(client.projectsSave).mockReset().mockResolvedValue(undefined);
  vi.mocked(client.agentSend).mockReset().mockResolvedValue(undefined);
  vi.mocked(client.agentPrepareSend).mockReset().mockResolvedValue(undefined);
  vi.mocked(client.memoryFlush).mockReset().mockResolvedValue(true);
  vi.mocked(client.memoryDream).mockReset().mockResolvedValue(true);
  vi.mocked(invoke).mockImplementation(async (command) => command === "notification_take_pending_opens" ? [] : null);
});

it("无活跃轮次时也会提示会话存储失败", async () => {
  await start(false);
  const handlers = vi.mocked(client.subscribeAgentEvents).mock.lastCall![0];
  act(() => handlers.onStorageWarning?.({ sessionId: "source", reason: "session_state_unsaved" }));
  expect(await screen.findByText(/模型、目标或计划尚未保存/)).toBeVisible();
});

describe("会话标题同步", () => {
  it("首次命名同步顶部、侧栏数据和项目列表，保留最近活动时间", async () => {
    await start(false);
    const timestamp = "2026-11-05T08:00:00Z";
    act(() => useSessionsStore.getState().upsert({ sessionId: "source", updatedAt: timestamp }));
    const subscriptions = vi.mocked(client.subscribeAgentEvents).mock.calls;
    const handlers = subscriptions[subscriptions.length - 1][0];
    act(() => handlers.onSummary?.({ sessionId: "source", title: "首问正式标题" }));
    expect(screen.getByTestId("active-title")).toHaveTextContent("首问正式标题");
    expect(useSessionsStore.getState().independent.find(row => row.sessionId === "source"))
      .toMatchObject({ title: "首问正式标题", updatedAt: timestamp });
    expect(useProjectsStore.getState().projects[0].conversations[0].title).toBe("首问正式标题");

    fireEvent.click(screen.getByRole("button", { name: "重命名任务" }));
    await waitFor(() => expect(client.agentRenameSession).toHaveBeenCalledWith("source", "手动任务标题", "/workspace"));
    await waitFor(() => expect(screen.getByTestId("active-title")).toHaveTextContent("手动任务标题"));
    expect(useProjectsStore.getState().projects[0].conversations[0].title).toBe("手动任务标题");
    expect(useSessionsStore.getState().independent.find(row => row.sessionId === "source")?.updatedAt).toBe(timestamp);

    act(() => handlers.onSummary?.({ sessionId: "source", title: "迟到的自动标题", isManual: false }));
    expect(screen.getByTestId("active-title")).toHaveTextContent("手动任务标题");
    expect(useProjectsStore.getState().projects[0].conversations[0].title).toBe("手动任务标题");
    act(() => handlers.onSummary?.({ sessionId: "source", title: "来自另一个窗口的手动名称", isManual: true }));
    expect(screen.getByTestId("active-title")).toHaveTextContent("来自另一个窗口的手动名称");
    act(() => handlers.onSummary?.({ sessionId: "source", title: "旧的自动通知", isManual: false }));
    expect(screen.getByTestId("active-title")).toHaveTextContent("来自另一个窗口的手动名称");
    fireEvent.click(screen.getByRole("button", { name: "命令重命名" }));
    await waitFor(() => expect(screen.getByTestId("active-title")).toHaveTextContent("命令任务标题"));
    expect(useProjectsStore.getState().projects[0].conversations[0].title).toBe("命令任务标题");
  });
});

describe("manual memory commands", () => {
  it("/remember 使用可随正文编辑的 Unicode 派生标题并保存到当前工作区", async () => {
    await start(false);
    fireEvent.click(screen.getByRole("button", { name: "记住长文本" }));
    const content = "🧠工作偏好".repeat(25);
    await waitFor(() => expect(client.memoryRecordSave).toHaveBeenCalledWith({
      scope: "workspace", kind: "project", key: Array.from(content).slice(0, 60).join(""),
      content, pinned: true, validUntil: null,
    }, "/workspace"));
  });

  it.each([true, false])("flush reports completion=%s without promising new content", async completed => {
    vi.mocked(client.memoryFlush).mockResolvedValueOnce(completed);
    await start(false);
    fireEvent.click(screen.getByRole("button", { name: "提取任务记忆" }));
    await waitFor(() => expect(client.memoryFlush).toHaveBeenCalledWith("source"));
    expect(await screen.findByText(completed
      ? "记忆提取已完成，可在记忆页面查看结果；没有新增内容时不会重复保存"
      : "本次提取未完成，请查看记忆处理状态后重试")).toBeVisible();
    expect(screen.getByRole("button", { name: "查看记忆" })).toBeInTheDocument();
    expect(screen.queryByText("正在提取记忆，完成后会提示结果")).toBeNull();
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it.each([true, false])("dream reports changed=%s without assuming an empty input", async changed => {
    vi.mocked(client.memoryDream).mockResolvedValueOnce(changed);
    await start(false);
    fireEvent.click(screen.getByRole("button", { name: "整理任务记忆" }));
    await waitFor(() => expect(client.memoryDream).toHaveBeenCalledWith("source"));
    expect(await screen.findByText(changed ? "长期记忆已更新" : "本次未更新长期记忆，可在记忆页面查看处理状态")).toBeVisible();
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("reports failures with diagnostics and allows retry", async () => {
    vi.mocked(client.memoryFlush).mockRejectedValueOnce(new Error("TypeError: Failed to fetch"));
    await start(false);
    fireEvent.click(screen.getByRole("button", { name: "提取任务记忆" }));
    expect(await screen.findByText("记忆提取失败：暂时无法连接服务，请检查网络后重试")).toBeVisible();
    expect(screen.getByText("查看详情").closest("details")).toHaveTextContent("Failed to fetch");
    fireEvent.click(screen.getByRole("button", { name: "提取任务记忆" }));
    await waitFor(() => expect(client.memoryFlush).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("记忆提取已完成，可在记忆页面查看结果；没有新增内容时不会重复保存")).toBeVisible();
  });

  it("deduplicates in-flight maintenance and opens results in the originating task only after a click", async () => {
    let finish!: (completed: boolean) => void;
    vi.mocked(client.memoryFlush).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await start(false);
    fireEvent.click(screen.getByRole("button", { name: "提取任务记忆" }));
    fireEvent.click(screen.getByRole("button", { name: "整理任务记忆" }));
    expect(client.memoryFlush).toHaveBeenCalledTimes(1);
    expect(client.memoryDream).not.toHaveBeenCalled();
    expect(screen.getByText("正在提取记忆，完成后会提示结果")).toBeVisible();
    expect(screen.getByText("当前任务正在处理记忆，请稍候")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "打开其他会话" }));
    await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("other"));
    await act(async () => finish(true));
    expect(useSessionsStore.getState().currentSessionId).toBe("other");
    expect(screen.queryByTestId("memory-settings-context")).toBeNull();
    expect(screen.getByText(/任务：项目源标题/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "查看记忆" }));
    expect(await screen.findByTestId("memory-settings-context")).toHaveTextContent("memory:source:/workspace");
  });

  it("background error copy is classified before adding a title containing an HTTP code", async () => {
    let fail!: (error: Error) => void;
    vi.mocked(client.memoryFlush).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    await start(false);
    act(() => useSessionsStore.getState().upsert({ sessionId: "source", title: "HTTP 403 问题排查" }));
    fireEvent.click(screen.getByRole("button", { name: "提取任务记忆" }));
    fireEvent.click(screen.getByRole("button", { name: "打开其他会话" }));
    await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("other"));
    await act(async () => fail(new Error("TypeError: Failed to fetch")));
    expect(screen.getByText("记忆提取失败：暂时无法连接服务，请检查网络后重试（任务：HTTP 403 问题排查）")).toBeVisible();
    expect(screen.queryByText("没有访问权限，请检查授权")).toBeNull();
  });

  it("rejects missing task scope and unsupported arguments before invoking maintenance", async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "无任务提取" }));
    expect(await screen.findByText("/flush 需要先打开任务会话")).toBeInTheDocument();
    expect(client.memoryFlush).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "打开项目源会话" }));
    await screen.findByTestId("active-title");
    fireEvent.click(screen.getByRole("button", { name: "错误参数提取" }));
    expect(screen.getByText("用法：/flush")).toBeInTheDocument();
    expect(client.memoryFlush).not.toHaveBeenCalled();
  });

  it("keeps automatic memory events quiet", async () => {
    await start(false);
    const subscriptions = vi.mocked(client.subscribeAgentEvents).mock.calls;
    const handlers = subscriptions[subscriptions.length - 1][0];
    act(() => {
      handlers.onUpdate?.({ sessionUpdate: "memory_flush_completed", result: "written", __sessionId: "source" } as never);
      handlers.onUpdate?.({ sessionUpdate: "memory_dream_completed", result: "written", __sessionId: "source" } as never);
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("project management cannot run maintenance on a task left in the background", async () => {
    await start(false);
    fireEvent.click(screen.getByRole("button", { name: "进入项目管理" }));
    fireEvent.click(await screen.findByRole("button", { name: "非任务页提取" }));
    expect(screen.getByText("/flush 需要先打开任务会话")).toBeInTheDocument();
    expect(client.memoryFlush).not.toHaveBeenCalled();
  });
});

describe("App deletion feedback", () => {
  it("合并真正失败的状态，删除后只重试仍存在的会话", async () => {
    await start(false);
    const save = vi.fn().mockRejectedValue(new Error("disk busy"));
    const fallback = vi.mocked(invoke).getMockImplementation();
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "agent_set_session_status") return save(args);
      return fallback?.(command, args) ?? null;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.useFakeTimers();
    try {
      await act(async () => {
        const store = useSessionsStore.getState();
        store.upsert({ sessionId: "source", status: "completed" });
        store.upsert({ sessionId: "other", status: "failed" });
        await vi.advanceTimersByTimeAsync(1250);
      });
      expect(save).toHaveBeenCalledTimes(6);
      expect(screen.getByRole("status")).toHaveTextContent("2 个会话的最新状态暂未保存");

      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "删除项目源会话" })); });
      expect(screen.getByRole("status")).toHaveTextContent("1 个会话的最新状态暂未保存");
      save.mockClear().mockResolvedValue(undefined);
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试保存" })); });
      expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "other", status: "failed" }));
      expect(screen.queryByText(/暂未保存/)).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      warn.mockRestore();
      resetSessionStatusPersistenceForTests();
    }
  });

  it.each([false, true])("deletes the task and project references, warning only for incomplete cleanup (%s)", async partial => {
    vi.mocked(client.agentDeleteSession).mockResolvedValue({ memorySummariesDeleted: 1, memoryCleanupWarning: partial ? "database busy" : null });
    await start(false);
    fireEvent.click(screen.getByRole("button", { name: "删除项目源会话" }));
    await waitFor(() => expect(useSessionsStore.getState().independent.some(s => s.sessionId === "source")).toBe(false));
    expect(client.agentDeleteSession).toHaveBeenCalledWith("source", "/workspace");
    expect(useProjectsStore.getState().projects[0].conversations).toHaveLength(0);
    expect(useSessionStore.getState().sessionId).toBeNull();
    expect(screen.queryByText(/对话与自动摘要已删除/)).not.toBeInTheDocument();
    if (partial) {
      expect(screen.getByRole("status")).toHaveTextContent("对话已删除，部分记忆未能清理");
      expect(screen.getByRole("button", { name: "查看记忆" })).toBeInTheDocument();
    } else expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("deletes side chats through their own workspace binding before deleting the main session", async () => {
    await start(false);
    act(() => {
      const store = useSessionsStore.getState();
      store.upsert({ sessionId: "side-a", cwd: "/child-workspace", title: "侧边聊天" });
      store.createSideChatThread("source", { childId: "side-a" });
    });

    fireEvent.click(screen.getByRole("button", { name: "删除项目源会话" }));

    await waitFor(() => expect(useSessionsStore.getState().independent.some(item => item.sessionId === "source")).toBe(false));
    expect(vi.mocked(client.agentDeleteSession).mock.calls).toEqual([["side-a", "/child-workspace"], ["source", "/workspace"]]);
    expect(useSessionsStore.getState().sideChats.source).toBeUndefined();
    expect(useSessionsStore.getState().independent.some(item => item.sessionId === "side-a")).toBe(false);
  });
});

describe("project conversation edits", () => {
  it("保留原历史直到 Runtime 接收编辑稿，然后在当前项目会话替换历史", async () => {
    await start(false);
    const queue = useMessageQueueStore.getState();
    queue.clear("source");
    const history = [
      { id: "first", role: "user" as const, promptId: "first-prompt", promptIndex: 0, complete: true, parts: [] },
      { id: "second", role: "user" as const, promptId: "second-prompt", promptIndex: 1, complete: true, parts: [] },
      { id: "old-answer", role: "assistant" as const, promptId: "second-prompt", promptIndex: 1, complete: true, parts: [] },
      { id: "third", role: "user" as const, promptId: "third-prompt", promptIndex: 2, complete: true, parts: [] },
    ];
    act(() => useSessionStore.getState().setMessages(history));
    fireEvent.click(screen.getByRole("button", { name: "发送当前对话编辑稿" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledExactlyOnceWith("source", "改过的问题",
      ["/workspace/report.md"], "改过的问题", expect.any(String), { editTarget: historyEditTarget }));
    const promptId = vi.mocked(client.agentSend).mock.calls[0][4];
    expect(useSessionStore.getState().messages.slice(0, history.length)).toEqual(history);
    expect(queue.getQueue("source")).toMatchObject([{ status: "sending", promptId }]);

    const subscriptions = vi.mocked(client.subscribeAgentEvents).mock.calls;
    act(() => subscriptions[subscriptions.length - 1]?.[0].onUpdate?.({
      __sessionId: "source",
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "改过的问题" },
      _meta: { promptId, promptIndex: 1, desktopEditedFrom: { sourcePromptIndex: 1, sourcePromptId: "second-prompt" } },
    }));
    expect(useSessionsStore.getState().currentSessionId).toBe("source");
    expect(useProjectsStore.getState().projects[0].conversations.map(row => row.sessionId)).toEqual(["source"]);
    expect(useSessionStore.getState().messages).toEqual([
      history[0],
      expect.objectContaining({ role: "user", promptId, parts: [{ kind: "text", text: "改过的问题" }] }),
      expect.objectContaining({ role: "assistant", promptId, complete: false }),
    ]);
    expect(queue.getQueue("source")).toMatchObject([{ status: "accepted", promptId }]);
    queue.clear("source");
  });
});

describe("project fork continuation", () => {
  it("重试接续返回已有会话时，保留原状态且不重复保存", async () => {
    await start();
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    try {
      fireEvent.click(screen.getByRole("button", { name: "接收已有接续摘要" }));
      await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("fork"));
      expect(useSessionsStore.getState().independent.find(row => row.sessionId === "fork")?.status).toBe("completed");
      expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === "agent_set_session_status")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("发送认领的编辑稿，原对话保留，派发结果未知时暂停新对话的队列", async () => {
    await start();
    completeFork();
    await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("fork"));
    vi.mocked(client.agentSend).mockRejectedValueOnce(new Error("派发结果未知"));
    useMessageQueueStore.getState().clear("fork");
    fireEvent.click(screen.getByRole("button", { name: "发送接续编辑稿" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledWith("fork", "已保存的编辑稿",
      ["/workspace/report.md"], "已保存的编辑稿", expect.any(String)));
    await waitFor(() => expect(useMessageQueueStore.getState().getQueue("fork")).toEqual([
      expect.objectContaining({ status: "paused", recovery: "uncertain", text: "已保存的编辑稿" }),
    ]));
    expect(useSessionStore.getState().transcripts.source?.messages).toEqual([
      expect.objectContaining({ id: "original-user" }),
    ]);
    useMessageQueueStore.getState().clear("fork");
  });
  it("首次回放期间再次打开同一接续会话，保留共同加载成功的历史", async () => {
    await start();
    let finish!: (model: string) => void;
    const replay = new Promise<string>(resolve => { finish = resolve; });
    // The native client coalesces concurrent loads of the same session.
    vi.mocked(client.agentRecoverSession).mockImplementation(async () => ({ modelId: await replay }));
    completeFork();
    await waitFor(() => expect(client.agentRecoverSession).toHaveBeenCalledWith("fork", "/workspace"));
    fireEvent.click(screen.getByRole("button", { name: "再次打开接续会话" }));
    await waitFor(() => expect(vi.mocked(client.agentRecoverSession).mock.calls.filter(([id]) => id === "fork")).toHaveLength(2));
    await act(async () => {
      useSessionStore.getState().setMessages([{ id: "inherited-user", role: "user", complete: true, parts: [{ kind: "text", text: "完整继承历史" }] }]);
      finish("model-a");
    });
    expect(useSessionsStore.getState().currentSessionId).toBe("fork");
    expect(useSessionStore.getState().transcripts.fork?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "inherited-user" }),
    ]));
    expect(useSessionStore.getState().error).toBeFalsy();
    expect(screen.queryByRole("button", { name: "重新打开" })).toBeNull();
  });
  it("继承知识来源和组织范围，后续修改互不影响", async () => {
    await start();
    useKnowledgeStore.getState().setSessionSources("source",["personal","organization"]);
    useKnowledgeStore.getState().setSessionOrganizationScopeIds("source",["project-a"]);
    completeFork();
    await waitFor(()=>expect(useKnowledgeStore.getState().sessionSources.fork).toEqual(["personal","organization"]));
    expect(useKnowledgeStore.getState().sessionOrganizationScopeIds.fork).toEqual(["project-a"]);
    useKnowledgeStore.getState().setSessionOrganizationScopeIds("fork",["project-b"]);
    expect(useKnowledgeStore.getState().sessionOrganizationScopeIds.source).toEqual(["project-a"]);
  });
  it("已创建但首次加载失败时保留会话，清理半截回放后重新打开", async () => {
    await start();
    vi.mocked(client.agentRecoverSession).mockImplementationOnce(async () => {
      useSessionStore.getState().setMessages([{id:"partial",role:"user",complete:true,parts:[{kind:"text",text:"半截回放"}]}]);
      throw new Error("暂时断开");
    });
    completeFork();
    const reopen = await screen.findByRole("button",{name:"重新打开"});
    expect(useSessionsStore.getState().independent.filter(row=>row.sessionId === "fork")).toHaveLength(1);
    expect(useSessionStore.getState().transcripts.fork?.messages ?? []).toHaveLength(0);
    fireEvent.click(reopen);
    await waitFor(()=>expect(vi.mocked(client.agentRecoverSession).mock.calls.filter(([id])=>id === "fork")).toHaveLength(2));
    expect(useSessionStore.getState().transcripts.fork?.suppressReplay).toBe(false);
  });
  it("回复预检失败后刷新目录状态，并保留已有历史", async () => {
    await start();
    await waitFor(() => expect(Number(screen.getByTestId("task-refresh").textContent)).toBeGreaterThan(0));
    const before = Number(screen.getByTestId("task-refresh").textContent);
    const messages = useSessionStore.getState().messages;
    vi.mocked(client.agentPrepareSend).mockRejectedValueOnce(new Error("原目录已丢失"));
    fireEvent.click(screen.getByRole("button",{name:"预检重试"}));
    await waitFor(() => expect(client.agentPrepareSend).toHaveBeenCalledWith("source","/workspace"));
    await waitFor(() => expect(Number(screen.getByTestId("task-refresh").textContent)).toBeGreaterThan(before));
    expect(useSessionStore.getState().messages).toEqual(messages);
    expect(await screen.findByText("暂时无法重试：原目录已丢失")).toBeVisible();
  });
  it.each([true, false])("inherits pending=%s without cloning work items and sends the original text to the host", async (pending) => {
    await start(pending); const before = structuredClone(useProjectsStore.getState().projects[0]); completeFork();
    await waitFor(() => expect(useProjectsStore.getState().projects[0].conversations).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: "fork", title: "项目源标题 · 新方向", modelId: "model-a", pendingProjectContext: pending }),
    ])));
    await waitFor(() => expect(client.projectsSave).toHaveBeenCalled());
    await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("fork"));
    act(() => useSessionStore.getState().setMessages([{ id: "copied-user", role: "user", complete: true, parts: [{ kind: "text", text: "已有历史" }] }]));
    fireEvent.click(screen.getByRole("button", { name: "分叉下一轮" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalled());
    const calls = vi.mocked(client.agentSend).mock.calls;
    const sent = calls[calls.length - 1];
    expect(sent.slice(0, 2)).toEqual(["fork", "继续分叉"]);
    if (pending) expect(client.agentsValidateReferences).toHaveBeenCalledWith("/workspace", []);
    expect(useSessionsStore.getState().independent.find(s => s.sessionId === "fork")?.cwd).toBe("/workspace");
    const saved = useProjectsStore.getState().projects[0];
    expect(saved.plans).toEqual(before.plans); expect(saved.tasks).toMatchObject([...before.tasks, {sessionId:"fork",source:"conversation"}]);
    expect(saved.conversations.find((item) => item.sessionId === "source")).toEqual(before.conversations[0]);
  });

  it("failed association leaves the created fork independent with an actionable retry message", async () => {
    await start(); vi.mocked(client.projectsSave).mockRejectedValueOnce(new Error("disk full")); completeFork();
    await waitFor(() => expect(client.projectsSave).toHaveBeenCalled());
    await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("fork"));
    expect(useSessionsStore.getState().independent.some((item) => item.sessionId === "fork")).toBe(true);
    expect(useProjectsStore.getState().projects[0].conversations.map((item) => item.sessionId)).toEqual(["source"]);
    expect(await screen.findByText(/接续对话已创建.*独立会话.*移入项目/)).toBeInTheDocument();
    expect(client.agentRecoverSession).toHaveBeenCalledWith("fork", "/workspace");
  });

  it("awaits real project-save ACK and a slow association cannot steal another selected session", async () => {
    await start(); let release!: () => void;
    vi.mocked(client.projectsSave).mockImplementationOnce(() => new Promise<void>((accept) => { release = accept; }));
    completeFork(); await waitFor(() => expect(client.projectsSave).toHaveBeenCalled());
    expect(useSessionsStore.getState().currentSessionId).toBe("source");
    fireEvent.click(screen.getByRole("button", { name: "打开其他会话" }));
    await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("other"));
    await act(async () => { release(); });
    expect(useSessionsStore.getState().currentSessionId).toBe("other");
    expect(vi.mocked(client.agentRecoverSession).mock.calls.some(([id]) => id === "fork")).toBe(false);
    expect(useProjectsStore.getState().projects[0].conversations.some((item) => item.sessionId === "fork")).toBe(true);
  });
});
