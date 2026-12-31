import { QueuePanel } from "../QueuePanel";
import { useAutomationEditorStore } from "@/stores/automation-editor-store";
import { buildDraft } from "../automation/schedule-utils";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps, ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
const recorder = vi.hoisted(() => ({
  current: vi.fn(), stop: vi.fn(), subscribe: vi.fn(() => () => {}),
  syncNative: vi.fn(async () => {}), setPaused: vi.fn(async () => {}),
  prepareForExit: vi.fn(async () => {}), resumeAfterExitFailure: vi.fn(),
}));
vi.mock("@/lib/meeting-minutes", async (original) => ({
  ...await original<object>(), meetingRecorder: recorder,
}));
vi.mock("@/lib/kb-source-storage", () => ({ hydrateKnowledgeSources: vi.fn(async () => {}) }));
vi.mock("@/lib/artifact-catalog", async original => ({ ...await original<object>(), indexTaskArtifacts: vi.fn() }));
vi.mock("@/stores/projects-store", async (original) => ({
  ...await original<object>(), hydrateProjectsFromBackend: vi.fn(async () => {}),
}));
vi.mock("../ThemeProvider", () => ({ ThemeProvider: ({ children }: { children: ReactNode }) => children, useTheme: () => ({ theme: "light" }) }));
vi.mock("../TitleBar", () => ({ TitleBar: () => null }));
vi.mock("../HomePage", () => ({ HomePage: () => <div>首页</div> }));
vi.mock("../PlaceholderPage", () => ({ PlaceholderPage: ({
  label,
  onStartProjectConversation,
  automationNavigation,
}: {
  label: string;
  onStartProjectConversation?: import("@/lib/project-context").StartProjectConversation;
  automationNavigation?: import("@/lib/automation-notifications").AutomationNavigation;
}) => label === "项目" ? (
  <button onClick={() => void onStartProjectConversation?.("project-1", "执行项目任务", "model-a", { cwd: "/workspace", expectedPermissionMode: "ask" })}>
    执行项目任务
  </button>
) : label === "自动化" ? <div data-testid="automation-navigation">{JSON.stringify(automationNavigation)}</div> : null }));
vi.mock("../TasksPanel", () => ({ TasksPanel: () => null }));
vi.mock("../TopbarActions", () => ({ TopbarActions: () => null }));
vi.mock("../FolderTrustDialog", () => ({ FolderTrustDialog: () => null }));
vi.mock("../Sidebar", () => ({ Sidebar: ({
  onSelect,
  onNavigate,
  onOpenSearch,
  onArchiveSession,
  sessionHistory,
}: {
  onSelect: (id: string) => void;
  onNavigate: (label: string) => void;
  onOpenSearch: () => void;
  onArchiveSession: (sessionId: string, archived: boolean) => Promise<void>;
  sessionHistory: import("@/lib/types").SessionHistoryControls;
}) => (
  <>
    <button onClick={() => onSelect("auto-1")}>打开自动化</button>
    <button onClick={() => onSelect("other")}>打开其他任务</button>
    <button onClick={() => onNavigate("项目")}>打开项目页</button>
    <button onClick={onOpenSearch}>搜索任务</button>
    <button onClick={() => void onArchiveSession("unpaged", true)}>归档未加载任务</button>
    {sessionHistory.hasMore && <button disabled={sessionHistory.loading} onClick={sessionHistory.loadMore}>加载更多历史</button>}
  </>
) }));
// Keep the real shell, event handlers and stores; expose its composer contract.
const chatViewHarness = vi.hoisted(() => ({ actual: undefined as typeof import("../ChatView").ChatView | undefined }));
vi.mock("../ChatView", () => ({ ChatView: (props: ComponentProps<typeof import("../ChatView").ChatView>) => (
  chatViewHarness.actual ? <chatViewHarness.actual {...props} /> : (
  <div>
    {useSessionStore.getState().sessionId && <QueuePanel sessionId={useSessionStore.getState().sessionId!}
      streaming={useSessionStore.getState().streaming} sendNowPending={useSessionStore.getState().sendNowPending}
      onSendNow={useSessionStore.getState().streaming ? props.onSendNow : props.onSend} />}
    <span data-testid="model">{props.modelId ?? "unknown"}</span>
    {!props.apiReady && <div role="status">{props.setupHint}</div>}
    <button disabled={!props.apiReady} onClick={() => props.onSend("继续解释")}>追问</button>
    <button onClick={() => props.onModelChange?.("model-b")}>切换模型</button>
    <button onClick={() => void props.onCancel("stop")}>停止执行</button>
  </div>
)) }));
const sessionCatalog = vi.hoisted(() => vi.fn<() => Promise<import("@/lib/types").SessionSummary[]>>(async () => []));
vi.mock("@/lib/agent-client", async (original) => ({
  ...await original<object>(),
  agentInit: vi.fn(), agentAuthStatus: vi.fn(), providersList: vi.fn(),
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
  agentPrepareTaskWorkspace: vi.fn(async () => "/workspace/Tasks/project-task"),
  agentLoadSession: vi.fn(), agentRecoverSession: vi.fn(), agentNewSession: vi.fn(async () => "project-session"),
  agentSendNow: vi.fn(() => new Promise<void>(() => {})), agentSend: vi.fn(async () => {}), agentSetModel: vi.fn(async () => {}),
  projectsSave: vi.fn(async () => {}),
  internalReload: vi.fn(async () => {}), subscribeAgentEvents: vi.fn(),
  replayPendingAgentInteractions: vi.fn(),
}));

import App from "@/App";
import { saveRecoverySessionId, readRecoverySessionId } from "@/lib/recovery-context";
import * as client from "@/lib/agent-client";
import { useSessionsStore } from "@/stores/sessions-store";
import { useSessionStore } from "@/stores/session-store";
import { useProjectsStore } from "@/stores/projects-store";
import { usePermissionStore } from "@/stores/permission-store";
import { useQuestionStore, type QuestionRequest } from "@/stores/question-store";
import { useMessageQueueStore } from "@/stores/message-queue-store";
import { useSubagentStore } from "@/stores/subagent-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { usePermissionModeStore } from "@/stores/permission-mode-store";
import { resetOrgSessionMirror } from "@/stores/org-session-store";

let handlers: Parameters<typeof client.subscribeAgentEvents>[0];
const auth = { ready: true, queueAuthority: "auth-v1", runtimeReady: true, synchronized: true, providers: ["model-a", "model-b"], runtimeModels: ["model-a", "model-b"], defaultModelId: "model-b" };
const emptyAuth = { ready: false, runtimeReady: false, synchronized: true, providers: [], runtimeModels: [] };
const missingAuth = 'load_session: Error { code: -32000: Authentication required, data: Some(String("no auth method id provided")) }';
function mockNoModelOnFirstLoad() {
  vi.mocked(client.agentInit).mockResolvedValueOnce({ ok: true, cwd: "/workspace", auth: emptyAuth } as never);
  vi.mocked(client.agentAuthStatus).mockResolvedValueOnce(emptyAuth);
  vi.mocked(client.providersList).mockResolvedValueOnce({ providers: [], models: [] } as never);
  vi.mocked(client.agentLoadSession).mockRejectedValueOnce(missingAuth);
}
async function openImportedTaskWithoutModels() {
  mockNoModelOnFirstLoad();
  await start();
  act(() => useSessionsStore.getState().upsert({ sessionId: "other", cwd: "/workspace/Tasks/other", currentModelId: "" }));
  fireEvent.click(screen.getByText("打开其他任务"));
  expect(await screen.findByText(/历史记录可查看，配置模型后即可继续对话/)).toBeVisible();
}
function created(currentModelId?: string) {
  act(() => handlers.onAutomationUpdate?.({ phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "r", status: "running", sessionId: "auto-1", cwd: "/workspace", currentModelId }));
}
async function start() {
  render(<App />);
  await screen.findByText("首页");
  await waitFor(() => expect(client.providersList).toHaveBeenCalled());
  // Flush both catalog promises before selecting a task.
  await act(async () => {});
}

const stopPermission = {
  sessionId: "auto-1", requestId: "stop-permission", toolCallId: "write-tool",
  title: "修改文件需要授权", toolKind: "edit", options: [],
};
const stopQuestion: QuestionRequest = {
  sessionId: "auto-1", requestId: "stop-question", toolCallId: "ask-tool",
  title: "请确认输出目录", mode: "default", questions: [],
};
const stopPlan = {
  sessionId: "auto-1", requestId: "stop-plan", toolCallId: "plan-tool", planContent: "执行计划",
};
const emptyInteractions: client.PendingInteractions = {
  permissions: [], questions: [], planApprovals: [], folderTrustRequests: [],
};

async function startStoppingTurn(
  readPending: () => client.PendingInteractions | Promise<client.PendingInteractions>,
  sendNowPromptId?: string,
  goalActive = false,
) {
  const listeners = new Map<string, (payload: unknown) => void>();
  vi.mocked(listen).mockImplementation(async (event, callback) => {
    listeners.set(event, (payload) => callback({ event, id: 1, payload }));
    return () => { listeners.delete(event); };
  });
  const realClient = await vi.importActual<typeof client>("@/lib/agent-client");
  vi.mocked(client.subscribeAgentEvents).mockImplementation(realClient.subscribeAgentEvents);
  vi.mocked(client.replayPendingAgentInteractions).mockImplementation(realClient.replayPendingAgentInteractions);
  const emit = (event: string, payload: unknown) => {
    const listener = listeners.get(event);
    expect(listener, event).toBeDefined();
    listener!(payload);
  };
  const native = vi.mocked(invoke).getMockImplementation()!;
  let confirmStop!: () => void;
  let rejectStop!: (error: Error) => void;
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "agent_cancel") return new Promise<void>((resolve, reject) => {
      confirmStop = resolve;
      rejectStop = reject;
    });
    if (command === "agent_list_pending_interactions") {
      return (args as { sessionId: string | null }).sessionId ? readPending() : emptyInteractions;
    }
    return native(command, args);
  });
  await start();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_list_pending_interactions", { sessionId: null }));
  act(() => emit("agent://automation-update", {
    phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "r",
    status: "running", sessionId: "auto-1", cwd: "/workspace", currentModelId: "model-a", promptId: "current-prompt",
  }));
  fireEvent.click(screen.getByRole("button", { name: "打开自动化" }));
  const stop = chatViewHarness.actual ? "停止任务" : "停止执行";
  const ready = chatViewHarness.actual ? stop : "追问";
  await waitFor(() => expect(screen.getByRole("button", { name: ready })).toBeEnabled());
  if (goalActive) act(() => emit("agent://update", {
    sessionId: "auto-1", sessionUpdate: "goal_updated", goal_id: "g", status: "active", objective: "整理资料",
  }));
  if (sendNowPromptId) act(() => useSessionStore.getState().requestSendNow(sendNowPromptId, "auto-1"));
  fireEvent.click(screen.getByRole("button", { name: stop }));
  expect(invoke).toHaveBeenCalledWith("agent_cancel", {
    sessionId: "auto-1", cancelAction: "stop", promptId: sendNowPromptId ?? "current-prompt",
    ...(sendNowPromptId ? { previousPromptId: "current-prompt" } : {}),
  });
  expect(useSessionStore.getState().transcripts["auto-1"].control?.phase).toBe("stopping");
  return { emit, confirmStop: () => confirmStop(), rejectStop: (error: Error) => rejectStop(error) };
}
beforeEach(() => {
  resetOrgSessionMirror();
  useAutomationEditorStore.getState().close();
  vi.clearAllMocks();
  localStorage.clear();
  useSessionsStore.setState(useSessionsStore.getInitialState());
  useSessionStore.setState(useSessionStore.getInitialState());
  usePermissionStore.getState().clearAll();
  useQuestionStore.getState().clearAll();
  useMessageQueueStore.setState({ queues: {} });
  useSubagentStore.setState({ bySession: {} });
  recorder.current.mockReturnValue({ meeting: null, active: false, pendingSave: false });
  useProjectsStore.setState({
    ...useProjectsStore.getInitialState(),
    projects: [],
  });
  vi.mocked(client.agentInit).mockResolvedValue({ ok: true, cwd: "/workspace", auth } as never);
  vi.mocked(client.agentAuthStatus).mockResolvedValue(auth);
  vi.mocked(client.providersList).mockResolvedValue({ providers: [], models: [{ modelId: "model-a", name: "模型 A", providerId: "p" }, { modelId: "model-b", name: "模型 B", providerId: "p" }] } as never);
  vi.mocked(client.agentSend).mockReset().mockResolvedValue(undefined);
  vi.mocked(client.agentSendNow).mockImplementation(() => new Promise<void>(() => {}));
  vi.mocked(client.agentLoadSession).mockReset().mockResolvedValue("model-a");
  vi.mocked(client.agentRecoverSession).mockReset().mockImplementation(async (id, cwd) => ({ modelId: await client.agentLoadSession(id, cwd) }));
  vi.mocked(sessionCatalog).mockResolvedValue([]);
  vi.mocked(client.subscribeAgentEvents).mockImplementation(async (value) => { handlers = value; return () => {}; });
  vi.mocked(client.replayPendingAgentInteractions).mockResolvedValue(undefined);
  vi.mocked(listen).mockImplementation(async () => () => {});
  vi.mocked(invoke).mockImplementation(async command => command === "agent_list_pending_interactions"
    ? emptyInteractions : command === "notification_take_pending_opens" ? [] : null);
});
afterEach(() => {
  chatViewHarness.actual = undefined;
  vi.unstubAllGlobals();
});

describe("自动化会话模型同步", () => {
  let actualChatView: typeof import("../ChatView")["ChatView"];
  beforeAll(async () => {
    // Load production components before measuring UI updates in the tests.
    const [chatView] = await Promise.all([
      vi.importActual<typeof import("../ChatView")>("../ChatView"),
      import("../SettingsPanel"),
    ]);
    actualChatView = chatView.ChatView;
  }, 60_000);

  it("事件监听就绪后才启动可派发后台任务的 Runtime", async () => {
    const actual = await vi.importActual<typeof client>("@/lib/agent-client");
    vi.mocked(client.subscribeAgentEvents).mockImplementation(actual.subscribeAgentEvents);
    vi.mocked(client.replayPendingAgentInteractions).mockImplementation(actual.replayPendingAgentInteractions);
    const listeners = new Map<string, (payload: unknown) => void>();
    let finishRegistration!: () => void;
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === "agent://complete") await new Promise<void>(resolve => { finishRegistration = resolve; });
      listeners.set(event, payload => handler({ event, id: 1, payload } as never));
      return () => { listeners.delete(event); };
    });
    vi.mocked(invoke).mockImplementation(async command => command === "agent_list_pending_interactions"
      ? emptyInteractions : command === "notification_take_pending_opens" ? [] : null);
    vi.mocked(client.agentInit).mockImplementationOnce(async () => {
      listeners.get("agent://automation-update")?.({
        phase: "sessionCreated", automationId: "a", automationName: "启动恢复任务", recordId: "r",
        status: "running", sessionId: "auto-1", cwd: "/workspace", promptId: "boot-prompt",
      });
      return { ok: true, cwd: "/workspace", auth, buildCommit: "test", buildTime: "", buildCommitTime: "", logDir: "/logs" };
    });
    render(<App />);
    await waitFor(() => expect(finishRegistration).toBeTypeOf("function"));
    const alreadyStarted = vi.mocked(client.agentInit).mock.calls.length;
    await act(async () => finishRegistration());
    await screen.findByText("首页");
    expect(alreadyStarted).toBe(0);
    const snapshotCall = vi.mocked(invoke).mock.calls.findIndex(([command]) => command === "agent_list_pending_interactions");
    expect(snapshotCall).toBeGreaterThanOrEqual(0);
    expect(vi.mocked(invoke).mock.invocationCallOrder[snapshotCall]).toBeGreaterThan(vi.mocked(client.agentInit).mock.invocationCallOrder[0]);
    const transcript = useSessionStore.getState().transcripts["auto-1"];
    expect(transcript?.messages.find(message => message.id === transcript.streamingMessageId))
      .toMatchObject({ role: "assistant", promptId: "boot-prompt" });
  });

  it.each(["首页", "原任务", "项目页"] as const)("启动期间引擎退出后忽略迟到的成功回执，重试后打开%s", async view => {
    if (view !== "首页") {
      saveRecoverySessionId("auto-1");
      vi.mocked(sessionCatalog).mockResolvedValue([
        { sessionId: "auto-1", cwd: "/workspace", title: "原任务", currentModelId: "model-a" },
      ]);
      vi.mocked(invoke).mockImplementation(async command => command === "desktop_recovery_status"
        ? { phase: "restored" } : command === "notification_take_pending_opens" ? [] : null);
    }
    let finishInit!: () => void;
    vi.mocked(client.agentInit).mockImplementationOnce(() => new Promise(resolve => {
      finishInit = () => resolve({ ok: true, cwd: "/workspace", auth } as never);
    }));
    render(<App />);
    await waitFor(() => expect(finishInit).toBeTypeOf("function"));
    await act(async () => {
      handlers.onAgentDied?.({ reason: "启动期间退出" });
      finishInit();
    });
    expect(screen.getByRole("button", { name: "停止自动恢复" })).toBeVisible();
    expect(client.replayPendingAgentInteractions).not.toHaveBeenCalled();
    expect(client.agentListSessionHistory).not.toHaveBeenCalled();
    if (view === "项目页") fireEvent.click(screen.getByRole("button", { name: "打开项目页" }));
    fireEvent.click(screen.getByRole("button", { name: "重试初始化" }));
    expect(await screen.findByText({ 首页: "首页", 原任务: "追问", 项目页: "执行项目任务" }[view])).toBeVisible();
    expect(client.agentInit).toHaveBeenCalledTimes(2);
    expect(useSessionsStore.getState().currentSessionId).toBe(view === "原任务" ? "auto-1" : null);
  });

  it("初始化拒绝后释放预注册监听，旧事件不能写入后续尝试", async () => {
    const actual = await vi.importActual<typeof client>("@/lib/agent-client");
    vi.mocked(client.subscribeAgentEvents).mockImplementation(actual.subscribeAgentEvents);
    const stops = new Map<string, ReturnType<typeof vi.fn>>();
    let emitStaleUpdate!: () => void;
    vi.mocked(listen).mockImplementation(async (event, callback) => {
      const stop = vi.fn();
      if (event.startsWith("agent://")) stops.set(event, stop);
      if (event === "agent://automation-update") {
        emitStaleUpdate = () => callback({ event, id: 1, payload: {
          phase: "sessionCreated", automationId: "a", recordId: "r", automationName: "旧事件",
          status: "running", sessionId: "obsolete", cwd: "/workspace", promptId: "old-prompt",
        } } as never);
      }
      return stop;
    });
    vi.mocked(client.agentInit).mockRejectedValueOnce(new Error("宿主初始化失败"));
    render(<App />);
    const retry = await screen.findByRole("button", { name: "重试初始化" });
    expect(client.replayPendingAgentInteractions).not.toHaveBeenCalled();
    expect(stops.get("agent://complete")).toHaveBeenCalledTimes(1);
    expect(stops.get("agent://automation-update")).toHaveBeenCalledTimes(1);
    const staleUpdate = emitStaleUpdate;
    fireEvent.click(retry);
    await screen.findByText("首页");
    act(() => staleUpdate());
    expect(useSessionStore.getState().transcripts["obsolete"]).toBeUndefined();
    expect(stops.get("agent://automation-update")).not.toHaveBeenCalled();
  });

  it("未登录组织时启动不额外重载个人模型和技能", async () => {
    await start();
    expect(client.internalReload).not.toHaveBeenCalled();
    created("model-a");
    fireEvent.click(screen.getByRole("button", { name: "打开自动化" }));
    expect(await screen.findByRole("button", { name: "追问" })).toBeEnabled();
  });

  it("组织恢复失败不影响个人模型会话，也不额外重载 Runtime", async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "org_session") throw new Error("organization offline");
      return command === "notification_take_pending_opens" ? [] : null;
    });
    await start();
    created("model-a");
    fireEvent.click(screen.getByRole("button", { name: "打开自动化" }));
    expect(await screen.findByRole("button", { name: "追问" })).toBeEnabled();
    expect(client.internalReload).not.toHaveBeenCalled();
  });

  it("迟到的清理进度不会结束后续会话或覆盖模型", async () => {
    await start(); created("model-a");
    act(() => {
      useSessionStore.getState().startStreaming("auto-1", "manual-followup");
      handlers.onAutomationUpdate?.({ phase: "cleanup", automationId: "a", automationName: "每日任务",
        recordId: "old-run", status: "failed", sessionId: "auto-1", cwd: "/workspace", currentModelId: "model-b" });
    });
    expect(useSessionsStore.getState().independent[0].status).toBe("working");
    expect(useSessionsStore.getState().independent[0].currentModelId).toBe("model-a");
  });
  it("沿用专属会话的新轮次同步实际模型，旧停止事件不能覆盖新轮次", async () => {
    await start(); created("model-a");
    act(() => handlers.onAutomationUpdate?.({ phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "r-next", status: "running", sessionId: "auto-1", cwd: "/workspace", currentModelId: "model-b" }));
    expect(useSessionsStore.getState().independent[0].currentModelId).toBe("model-b");
    act(() => handlers.onAutomationUpdate?.({ phase: "finished", automationId: "a", automationName: "每日任务", recordId: "r", status: "stopped", sessionId: "auto-1", cwd: "/workspace" }));
    expect(useSessionsStore.getState().independent[0].status).toBe("working");
    act(() => handlers.onAutomationUpdate?.({ phase: "finished", automationId: "a", automationName: "每日任务", recordId: "r-next", status: "stopped", sessionId: "auto-1", cwd: "/workspace" }));
    expect(useSessionsStore.getState().independent[0].status).toBe("stopped");
  });

  it("同一运行可启动恢复汇总，汇总结束后保留原任务的中断状态", async () => {
    await start();
    const run = { automationId: "a", automationName: "每日任务", recordId: "same-run", sessionId: "auto-1", cwd: "/workspace" };
    const original = "original-prompt";
    const recovery = "automation-recovery-prompt";
    act(() => {
      handlers.onAutomationUpdate?.({ ...run, phase: "sessionCreated", promptId: original, status: "running" });
      handlers.onAutomationUpdate?.({ ...run, phase: "finished", promptId: original, status: "interrupted", runtimeInterrupted: true });
    });
    expect(useSessionsStore.getState().independent[0].status).toBe("stopped");
    act(() => {
      handlers.onAutomationUpdate?.({ ...run, phase: "sessionCreated", promptId: recovery, status: "running" });
      handlers.onAutomationUpdate?.({ ...run, phase: "finished", promptId: original, status: "interrupted", runtimeInterrupted: true });
    });
    expect(useSessionsStore.getState().independent[0].status).toBe("working");
    act(() => {
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "agent_message_chunk", content: { type: "text", text: "报表已生成，待提交" }, _meta: { promptId: recovery } });
      handlers.onComplete?.({ sessionId: "auto-1", promptId: recovery, stopReason: "end_turn", recoverySummary: true });
    });
    const transcript = useSessionStore.getState().transcripts["auto-1"];
    expect(transcript.streamingMessageId).toBeNull();
    expect(transcript.messages.find(message => message.promptId === recovery)?.parts).toContainEqual({ kind: "text", text: "报表已生成，待提交" });
    expect(useSessionsStore.getState().independent[0].status).toBe("stopped");
  });

  it("上一轮停止后新计划轮次仍接收消息、授权和问题，重复入场不解除本轮停止", async () => {
    await start(); created("model-a");
    act(() => {
      useSessionStore.getState().startStreaming("auto-1", "p-first");
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "p-first", stopReason: "cancelled", cancelTrigger: "stop" });
      handlers.onAutomationUpdate?.({ phase: "finished", automationId: "a", automationName: "每日任务", recordId: "r", promptId: "p-first", status: "stopped", sessionId: "auto-1", cwd: "/workspace" });
    });
    expect(useSessionStore.getState().transcripts["auto-1"].control?.phase).toBe("stopped");
    const admission = { phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "r-next", promptId: "p-next", status: "running", sessionId: "auto-1", cwd: "/workspace", currentModelId: "model-b" };
    act(() => handlers.onAutomationUpdate?.(admission));
    expect(useSessionStore.getState().transcripts["auto-1"].pendingSendNowPromptId).toBeNull();
    expect(useSessionStore.getState().transcripts["auto-1"].streamingMessageId).not.toBeNull();
    act(() => {
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "user_message_chunk", content: { type: "text", text: "第二轮要求" }, _meta: { promptId: "p-next" } });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第二轮结果" }, _meta: { promptId: "p-next" } });
      handlers.onPermission?.({ sessionId: "auto-1", requestId: "permission-next", toolCallId: "tool", title: "第二轮授权", toolKind: "execute", options: [] });
      handlers.onQuestion?.({ sessionId: "auto-1", requestId: "question-next", toolCallId: "question", title: "第二轮问题", mode: "default", questions: [] });
    });
    const transcript = useSessionStore.getState().transcripts["auto-1"];
    expect(transcript.control).toBeUndefined();
    expect(transcript.messages.find(message => message.role === "assistant" && message.promptId === "p-next")?.parts).toContainEqual({ kind: "text", text: "第二轮结果" });
    expect(usePermissionStore.getState().queues["auto-1"]).toHaveLength(1);
    expect(useQuestionStore.getState().queues["auto-1"]).toHaveLength(1);
    act(() => {
      useSessionStore.getState().requestControl("auto-1", "stop", "p-next");
      handlers.onAutomationUpdate?.(admission);
    });
    expect(useSessionStore.getState().transcripts["auto-1"].control?.promptId).toBe("p-next");
  });

  it("常驻后台工作不覆盖本轮终态，自动接续的实际进展重新标记处理中", async () => {
    await start(); created("model-a");
    act(() => {
      useSessionStore.getState().startStreaming("auto-1", "main");
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "user_message_chunk", content: { type: "text", text: "排查字体" }, _meta: { promptId: "main", promptIndex: 0 } });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "tool_call", toolCallId: "lookup", title: "检查目录", status: "completed", _meta: { promptId: "main" } });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "task_backgrounded", task_id: "directory", tool_call_id: "lookup", description: "检查微信目录" });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已有结论" }, _meta: { promptId: "main" } });
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "main", stopReason: "end_turn" });
    });
    expect(useSessionsStore.getState().independent.find(row => row.sessionId === "auto-1")?.status).toBe("completed");
    act(() => {
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "user_message_chunk", content: { type: "text", text: "internal result" }, _meta: { promptId: "task-completed-directory", promptIndex: 1, hideFromScrollback: true } });
    });
    // Native admission starts work even while waiting for the first model token.
    expect(useSessionsStore.getState().independent.find(row => row.sessionId === "auto-1")?.status).toBe("working");
    act(() => {
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "agent_message_chunk", content: { type: "text", text: "补充结论" }, _meta: { promptId: "task-completed-directory" } });
    });
    expect(useSessionsStore.getState().independent.find(row => row.sessionId === "auto-1")?.status).toBe("working");
    act(() => handlers.onComplete?.({ sessionId: "auto-1", promptId: "task-completed-directory", stopReason: "end_turn" }));
    expect(useSessionsStore.getState().independent.find(row => row.sessionId === "auto-1")?.status).toBe("completed");
    act(() => handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "task_backgrounded", task_id: "directory", tool_call_id: "lookup" }));
    expect(useSessionsStore.getState().independent.find(row => row.sessionId === "auto-1")?.status).toBe("completed");
  });

  it("已结束会话的历史回放及迟到工具回执不会重新标记为执行中", async () => {
    await start(); created("model-a");
    useSessionsStore.getState().upsert({ sessionId: "auto-1", status: "completed" });
    act(() => {
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "user_message_chunk", content: { type: "text", text: "历史请求" }, _meta: { promptId: "historical", promptIndex: 0, isReplay: true } });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "tool_call", toolCallId: "history-tool", title: "检查目录", status: "in_progress", _meta: { promptId: "historical", isReplay: true } });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "agent_message_chunk", content: { type: "text", text: "历史回复" }, _meta: { promptId: "historical", isReplay: true } });
    });
    expect(useSessionsStore.getState().independent.find(row => row.sessionId === "auto-1")?.status).toBe("completed");
    act(() => {
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "turn_completed", prompt_id: "historical", stop_reason: "end_turn", _meta: { isReplay: true } });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "tool_call_update", toolCallId: "history-tool", status: "completed" });
    });
    expect(useSessionsStore.getState().independent.find(row => row.sessionId === "auto-1")?.status).toBe("completed");
  });

  it("旁路会话的后台事件不创建无来源的侧栏任务", async () => {
    await start();
    act(() => handlers.onUpdate?.({ __sessionId: "side-channel", sessionUpdate: "task_backgrounded", task_id: "side-task" }));
    expect(useSessionsStore.getState().independent.some(row => row.sessionId === "side-channel")).toBe(false);
  });

  it("旧 Runtime 无轮次身份的用户回显保留后台任务的过程和结果", async () => {
    await start();
    act(() => {
      handlers.onAutomationUpdate?.({ phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "legacy-run", promptId: "legacy-prompt", status: "running", sessionId: "auto-1", cwd: "/workspace" });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "user_message_chunk", content: { type: "text", text: "执行定时任务", _meta: { promptIndex: 0 } }, _meta: { eventId: "auto-1-1" } });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "agent_message_chunk", content: { type: "text", text: "唯一任务结论" }, _meta: { promptId: "legacy-prompt", eventId: "auto-1-2" } });
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "legacy-prompt", stopReason: "end_turn" });
    });
    const messages = useSessionStore.getState().transcripts["auto-1"].messages;
    expect(messages.map(message => message.role)).toEqual(["user", "assistant"]);
    expect(messages[1]).toMatchObject({ complete: true, parts: [{ kind: "text", text: "唯一任务结论" }] });
    expect(useSessionsStore.getState().independent[0].status).toBe("completed");
  });

  it("启动或传输失败没有公开完成事件时结束占位并展示错误", async () => {
    await start();
    act(() => {
      handlers.onAutomationUpdate?.({ phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "failed-run", promptId: "failed-prompt", status: "running", sessionId: "auto-1", cwd: "/workspace" });
      useSessionStore.getState().setSession("auto-1");
      handlers.onAutomationUpdate?.({ phase: "finished", automationId: "a", automationName: "每日任务", recordId: "failed-run", status: "failed", sessionId: "auto-1", cwd: "/workspace", error: "模型连接已中断" });
    });
    expect(useSessionStore.getState().streaming).toBe(false);
    expect(useSessionStore.getState().messages[0]).toMatchObject({ promptId: "failed-prompt", stopReason: "error", complete: true });
    expect(useSessionStore.getState().error).toBe("模型连接已中断");
    expect(useSessionsStore.getState().independent[0].status).toBe("failed");
  });

  it.each(["failed", "stopped"] as const)("%s 兜底立即暂停队列，没有公开完成事件也保留后台错误", async status => {
    await start();
    act(() => {
      handlers.onAutomationUpdate?.({ phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "fallback-run", promptId: "fallback-prompt", status: "running", sessionId: "auto-1", cwd: "/workspace" });
      useMessageQueueStore.getState().enqueue("auto-1", "保留等待确认", ["/tmp/任务资料.docx"]);
      handlers.onAutomationUpdate?.({ phase: "finished", automationId: "a", automationName: "每日任务", recordId: "fallback-run", promptId: "fallback-prompt", status, sessionId: "auto-1", cwd: "/workspace", error: "连接中断的具体原因" });
    });
    expect(useSessionStore.getState().sessionId).not.toBe("auto-1");
    expect(useSessionStore.getState().transcripts["auto-1"].messages[0]).toMatchObject({
      complete: true, agentResult: "连接中断的具体原因",
    });
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([
      { text: "保留等待确认", status: "paused", attachments: ["/tmp/任务资料.docx"] },
    ]);
    act(() => {
      useSessionStore.getState().startStreaming("auto-1", "later-prompt");
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "later-prompt", stopReason: "end_turn" });
    });
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it.each([
    ["failed", "automation-first"], ["failed", "public-first"],
    ["stopped", "automation-first"], ["stopped", "public-first"],
  ] as const)("%s 的 %s 顺序保留正式终态、用量和队列暂停", async (status, order) => {
    await start();
    act(() => {
      handlers.onAutomationUpdate?.({ phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "ordered-run", promptId: "ordered-prompt", status: "running", sessionId: "auto-1", cwd: "/workspace" });
      const queue = useMessageQueueStore.getState();
      queue.enqueue("auto-1", "本轮已发送");
      queue.claimNext("auto-1", "ordered-prompt");
      queue.enqueue("auto-1", "暂不自动发送");
      const fallback = () => handlers.onAutomationUpdate?.({ phase: "finished", automationId: "a", automationName: "每日任务", recordId: "ordered-run", promptId: "ordered-prompt", status, sessionId: "auto-1", cwd: "/workspace", error: "调度器简要原因" });
      const complete = () => handlers.onComplete?.({
        sessionId: "auto-1", promptId: "ordered-prompt",
        stopReason: status === "failed" ? "rate_limit" : "cancelled",
        ...(status === "stopped" ? { cancelTrigger: "stop" } : {}),
        agentResult: "Runtime 的准确结束原因", usage: { promptTokens: 123, completionTokens: 45 },
      });
      if (order === "automation-first") {
        fallback();
        expect(useSessionStore.getState().transcripts["auto-1"].handledPromptCompletionIds ?? []).not.toContain("ordered-prompt");
        expect(queue.getQueue("auto-1").every(item => item.status === "paused")).toBe(true);
        complete();
      } else {
        complete(); fallback();
        expect(useSessionStore.getState().transcripts["auto-1"].messages[0]).toMatchObject({
          stopReason: status === "failed" ? "rate_limit" : "cancelled", agentResult: "Runtime 的准确结束原因",
        });
      }
      fallback(); complete();
    });
    const transcript = useSessionStore.getState().transcripts["auto-1"];
    expect(transcript.usage).toMatchObject({ promptTokens: 123, completionTokens: 45 });
    expect(transcript.messages[0]).toMatchObject({
      stopReason: status === "failed" ? "rate_limit" : "cancelled", agentResult: "Runtime 的准确结束原因",
    });
    expect(useMessageQueueStore.getState().getQueue("auto-1").every(item => item.status === "paused")).toBe(true);
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it.each([false, true])("历史加载期间再次打开会话保留完整消息和子任务，切换其他会话=%s", async switchAway => {
    const actual = await vi.importActual<typeof import("@/lib/agent-client")>("@/lib/agent-client");
    await start();
    created("model-a");
    useSessionsStore.getState().upsert({ sessionId: "other", cwd: "/workspace", title: "其他任务" });
    let finish!: (model: string) => void;
    vi.mocked(client.agentLoadSession).mockImplementation(actual.agentLoadSession);
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === "agent_recover_session") {
        handlers.onSubagent?.({ sessionId: "auto-1", phase: "spawned", subagentId: "historical-child", description: "核查资料", isReplay: true });
        handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "user_message_chunk", content: { type: "text", text: "历史任务", _meta: { promptIndex: 0 } }, _meta: { eventId: "history-user", isReplay: true } });
        handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "agent_message_chunk", content: { type: "text", text: "前半段" }, _meta: { eventId: "history-prefix", promptId: "history-prompt", isReplay: true } });
        return { modelId: await new Promise(resolve => { finish = resolve as typeof finish; }) };
      }
      return command === "notification_take_pending_opens" ? [] : null;
    });
    fireEvent.click(screen.getByText("打开自动化"));
    await waitFor(() => expect(useSubagentStore.getState().getForSession("auto-1")).toHaveLength(1));
    if (switchAway) {
      // Navigate without creating a second native replay in this fixture.
      act(() => { useSessionsStore.getState().setCurrent("other"); useSessionStore.getState().setSession("other"); });
    }
    fireEvent.click(screen.getByText("打开自动化"));
    await waitFor(() => expect(client.agentLoadSession).toHaveBeenCalledTimes(2));
    await act(async () => {
      handlers.onSubagent?.({ sessionId: "auto-1", phase: "finished", subagentId: "historical-child", status: "completed", output: "核查证据", isReplay: true });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "agent_message_chunk", content: { type: "text", text: "后半段" }, _meta: { eventId: "history-suffix", promptId: "history-prompt", isReplay: true } });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "turn_completed", prompt_id: "history-prompt", stop_reason: "end_turn", _meta: { eventId: "history-complete", isReplay: true } });
      finish("model-a");
    });
    expect(useSubagentStore.getState().getForSession("auto-1")).toMatchObject([
      { description: "核查资料", status: "completed", output: "核查证据" },
    ]);
    expect(useSessionStore.getState().transcripts["auto-1"].messages).toMatchObject([
      { role: "user" }, { role: "assistant", complete: true, parts: [{ kind: "text", text: "前半段后半段" }] },
    ]);
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "agent_recover_session")).toHaveLength(1);
    expect(useSessionStore.getState().transcripts["auto-1"].suppressReplay).toBe(false);
  });

  it("停止兜底等待正式结果，迟到的失败保留输入并要求确认重发", async () => {
    await start();
    act(() => {
      handlers.onAutomationUpdate?.({ phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "uncertain-run", promptId: "uncertain-prompt", status: "running", sessionId: "auto-1", cwd: "/workspace", currentModelId:"model-a" });
      const queue = useMessageQueueStore.getState();
      queue.enqueue("auto-1", "本轮完整要求", ["/tmp/原始资料.docx"]);
      queue.claimNext("auto-1", "uncertain-prompt");
      handlers.onAutomationUpdate?.({ phase: "finished", automationId: "a", automationName: "每日任务", recordId: "uncertain-run", promptId: "uncertain-prompt", status: "stopped", sessionId: "auto-1", cwd: "/workspace", error: "等待正式结果" });
      expect(queue.getQueue("auto-1")).toMatchObject([{ status: "paused", recovery: "uncertain", promptId: "uncertain-prompt" }]);
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "uncertain-prompt", stopReason: "error", agentResult: "执行失败的准确原因" });
    });
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([{
      text: "本轮完整要求", attachments: ["/tmp/原始资料.docx"], status: "paused",
      recovery: "failed", promptId: "uncertain-prompt", sendError: expect.stringContaining("执行失败"),
    }]);
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("运行完成通知迟到时不能覆盖后续手动追问的状态", async () => {
    await start(); created("model-a");
    act(() => {
      useSessionStore.getState().startStreaming("auto-1", "manual-followup");
      handlers.onAutomationUpdate?.({ phase: "finished", automationId: "a", automationName: "每日任务", recordId: "r", promptId: "scheduled", status: "success", sessionId: "auto-1", cwd: "/workspace" });
    });
    expect(useSessionsStore.getState().independent[0].status).toBe("working");
  });

  it("旧自动化失败通知不暂停新追问的队列，也不覆盖新轮次错误", async () => {
    await start();
    act(() => {
      handlers.onAutomationUpdate?.({ phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "old-run", promptId: "old-prompt", status: "running", sessionId: "auto-1", cwd: "/workspace", currentModelId:"model-a" });
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "old-prompt", stopReason: "end_turn" });
      useSessionStore.getState().pushUser("新的手动任务", [], "auto-1");
      useSessionStore.getState().startStreaming("auto-1", "manual-followup");
      useSessionsStore.getState().upsert({ sessionId: "auto-1", status: "working" });
      useMessageQueueStore.getState().enqueue("auto-1", "新任务的下一步");
      handlers.onAutomationUpdate?.({ phase: "finished", automationId: "a", automationName: "每日任务", recordId: "old-run", promptId: "old-prompt", status: "failed", sessionId: "auto-1", cwd: "/workspace", error: "旧轮次的迟到错误" });
    });
    const transcript = useSessionStore.getState().transcripts["auto-1"];
    expect(transcript.messages.find(message => message.id === transcript.streamingMessageId)).toMatchObject({ promptId: "manual-followup", complete: false });
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([{ text: "新任务的下一步", status: "queued" }]);
    expect(useSessionsStore.getState().independent[0].status).toBe("working");
    expect(useSessionStore.getState().error).toBeNull();
  });

  it.each(["pause", "stop"] as const)("入场事件迟到时不能解除用户对同一轮次的 %s", async (action) => {
    await start();
    act(() => {
      useSessionStore.getState().startStreaming("auto-1", "already-admitted");
      useSessionStore.getState().requestControl("auto-1", action, "already-admitted");
      useSessionStore.getState().confirmControl("auto-1", action);
      useSessionsStore.getState().upsert({ sessionId: "auto-1", cwd: "/workspace", status: action === "pause" ? "paused" : "stopped" });
      handlers.onAutomationUpdate?.({ phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "r-late", promptId: "already-admitted", status: "running", sessionId: "auto-1", cwd: "/workspace" });
    });
    expect(useSessionStore.getState().transcripts["auto-1"].control?.action).toBe(action);
    expect(useSessionsStore.getState().independent[0].status).toBe(action === "pause" ? "paused" : "stopped");
  });

  it("运行时错误关联真实轮次，迟到的旧错误不能覆盖新执行", async () => {
    await start();
    created("model-a");
    fireEvent.click(screen.getByText("打开自动化"));
    await waitFor(() => expect(useSessionStore.getState().sessionId).toBe("auto-1"));
    act(() => useSessionStore.getState().startStreaming("auto-1", "new-turn"));
    act(() => handlers.onTurnError?.({sessionId:"auto-1",promptId:"old-turn",kind:"error",detail:"stale failure"}));
    expect(useSessionStore.getState().error).toBeNull();
    act(() => handlers.onTurnError?.({sessionId:"auto-1",promptId:"new-turn",kind:"error",detail:"current failure"}));
    expect(useSessionStore.getState().runtimeErrorContext).toEqual({sessionId:"auto-1",promptId:"new-turn"});
    act(() => useSessionStore.getState().setError("加载历史失败"));
    expect(useSessionStore.getState().runtimeErrorContext).toBeNull();
  });
  it("模型额度错误保留实际原因，不猜测等待时间或丢失服务返回的说明", async () => {
    await start();
    created("model-a");
    fireEvent.click(screen.getByText("打开自动化"));
    await waitFor(() => expect(useSessionStore.getState().sessionId).toBe("auto-1"));
    act(() => handlers.onTurnError?.({ sessionId: "auto-1", kind: "rate_limit", detail: "five-hour quota exhausted" }));
    expect(useSessionStore.getState().error).toContain("额度已用尽");
    expect(useSessionStore.getState().error).not.toMatch(/1-2|新建会话/);
  });

  it.each(["cancelled", "error", "stop-race"])("%s 后待发送消息保持暂停，后续正常对话也不会擅自续发", async scenario => {
    await start();
    created("model-a");
    act(() => {
      useSessionStore.getState().startStreaming("auto-1", "current-prompt");
      useMessageQueueStore.getState().enqueue("auto-1", "等待用户恢复", ["/tmp/方案.docx"]);
      if (scenario === "stop-race") useSessionStore.getState().requestControl("auto-1", "stop", "current-prompt");
      handlers.onComplete?.({sessionId:"auto-1",promptId:"current-prompt",stopReason:scenario === "stop-race" ? "end_turn" : scenario});
    });
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([
      {text:"等待用户恢复",status:"paused",attachments:["/tmp/方案.docx"]},
    ]);
    act(() => {
      useSessionStore.getState().startStreaming("auto-1", "later-prompt");
      handlers.onComplete?.({sessionId:"auto-1",promptId:"later-prompt",stopReason:"end_turn"});
    });
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(useMessageQueueStore.getState().getQueue("auto-1")[0].status).toBe("paused");
  });

  it("Runtime 默认模式和空闲回合不阻止已请求的原生停止屏障", async () => {
    await start();created("model-a");
    fireEvent.click(screen.getByRole("button",{name:"打开自动化"}));
    await screen.findByTestId("model");
    expect(useSessionStore.getState().streaming).toBe(false);
    act(()=>useSessionStore.getState().setAgentMode("default","auto-1"));
    fireEvent.click(screen.getByRole("button",{name:"停止执行"}));
    await waitFor(()=>expect(invoke).toHaveBeenCalledWith("agent_cancel",{sessionId:"auto-1",cancelAction:"stop",promptId:null}));
    await waitFor(()=>expect(useSessionStore.getState().transcripts["auto-1"].control?.phase).toBe("stopped"));
  });
  it("停止确认先于完成事件到达时，也会暂停并保留待发送消息", async () => {
    await start();
    created("model-a");
    fireEvent.click(screen.getByRole("button",{name:"打开自动化"}));
    await screen.findByTestId("model");
    act(() => {
      useSessionStore.getState().startStreaming("auto-1", "current-prompt");
      useMessageQueueStore.getState().enqueue("auto-1", "保留的下一条");
    });
    fireEvent.click(screen.getByRole("button",{name:"停止执行"}));
    await waitFor(() => expect(useSessionStore.getState().transcripts["auto-1"].control?.phase).toBe("stopped"));
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([{text:"保留的下一条",status:"paused"}]);
  });

  it("停止同时撤回两条准备中的消息，迟到的替换回执仅清理旧行", async () => {
    const queue = useMessageQueueStore.getState();
    const id = "auto-1";
    queue.claimById(id, queue.enqueue(id, "旧消息"), "current-prompt");
    queue.claimById(id, queue.enqueue(id, "新消息"), "replacement");
    const { confirmStop, emit } = await startStoppingTurn(() => emptyInteractions, "replacement");
    await act(async () => confirmStop());
    expect(queue.getQueue(id)).toMatchObject([
      { text: "旧消息", status: "paused", recovery: "uncertain" },
      { text: "新消息", status: "paused", recovery: "uncertain" },
    ]);
    act(() => emit("agent://update", {
      sessionId: id, sessionUpdate: "prompt_superseded", promptId: "current-prompt", replacementPromptId: "replacement",
    }));
    expect(queue.getQueue(id)).toMatchObject([{ text: "新消息", status: "paused", recovery: "uncertain" }]);
    expect(useSessionStore.getState().control?.phase).toBe("stopped");
  });

  it.each([false, true])("立即发送等待期间停止，保留未确认的引用行和后续消息，原生已接收：%s", async admitted => {
    chatViewHarness.actual = actualChatView;
    const id = "auto-1";
    const promptId = "quoted-prompt";
    const queue = useMessageQueueStore.getState();
    const rowId = queue.enqueue(id, "", [], undefined, "queued", undefined, undefined, ["引用原文"]);
    queue.claimById(id, rowId, promptId);
    queue.enqueue(id, "下一条");
    const { confirmStop, emit } = await startStoppingTurn(() => emptyInteractions, promptId, true);
    if (admitted) act(() => queue.acknowledgePrompt(id, promptId));
    await act(async () => confirmStop());
    expect(useSessionStore.getState().control?.phase).toBe("stopped");
    expect(useSessionStore.getState().sendNowPending).toBe(false);
    act(() => emit("agent://complete", {
      sessionId: id, promptId: "current-prompt", stopReason: "cancelled", cancelTrigger: "stop",
    }));
    if (!admitted) {
      expect(queue.getQueue(id)).toMatchObject([
        { id: rowId, promptId, replyQuotes: ["引用原文"], status: "paused", recovery: "uncertain" },
        { text: "下一条", status: "paused" },
      ]);
      act(() => emit("agent://complete", {
        sessionId: id, promptId, stopReason: "cancelled", cancelTrigger: "stop",
      }));
    }
    expect(queue.getQueue(id)).toMatchObject([{ text: "下一条", status: "paused" }]);
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it.each([
    { status: "awaiting_permission", event: "agent://permission", request: stopPermission, key: "permissions" },
    { status: "awaiting_answer", event: "agent://question", request: stopQuestion, key: "questions" },
    { status: "awaiting_approval", event: "agent://update", request: stopPlan, key: "planApprovals" },
  ])("停止 IPC 失败后恢复等待期间登记的交互：$status", async ({ status, event, request, key }) => {
    let registered: client.PendingInteractions = emptyInteractions;
    const { emit, rejectStop } = await startStoppingTurn(() => registered);
    registered = { ...emptyInteractions, [key]: [request] };
    act(() => emit(event, key === "planApprovals"
      ? { ...request, sessionUpdate: "plan_approval_request" }
      : request));
    expect(usePermissionStore.getState().queues["auto-1"]).toBeUndefined();
    expect(useQuestionStore.getState().queues["auto-1"]).toBeUndefined();
    expect(useSessionStore.getState().transcripts["auto-1"].planApprovals).toEqual([]);
    await act(async () => rejectStop(new Error("停止暂未确认")));

    await waitFor(() => expect(useSessionsStore.getState().independent.find(
      session => session.sessionId === "auto-1",
    )?.status).toBe(status));
    expect(invoke).toHaveBeenCalledWith("agent_list_pending_interactions", { sessionId: "auto-1" });
    expect(useSessionStore.getState().transcripts["auto-1"].control).toBeUndefined();
    const restored = key === "permissions" ? usePermissionStore.getState().queues["auto-1"]
      : key === "questions" ? useQuestionStore.getState().queues["auto-1"]
        : useSessionStore.getState().transcripts["auto-1"].planApprovals;
    expect(restored).toMatchObject([{ requestId: request.requestId }]);
  });

  it("停止和读取交互的 IPC 均失败后，在连接恢复时找回待处理请求", async () => {
    let connected = false;
    const readPending = vi.fn(async () => {
      if (!connected) throw new Error("IPC 连接暂不可用");
      return {
        ...emptyInteractions, permissions: [stopPermission], questions: [stopQuestion], planApprovals: [stopPlan],
      };
    });
    const { emit, rejectStop } = await startStoppingTurn(readPending);
    act(() => {
      emit("agent://permission", stopPermission);
      emit("agent://question", stopQuestion);
      emit("agent://update", { ...stopPlan, sessionUpdate: "plan_approval_request" });
    });
    vi.useFakeTimers();
    try {
      await act(async () => rejectStop(new Error("停止回执丢失")));
      expect(readPending).toHaveBeenCalledTimes(1);
      expect(useSessionStore.getState().transcripts["auto-1"].control).toBeUndefined();
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(readPending).toHaveBeenCalledTimes(2);
      expect(usePermissionStore.getState().queues["auto-1"]).toBeUndefined();
      expect(useQuestionStore.getState().queues["auto-1"]).toBeUndefined();
      expect(useSessionStore.getState().transcripts["auto-1"].planApprovals).toEqual([]);

      connected = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(usePermissionStore.getState().queues["auto-1"]).toMatchObject([{ requestId: stopPermission.requestId }]);
      expect(useQuestionStore.getState().queues["auto-1"]).toMatchObject([{ requestId: stopQuestion.requestId }]);
      expect(useSessionStore.getState().transcripts["auto-1"].planApprovals)
        .toMatchObject([{ requestId: stopPlan.requestId }]);
      expect(useSessionsStore.getState().independent.find((session) => session.sessionId === "auto-1")?.status)
        .toBe("awaiting_permission");
      const reads = readPending.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(readPending).toHaveBeenCalledTimes(reads);
    } finally { vi.useRealTimers(); }
  });

  it("读取持续超时后停止自动重试，用户可手动找回待处理事项", async () => {
    chatViewHarness.actual = actualChatView;
    const question: QuestionRequest = {
      ...stopQuestion,
      questions: [{ id: "folder", question: "请选择输出目录", options: [{ label: "项目目录", description: "保存到当前项目" }], multiSelect: false }],
    };
    const snapshot = { ...emptyInteractions, questions: [question] };
    const readPending = vi.fn<() => Promise<client.PendingInteractions>>()
      .mockImplementation(() => new Promise(() => {}));
    const { rejectStop } = await startStoppingTurn(readPending);
    vi.useFakeTimers();
    try {
      await act(async () => rejectStop(new Error("停止回执丢失")));
      expect(screen.getByText("正在检查待处理事项…")).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(readPending).toHaveBeenCalledTimes(3);
      expect(screen.getByText("暂时无法获取待处理事项")).toBeInTheDocument();
      expect(useQuestionStore.getState().queues["auto-1"]).toBeUndefined();

      readPending.mockResolvedValue(snapshot);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "重试检查" })));
      // One manual recovery and the question card's usual registry check.
      expect(readPending).toHaveBeenCalledTimes(5);
      expect(screen.queryByRole("button", { name: "重试检查" })).toBeNull();
      expect(useQuestionStore.getState().queues["auto-1"]).toMatchObject([{ requestId: stopQuestion.requestId }]);
      expect(screen.getByText("请选择输出目录")).toBeInTheDocument();
      expect(useSessionsStore.getState().independent.find(session => session.sessionId === "auto-1")?.status)
        .toBe("awaiting_answer");
    } finally { vi.useRealTimers(); }
  });

  it.each([false, true])("立即发送在恢复期间保留新回合的提问，是否已接收：%s", async (admitted) => {
    let reply!: (snapshot: client.PendingInteractions) => void;
    const promptId = "send-now-replacement";
    const { emit, rejectStop } = await startStoppingTurn(() => new Promise(resolve => { reply = resolve; }), promptId);
    act(() => emit("agent://question", stopQuestion));
    expect(useQuestionStore.getState().queues["auto-1"]).toBeUndefined();
    await act(async () => rejectStop(new Error("停止回执丢失")));
    act(() => {
      emit("agent://complete", { sessionId: "auto-1", promptId: "current-prompt", stopReason: "cancelled", cancelTrigger: "send_now" });
      if (admitted) emit("agent://update", {
        sessionId: "auto-1", sessionUpdate: "agent_message_chunk", _meta: { promptId },
        content: { type: "text", text: "新回合已开始" },
      });
    });
    const transcript = useSessionStore.getState().transcripts["auto-1"];
    expect(transcript.pendingSendNowPromptId).toBe(admitted ? null : promptId);
    if (admitted) expect(transcript.messages.find(message => message.id === transcript.streamingMessageId)?.promptId).toBe(promptId);

    await act(async () => reply({ ...emptyInteractions, questions: [stopQuestion] }));
    expect(useQuestionStore.getState().queues["auto-1"]).toMatchObject([{ requestId: stopQuestion.requestId }]);
    expect(useSessionsStore.getState().independent.find(session => session.sessionId === "auto-1")?.status)
      .toBe("awaiting_answer");
  });

  it("读取交互的 IPC 挂起时，连接恢复后查回仍待处理的请求", async () => {
    let connected = false;
    let replyToFirst!: (snapshot: client.PendingInteractions) => void;
    const recovered = {
      ...emptyInteractions, permissions: [stopPermission], questions: [stopQuestion], planApprovals: [stopPlan],
    };
    const readPending = vi.fn<() => Promise<client.PendingInteractions>>()
      .mockImplementationOnce(() => new Promise(resolve => { replyToFirst = resolve; }))
      .mockImplementation(async () => connected ? recovered : new Promise(() => {}));
    const { emit, rejectStop } = await startStoppingTurn(readPending);
    act(() => {
      emit("agent://permission", stopPermission);
      emit("agent://question", stopQuestion);
      emit("agent://update", { ...stopPlan, sessionUpdate: "plan_approval_request" });
    });
    vi.useFakeTimers();
    try {
      await act(async () => rejectStop(new Error("停止回执丢失")));
      expect(readPending).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(readPending).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
      expect(readPending).toHaveBeenCalledTimes(2);
      expect(usePermissionStore.getState().queues["auto-1"]).toBeUndefined();
      expect(useQuestionStore.getState().queues["auto-1"]).toBeUndefined();

      connected = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(usePermissionStore.getState().queues["auto-1"]).toMatchObject([{ requestId: stopPermission.requestId }]);
      expect(useQuestionStore.getState().queues["auto-1"]).toMatchObject([{ requestId: stopQuestion.requestId }]);
      expect(useSessionStore.getState().transcripts["auto-1"].planApprovals)
        .toMatchObject([{ requestId: stopPlan.requestId }]);
      expect(readPending).toHaveBeenCalledTimes(3);

      await act(async () => replyToFirst({
        ...emptyInteractions,
        permissions: [{ ...stopPermission, requestId: "expired-permission" }],
        questions: [{ ...stopQuestion, requestId: "expired-question" }],
        planApprovals: [{ ...stopPlan, requestId: "expired-plan" }],
      }));
      expect(usePermissionStore.getState().queues["auto-1"]).toMatchObject([{ requestId: stopPermission.requestId }]);
      expect(useQuestionStore.getState().queues["auto-1"]).toMatchObject([{ requestId: stopQuestion.requestId }]);
      expect(useSessionStore.getState().transcripts["auto-1"].planApprovals)
        .toMatchObject([{ requestId: stopPlan.requestId }]);
    } finally { vi.useRealTimers(); }
  });

  it("查询挂起超时后，原查询和重试的迟到回执均不修改新回合", async () => {
    let replyToFirst!: (snapshot: client.PendingInteractions) => void;
    let replyToRetry!: (snapshot: client.PendingInteractions) => void;
    const stale = {
      ...emptyInteractions, permissions: [stopPermission], questions: [stopQuestion], planApprovals: [stopPlan],
    };
    const readPending = vi.fn<() => Promise<client.PendingInteractions>>()
      .mockImplementationOnce(() => new Promise(resolve => { replyToFirst = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { replyToRetry = resolve; }))
      .mockResolvedValue(stale);
    const { emit, rejectStop } = await startStoppingTurn(readPending);
    const newQuestion = { ...stopQuestion, requestId: "replacement-question" };
    vi.useFakeTimers();
    try {
      await act(async () => rejectStop(new Error("停止回执丢失")));
      expect(readPending).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
      expect(readPending).toHaveBeenCalledTimes(2);

      act(() => {
        emit("agent://automation-update", {
          phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "new-run",
          status: "running", sessionId: "auto-1", cwd: "/workspace", promptId: "replacement",
        });
        emit("agent://question", newQuestion);
      });
      await act(async () => {
        replyToFirst(stale);
        replyToRetry(stale);
        await vi.advanceTimersByTimeAsync(10_000);
      });

      const transcript = useSessionStore.getState().transcripts["auto-1"];
      expect(transcript.messages.find(message => message.id === transcript.streamingMessageId))
        .toMatchObject({ promptId: "replacement", complete: false });
      expect(transcript.planApprovals).toEqual([]);
      expect(usePermissionStore.getState().queues["auto-1"]).toBeUndefined();
      expect(useQuestionStore.getState().queues["auto-1"]).toMatchObject([{ requestId: newQuestion.requestId }]);
      expect(useSessionsStore.getState().independent.find(session => session.sessionId === "auto-1")?.status)
        .toBe("awaiting_answer");
      expect(readPending).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it.each(["replacement", "completed"] as const)("连接恢复前旧回合已结束时停止重试：%s", async (outcome) => {
    const readPending = vi.fn<() => Promise<client.PendingInteractions>>()
      .mockRejectedValueOnce(new Error("IPC 连接暂不可用"))
      .mockResolvedValue({ ...emptyInteractions, permissions: [stopPermission], questions: [stopQuestion] });
    const { emit, rejectStop } = await startStoppingTurn(readPending);
    vi.useFakeTimers();
    try {
      await act(async () => rejectStop(new Error("停止回执丢失")));
      expect(readPending).toHaveBeenCalledTimes(1);
      act(() => {
        if (outcome === "replacement") {
          emit("agent://automation-update", {
            phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "new-run",
            status: "running", sessionId: "auto-1", cwd: "/workspace", promptId: "replacement",
          });
        } else {
          emit("agent://complete", { sessionId: "auto-1", promptId: "current-prompt", stopReason: "end_turn" });
        }
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(readPending).toHaveBeenCalledTimes(1);
      expect(usePermissionStore.getState().queues["auto-1"]).toBeUndefined();
      expect(useQuestionStore.getState().queues["auto-1"]).toBeUndefined();
      expect(useSessionsStore.getState().independent.find((session) => session.sessionId === "auto-1")?.status)
        .toBe(outcome === "replacement" ? "working" : "completed");
    } finally { vi.useRealTimers(); }
  });

  it("同一回合再次停止失败时，仅保留最新的交互恢复", async () => {
    let reply!: (snapshot: client.PendingInteractions) => void;
    const snapshot = { ...emptyInteractions, questions: [stopQuestion] };
    const readPending = vi.fn<() => Promise<client.PendingInteractions>>()
      .mockRejectedValueOnce(new Error("IPC 连接暂不可用"))
      .mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }))
      .mockResolvedValue(snapshot);
    const { rejectStop } = await startStoppingTurn(readPending);
    vi.useFakeTimers();
    try {
      await act(async () => rejectStop(new Error("第一次停止回执丢失")));
      expect(readPending).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "停止执行" }));
      await act(async () => rejectStop(new Error("第二次停止回执丢失")));
      expect(readPending).toHaveBeenCalledTimes(2);
      // The old retry would already have fired, while the newest read can still reply.
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(readPending).toHaveBeenCalledTimes(2);
      expect(useQuestionStore.getState().queues["auto-1"]).toBeUndefined();

      await act(async () => reply(snapshot));
      expect(useQuestionStore.getState().queues["auto-1"]).toMatchObject([{ requestId: stopQuestion.requestId }]);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(readPending).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("恢复等待交互时合并实时通知并忽略已关闭的请求", async () => {
    let reply!: (snapshot: client.PendingInteractions) => void;
    const { emit, rejectStop } = await startStoppingTurn(() => new Promise(resolve => { reply = resolve; }));
    const live = { ...stopPermission, requestId: "live-permission" };
    const newer = { ...stopPermission, requestId: "permission-after-snapshot" };
    await act(async () => rejectStop(new Error("停止暂未确认")));
    expect(invoke).toHaveBeenCalledWith("agent_list_pending_interactions", { sessionId: "auto-1" });
    act(() => {
      emit("agent://permission", live);
      emit("agent://permission", newer);
      emit("agent://permission-closed", stopPermission);
      emit("agent://question-closed", stopQuestion);
      emit("agent://update", { ...stopPlan, sessionUpdate: "plan_approval_resolved" });
    });
    await act(async () => reply({
      ...emptyInteractions,
      permissions: [stopPermission, live],
      questions: [stopQuestion],
      planApprovals: [stopPlan],
    }));

    expect(usePermissionStore.getState().queues["auto-1"]).toMatchObject([
      { requestId: live.requestId }, { requestId: newer.requestId },
    ]);
    expect(useQuestionStore.getState().queues["auto-1"] ?? []).toEqual([]);
    expect(useSessionStore.getState().transcripts["auto-1"].planApprovals).toEqual([]);
    expect(useSessionsStore.getState().independent.find(
      session => session.sessionId === "auto-1",
    )?.status).toBe("awaiting_permission");
  });

  it.each(["replacement", "completed"] as const)("恢复结果迟到时保留更新的会话状态：%s", async (outcome) => {
    let reply!: (snapshot: client.PendingInteractions) => void;
    const { emit, rejectStop } = await startStoppingTurn(() => new Promise(resolve => { reply = resolve; }));
    await act(async () => rejectStop(new Error("停止暂未确认")));
    expect(invoke).toHaveBeenCalledWith("agent_list_pending_interactions", { sessionId: "auto-1" });
    act(() => {
      if (outcome === "replacement") {
        emit("agent://automation-update", {
          phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "new-run",
          status: "running", sessionId: "auto-1", cwd: "/workspace", promptId: "replacement",
        });
      } else {
        emit("agent://complete", { sessionId: "auto-1", promptId: "current-prompt", stopReason: "end_turn" });
      }
    });
    await act(async () => reply({
      ...emptyInteractions, permissions: [stopPermission], questions: [stopQuestion], planApprovals: [stopPlan],
    }));
    expect(usePermissionStore.getState().queues["auto-1"]).toBeUndefined();
    expect(useQuestionStore.getState().queues["auto-1"]).toBeUndefined();
    expect(useSessionStore.getState().transcripts["auto-1"].planApprovals).toEqual([]);
    expect(useSessionsStore.getState().independent.find(
      session => session.sessionId === "auto-1",
    )?.status).toBe(outcome === "replacement" ? "working" : "completed");
  });

  it.each(["ipc-ack", "terminal-before-ipc-error"] as const)("停止确认后不恢复等待期间登记的提问：%s", async (outcome) => {
    const readPending = vi.fn(() => ({ ...emptyInteractions, questions: [stopQuestion] }));
    const { emit, confirmStop, rejectStop } = await startStoppingTurn(readPending);
    act(() => emit("agent://question", stopQuestion));
    if (outcome === "terminal-before-ipc-error") {
      act(() => emit("agent://complete", {
        sessionId: "auto-1", promptId: "current-prompt", stopReason: "cancelled", cancelTrigger: "stop",
      }));
      await act(async () => rejectStop(new Error("IPC 回执丢失")));
    } else {
      await act(async () => confirmStop());
    }

    expect(readPending).not.toHaveBeenCalled();
    expect(useQuestionStore.getState().queues["auto-1"]).toBeUndefined();
    expect(useSessionStore.getState().transcripts["auto-1"].control?.phase).toBe("stopped");
  });

  it.each(["acknowledged", "rejected"] as const)("旧轮次停止请求%s时保留原生接续的新轮次和待处理交互", async outcome => {
    const native = vi.mocked(invoke).getMockImplementation()!;
    let finish!: () => void;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command !== "agent_cancel") return native(command, args);
      return new Promise<void>((resolve, reject) => {
        finish = outcome === "acknowledged" ? resolve : () => reject(new Error("old control rejected"));
      });
    });
    await start();
    created("model-a");
    fireEvent.click(screen.getByRole("button", { name: "打开自动化" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "追问" })).toBeEnabled());
    act(() => useSessionStore.getState().startStreaming("auto-1", "old-turn"));
    fireEvent.click(screen.getByRole("button", { name: "停止执行" }));
    expect(invoke).toHaveBeenCalledWith("agent_cancel", { sessionId: "auto-1", cancelAction: "stop", promptId: "old-turn" });
    act(() => {
      handlers.onAutomationUpdate?.({
        phase: "sessionCreated", automationId: "a", automationName: "每日任务", recordId: "new-run",
        promptId: "new-turn", status: "running", sessionId: "auto-1", cwd: "/workspace",
      });
      useMessageQueueStore.getState().enqueue("auto-1", "本轮后续");
      handlers.onPermission?.({ sessionId: "auto-1", requestId: "new-permission", toolCallId: "new-tool", toolKind: "read", title: "需要授权", options: [] });
      handlers.onQuestion?.({ sessionId: "auto-1", requestId: "new-question", toolCallId: "new-tool", title: "需要回答", mode: "default", questions: [] });
    });
    await act(async () => finish());
    const transcript = useSessionStore.getState().transcripts["auto-1"];
    expect(transcript.messages.find(message => message.id === transcript.streamingMessageId))
      .toMatchObject({ promptId: "new-turn", complete: false });
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([{ text: "本轮后续", status: "queued" }]);
    expect(usePermissionStore.getState().queues["auto-1"]).toMatchObject([{ requestId: "new-permission" }]);
    expect(useQuestionStore.getState().queues["auto-1"]).toMatchObject([{ requestId: "new-question" }]);
    expect(useSessionsStore.getState().independent.find(session => session.sessionId === "auto-1")?.status).toBe("awaiting_answer");
    expect(useSessionStore.getState().error).toBeNull();
  });

  it.each(["model", "auth"])("模型或授权消失后持久暂停，恢复配置及后续新轮均不自动发送：%s", async missing => {
    await start();
    created("model-a");
    const queue = useMessageQueueStore.getState();
    const finish = (promptId: string) => act(() => {
      useSessionStore.getState().startStreaming("auto-1", promptId);
      handlers.onComplete?.({sessionId:"auto-1", promptId, stopReason:"end_turn"});
    });
    act(() => {
      queue.enqueue("auto-1", "原待发项", ["/tmp/资料.docx"]);
      queue.enqueue("auto-1", "后续待发项");
    });
    vi.mocked(client.agentAuthStatus).mockResolvedValueOnce(missing === "model"
      ? {...auth, runtimeModels:["model-b"]} : {...auth, ready:false});
    await act(async () => { handlers.onModelsUpdate?.({}); });
    finish("first-prompt");
    const paused = queue.getQueue("auto-1");
    expect(paused).toMatchObject([{ status:"paused", sendError:expect.stringContaining("已暂停自动续发") }, { status:"paused" }]);
    expect(JSON.parse(localStorage.getItem("echoagent.outbox.v1")!).data["auto-1"]).toEqual(paused);
    await act(async () => { handlers.onModelsUpdate?.({}); });
    act(() => useSessionsStore.getState().upsert({sessionId:"auto-1",currentModelId:"model-b"}));
    finish("new-prompt");
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(queue.getQueue("auto-1")).toEqual(paused);
    act(() => { queue.setStatus("auto-1",paused[0].id,"queued"); });
    finish("after-resume");
    expect(client.agentSend).toHaveBeenCalledTimes(1);
    expect(queue.getQueue("auto-1")).toMatchObject([{status:"sending", attachments:["/tmp/资料.docx"]},{status:"paused"}]);
  });

  it.each(["default", "authority", "account", "lost-and-restored"])("用户确认前不得向变化后的接收方发送排队附件：%s", async change => {
    await start();
    created("model-a");
    const queue = useMessageQueueStore.getState();
    const { useOrgSessionStore } = await import("@/stores/org-session-store");
    if (change === "default") {
      act(() => useSessionsStore.getState().upsert({sessionId:"auto-1",assistantConversation:true}));
      vi.mocked(client.agentAuthStatus).mockResolvedValueOnce({...auth,defaultModelId:"model-a"});
      await act(async () => { handlers.onModelsUpdate?.({}); });
    }
    act(() => {
      useSessionStore.getState().startStreaming("auto-1", "before");
      queue.enqueue("auto-1", "原待发项", ["/tmp/资料.docx"]);
      useQuestionStore.setState({queues:{"auto-1":[stopQuestion]}});
    });
    expect(queue.getQueue("auto-1")[0].recipient).toMatchObject({modelId:"model-a",authority:"auth-v1"});
    if (change === "account") {
      await act(async () => { useOrgSessionStore.setState(s => ({boundaryRevision:s.boundaryRevision + 1})); });
    } else {
      if (change === "authority") vi.mocked(client.agentAuthStatus).mockResolvedValueOnce({...auth,queueAuthority:"auth-v2"});
      if (change === "lost-and-restored") vi.mocked(client.agentAuthStatus).mockResolvedValueOnce({...auth,ready:false});
      await act(async () => { handlers.onModelsUpdate?.({}); });
      if (change === "lost-and-restored") await act(async () => { handlers.onModelsUpdate?.({}); });
    }
    expect(queue.getQueue("auto-1")[0].status).toBe("paused");
    act(() => {
      handlers.onComplete?.({sessionId:"auto-1",promptId:"before",stopReason:"end_turn"});
      useQuestionStore.getState().clearAll();
      useSessionStore.getState().startStreaming("auto-1", "later");
      handlers.onComplete?.({sessionId:"auto-1",promptId:"later",stopReason:"end_turn"});
    });
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it.each(["durable-first", "public-first"])("双完成事件只推进一次队列且不干扰下一轮：%s", async order => {
    await start();
    created("model-a");
    act(() => {
      const queue = useMessageQueueStore.getState();
      queue.enqueue("auto-1", "首轮");
      queue.claimNext("auto-1", "first-prompt");
      queue.enqueue("auto-1", "下一轮");
      useSessionStore.getState().startStreaming("auto-1", "first-prompt");
      const durable = () => handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "turn_completed", prompt_id: "first-prompt", stop_reason: "end_turn" });
      const complete = () => handlers.onComplete?.({ sessionId: "auto-1", promptId: "first-prompt", stopReason: "end_turn" });
      if (order === "durable-first") { durable(); complete(); } else { complete(); durable(); }
      complete(); durable();
    });
    expect(client.agentSend).toHaveBeenCalledTimes(1);
    const next = useMessageQueueStore.getState().getQueue("auto-1");
    expect(next).toMatchObject([{ text: "下一轮", status: "sending" }]);
    const transcript = useSessionStore.getState().transcripts["auto-1"];
    expect(transcript.messages.find(message => message.id === transcript.streamingMessageId))
      .toMatchObject({ promptId: next[0].promptId, complete: false });
    expect(useSessionsStore.getState().independent.find(session => session.sessionId === "auto-1")?.status).toBe("working");
  });

  it("原生新轮等待审批时旧工具结果只更新历史工具卡", async () => {
    await start();
    created("model-a");
    act(() => {
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "tool_call", toolCallId: "old-tool", title: "读取旧文件", _meta: { promptId: "old-prompt" } });
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "old-prompt", stopReason: "end_turn" });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "tool_call", toolCallId: "new-tool", title: "执行方案", _meta: { promptId: "new-prompt" } });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "plan_approval_request", requestId: "new-plan", toolCallId: "new-tool" });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "tool_call_update", toolCallId: "old-tool", status: "completed", _meta: { promptId: "old-prompt" } });
    });
    const transcript = useSessionStore.getState().transcripts["auto-1"];
    expect(transcript.planApprovals).toHaveLength(1);
    expect(transcript.messages.flatMap(message => message.parts)).toContainEqual(expect.objectContaining({
      kind: "tool_call", toolCall: expect.objectContaining({ toolCallId: "old-tool", status: "completed" }),
    }));
    expect(useSessionsStore.getState().independent.find(session => session.sessionId === "auto-1")?.status).toBe("awaiting_approval");
  });

  it.each(["approval", "permission", "question"])("本轮工具进度不会掩盖仍待处理的 %s，关闭后才恢复运行", async interaction => {
    await start();
    created("model-a");
    const expectedStatus = interaction === "approval" ? "awaiting_approval" : interaction === "permission" ? "awaiting_permission" : "awaiting_answer";
    const progress = () => handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "tool_call_update", toolCallId: "current-tool", status: "in_progress", _meta: { promptId: "current-prompt" } });
    act(() => {
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "tool_call", toolCallId: "current-tool", title: "本轮工具", _meta: { promptId: "current-prompt" } });
      if (interaction === "approval") handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "plan_approval_request", requestId: "pending", toolCallId: "current-tool" });
      else if (interaction === "permission") handlers.onPermission?.({ sessionId: "auto-1", requestId: "pending", toolCallId: "current-tool", toolKind: "read", title: "需要授权", options: [] });
      else handlers.onQuestion?.({ sessionId: "auto-1", requestId: "pending", toolCallId: "current-tool", title: "需要回答", mode: "default", questions: [] });
      progress();
    });
    expect(useSessionsStore.getState().independent.find(session => session.sessionId === "auto-1")?.status).toBe(expectedStatus);
    act(() => {
      if (interaction === "approval") handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "plan_approval_resolved", requestId: "pending" });
      else if (interaction === "permission") handlers.onPermissionClosed?.({ sessionId: "auto-1", requestId: "pending" });
      else handlers.onQuestionClosed?.({ sessionId: "auto-1", requestId: "pending" });
      progress();
    });
    expect(useSessionsStore.getState().independent.find(session => session.sessionId === "auto-1")?.status).toBe("working");
  });

  it("并行交互逐一关闭时始终呈现仍需用户处理的状态", async () => {
    await start();
    created("model-a");
    const status = () => useSessionsStore.getState().independent.find(session => session.sessionId === "auto-1")?.status;
    act(() => {
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "plan_approval_request", requestId: "plan", toolCallId: "plan-tool" });
      handlers.onPermission?.({ sessionId: "auto-1", requestId: "permission", toolCallId: "permission-tool", toolKind: "read", title: "需要授权", options: [] });
      handlers.onQuestion?.({ sessionId: "auto-1", requestId: "question", toolCallId: "question-tool", title: "需要回答", mode: "default", questions: [] });
    });
    expect(status()).toBe("awaiting_answer");
    act(() => handlers.onQuestionClosed?.({ sessionId: "auto-1", requestId: "question" }));
    expect(status()).toBe("awaiting_permission");
    act(() => handlers.onPermissionClosed?.({ sessionId: "auto-1", requestId: "permission" }));
    expect(status()).toBe("awaiting_approval");
    act(() => handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "plan_approval_resolved", requestId: "plan" }));
    expect(status()).toBe("working");
  });

  it("迟到的无身份立即发送完成不能消费新轮正在发送的队列项", async () => {
    await start();
    created("model-a");
    act(() => {
      const store = useSessionStore.getState();
      store.setSession("auto-1");
      useMessageQueueStore.getState().enqueue("auto-1", "正在发送的新轮");
      useMessageQueueStore.getState().claimNext("auto-1", "current-prompt");
      store.startStreaming("auto-1", "current-prompt");
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "", stopReason: "cancelled", cancelTrigger: "send_now" });
    });
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([
      { status: "sending", promptId: "current-prompt" },
    ]);
    const transcript = useSessionStore.getState().transcripts["auto-1"];
    expect(transcript.messages.find(message => message.id === transcript.streamingMessageId))
      .toMatchObject({ promptId: "current-prompt", complete: false });
    expect(useSessionsStore.getState().independent.find(session => session.sessionId === "auto-1")?.status).toBe("working");
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("迟到的具名完成仍结算自己的队列项并保留替代轮", async () => {
    await start();
    created("model-a");
    act(() => {
      const queue = useMessageQueueStore.getState();
      queue.enqueue("auto-1", "旧轮");
      queue.claimNext("auto-1", "old-prompt");
      queue.enqueue("auto-1", "替代轮");
      queue.claimNext("auto-1", "current-prompt");
      useSessionStore.getState().setSession("auto-1");
      useSessionStore.getState().startStreaming("auto-1", "current-prompt");
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "old-prompt", stopReason: "end_turn" });
    });
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([
      { status: "sending", promptId: "current-prompt" },
    ]);
    expect(useSessionsStore.getState().independent.find(session => session.sessionId === "auto-1")?.status).toBe("working");
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it.each(["end_turn", "cancelled", "error"])("旧轮迟到的 %s 不覆盖新轮状态或推进队列", async stopReason => {
    await start();
    created("model-a");
    const store = useSessionStore.getState();
    act(() => {
      store.setSession("auto-1");
      store.startStreaming("auto-1", "old-prompt");
      store.markComplete({ sessionId: "auto-1", promptId: "old-prompt", stopReason: "end_turn" });
      store.startStreaming("auto-1", "current-prompt");
      useSessionsStore.getState().upsert({ sessionId: "auto-1", status: "working" });
      useMessageQueueStore.getState().enqueue("auto-1", "尚未授权续发的下一条");
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "old-prompt", stopReason });
    });
    expect(useSessionsStore.getState().independent.find(s => s.sessionId === "auto-1")?.status).toBe("working");
    const transcript = useSessionStore.getState().transcripts["auto-1"];
    const current = transcript.messages.find(message => message.promptId === "current-prompt");
    expect(current).toMatchObject({ complete: false });
    expect(transcript.streamingMessageId).toBe(current?.id);
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([{ status: "queued" }]);
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("空回复的重复完成信号不能再次推进队列", async () => {
    await start();
    created("model-a");
    const store = useSessionStore.getState();
    act(() => {
      store.setSession("auto-1");
      store.startStreaming("auto-1", "empty-prompt");
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "empty-prompt", stopReason: "end_turn" });
      useMessageQueueStore.getState().enqueue("auto-1", "留待用户操作");
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "empty-prompt", stopReason: "end_turn" });
    });
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([{ status: "queued" }]);
  });

  it("已关闭审批的迟到请求不恢复 App 等待状态", async () => {
    await start();
    created("model-a");
    act(() => {
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "plan_approval_resolved", requestId: "closed-plan" });
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "plan_approval_request", requestId: "closed-plan", toolCallId: "plan-tool" });
    });
    expect(useSessionStore.getState().transcripts["auto-1"].planApprovals).toEqual([]);
    expect(useSessionsStore.getState().independent.find(s => s.sessionId === "auto-1")?.status).toBe("working");
  });

  it("原生验收就绪通知不依赖可被后台窗口暂停的动画帧", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    try {
      await start();
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("desktop_validation_ready"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("正常退出先确认未保存的自动化草稿，取消或退出失败都保留输入", async () => {
    const desktop = new Map<string, (payload: unknown) => void>();
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      desktop.set(event, payload => handler({ payload } as never)); return () => {};
    });
    vi.mocked(invoke).mockImplementation(async command => command === "desktop_exit_prepared" ? true
      : command === "notification_take_pending_opens" ? [] : null);
    const editor = useAutomationEditorStore.getState();
    editor.begin(buildDraft(undefined, "/workspace"));
    editor.setDraft(draft => draft && ({ ...draft, name: "退出前保留" }));
    await start();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("desktop_exit_listener_ready"));
    act(() => desktop.get("desktop://prepare-exit")?.({ requestId: "draft-cancel" }));
    let dialog = await screen.findByRole("alertdialog", { name: "退出前舍弃自动化草稿？" });
    expect(document.querySelector(".app__exit-overlay")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("desktop_exit_prepared", { requestId: "draft-cancel", error: null });
    fireEvent.click(within(dialog).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("desktop_exit_prepared", { requestId: "draft-cancel", error: "退出已取消，自动化草稿已保留。" }));
    act(() => desktop.get("desktop://exit-failed")?.({ requestId: "draft-cancel", message: "退出已取消" }));
    expect(useAutomationEditorStore.getState().draft?.name).toBe("退出前保留");
    act(() => desktop.get("desktop://prepare-exit")?.({ requestId: "draft-confirm" }));
    dialog = await screen.findByRole("alertdialog", { name: "退出前舍弃自动化草稿？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "舍弃并退出" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("desktop_exit_prepared", { requestId: "draft-confirm", error: null }));
    act(() => desktop.get("desktop://exit-failed")?.({ requestId: "draft-confirm", message: "保存其他任务失败" }));
    expect(useAutomationEditorStore.getState().draft?.name).toBe("退出前保留");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("退出请求超时会关闭草稿确认，迟到确认不能停止录音或确认旧退出", async () => {
    const desktop = new Map<string, (payload: unknown) => void>();
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      desktop.set(event, payload => handler({ payload } as never)); return () => {};
    });
    const editor = useAutomationEditorStore.getState();
    editor.begin(buildDraft()); editor.setDraft(draft => draft && ({ ...draft, name: "超时仍保留" }));
    await start();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("desktop_exit_listener_ready"));
    act(() => desktop.get("desktop://prepare-exit")?.({ requestId: "draft-timeout" }));
    await screen.findByRole("alertdialog", { name: "退出前舍弃自动化草稿？" });
    act(() => desktop.get("desktop://exit-failed")?.({ requestId: "draft-timeout", message: "退出准备超时" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(useAutomationEditorStore.getState().draft?.name).toBe("超时仍保留");
    expect(recorder.stop).not.toHaveBeenCalled();
    expect(vi.mocked(invoke).mock.calls.some(([name, args]) => name === "desktop_exit_prepared" && (args as { requestId?: string })?.requestId === "draft-timeout")).toBe(false);
  });

  it("已删除会话的迟到事件不能重建消息、审批或问题", async () => {
    await start();
    created("model-a");
    act(() => {
      useSessionsStore.getState().remove("auto-1");
      useSessionStore.getState().dropSessionCache("auto-1");
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "agent_message_chunk", content: { type: "text", text: "迟到内容" } } as never);
      handlers.onComplete?.({ sessionId: "auto-1", stopReason: "end_turn" } as never);
      handlers.onSummary?.({ sessionId: "auto-1", title: "已删除任务" });
      handlers.onPermission?.({ sessionId: "auto-1", requestId: "late-permission", options: [] } as never);
      handlers.onQuestion?.({ sessionId: "auto-1", requestId: "late-question", questions: [] } as never);
    });
    expect(useSessionStore.getState().transcripts["auto-1"]).toBeUndefined();
    expect(usePermissionStore.getState().queues["auto-1"]).toBeUndefined();
    expect(useQuestionStore.getState().queues["auto-1"]).toBeUndefined();
    expect(useSessionsStore.getState().independent.some((entry) => entry.sessionId === "auto-1")).toBe(false);
  });

  it("实际App退出监听将保存失败关联请求ID，并在失败后解除遮罩", async () => {
    const desktop = new Map<string, (payload: unknown) => void>();
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      desktop.set(event, (payload) => handler({ payload } as never));
      return () => {};
    });
    vi.mocked(invoke).mockImplementation(async (command) => command === "desktop_exit_prepared" ? true
      : command === "notification_take_pending_opens" ? [] : null);
    recorder.current.mockReturnValue({ meeting: { id: "m" }, active: true, pendingSave: true });
    recorder.stop.mockRejectedValueOnce(new Error("磁盘已满"));
    await start();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("desktop_exit_listener_ready"));
    act(() => desktop.get("desktop://prepare-exit")?.({ requestId: "recording-exit" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("desktop_exit_prepared", { requestId: "recording-exit", error: "磁盘已满" }));
    expect(screen.getByText("正在保存录音…")).toBeInTheDocument();
    act(() => desktop.get("desktop://exit-failed")?.({ requestId: "recording-exit", message: "未退出：录音保存失败" }));
    expect(document.querySelector(".app__exit-overlay")).toBeNull();
    expect(await screen.findByText("未退出：录音保存失败")).toBeInTheDocument();
  });

  it("实际App监听注册后重放已挂起退出请求，不漏掉早期通知", async () => {
    vi.mocked(invoke).mockImplementation(async (command) => command === "desktop_exit_listener_ready"
      ? { requestId: "early-exit", recordingSaved: false }
      : command === "desktop_exit_prepared" ? true
      : command === "notification_take_pending_opens" ? [] : null);
    await start();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("desktop_exit_prepared", { requestId: "early-exit", error: null }));
    expect(await screen.findByText("正在保存任务数据…")).toBeInTheDocument();
    expect(recorder.stop).not.toHaveBeenCalled();
  });

  it("安装失败后的Runtime恢复重新加载当前任务而非仅刷新模型", async () => {
    const desktop = new Map<string, () => void>();
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      desktop.set(event, () => handler({ payload: null } as never));
      return () => {};
    });
    await start();
    created("model-a");
    act(() => {
      useSessionsStore.getState().setCurrent("auto-1");
      useSessionStore.getState().setSession("auto-1");
    });
    vi.mocked(sessionCatalog).mockResolvedValue([...useSessionsStore.getState().independent]);
    act(() => desktop.get("desktop://runtime-restart-required")?.());
    await waitFor(() => expect(client.agentInit).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(client.agentLoadSession).toHaveBeenCalledWith("auto-1", "/workspace"));
    expect(useSessionsStore.getState().currentSessionId).toBe("auto-1");
  });

  it("引擎异常退出后可在原应用重试初始化，并保留会话目录", async () => {
    await start();
    created("model-a");
    act(() => handlers.onAgentDied?.({ reason: "isolated runtime failure" }));
    const retry = await screen.findByRole("button", { name: "重试初始化" });
    expect(useSessionsStore.getState().independent.find((entry) => entry.sessionId === "auto-1")?.status).toBe("failed");
    // Reinitialization reloads the durable native catalog, rather than treating
    // renderer state as the only copy of an actual saved session.
    vi.mocked(sessionCatalog).mockResolvedValue([...useSessionsStore.getState().independent]);
    fireEvent.click(retry);
    await screen.findByText("首页");
    expect(client.agentInit).toHaveBeenCalledTimes(2);
    expect(useSessionsStore.getState().independent.some((entry) => entry.sessionId === "auto-1")).toBe(true);
  });

  it("新文档恢复原任务，核验目录并加载历史后才允许继续发送", async () => {
    saveRecoverySessionId("auto-1");
    useSessionsStore.getState().setDraft("auto-1", "尚未发送的草稿");
    vi.mocked(invoke).mockImplementation(async command => command === "desktop_recovery_status"
      ? { phase: "restored" } : command === "notification_take_pending_opens" ? [] : null);
    vi.mocked(sessionCatalog).mockResolvedValue([
      { sessionId: "auto-1", cwd: "/actual-workspace", title: "原任务", currentModelId: "model-a" },
    ]);
    let finish!: (model: string) => void;
    vi.mocked(client.agentLoadSession).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<App />);
    await waitFor(() => expect(client.agentLoadSession).toHaveBeenCalledWith("auto-1", "/actual-workspace"));
    expect(screen.queryByText("追问")).toBeNull();
    await act(async () => finish("model-a"));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    expect(useSessionsStore.getState().currentSessionId).toBe("auto-1");
    expect(useSessionsStore.getState().drafts["auto-1"]).toBe("尚未发送的草稿");
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(client.agentInit).toHaveBeenCalledTimes(1);
  });

  it("界面重载时缺少模型凭证不阻断历史查看，配置后只恢复一次", async () => {
    saveRecoverySessionId("other");
    vi.mocked(invoke).mockImplementation(async command => command === "desktop_recovery_status"
      ? { phase: "restored" } : command === "notification_take_pending_opens" ? [] : null);
    vi.mocked(sessionCatalog).mockResolvedValue([{ sessionId: "other", cwd: "/workspace/Tasks/other", title: "已导入的任务" }]);
    mockNoModelOnFirstLoad();
    render(<App />);
    expect(await screen.findByText(/历史记录可查看，配置模型后即可继续对话/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "重试初始化" })).toBeNull();
    await act(async () => handlers.onModelsUpdate?.({}));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    await act(async () => handlers.onModelsUpdate?.({}));
    expect(client.agentLoadSession).toHaveBeenCalledTimes(2);
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("追加历史分页时保留已加载任务和请求期间发生的更新", async () => {
    const first = { sessionId: "recent", cwd: "/workspace", title: "最近的任务", status: "working" as const };
    const old = { sessionId: "old", cwd: "/workspace", title: "更早的任务" };
    let resolvePage!: (page: import("@/lib/types").SessionHistoryPage) => void;
    vi.mocked(client.agentListSessionHistory)
      .mockResolvedValueOnce({ sessions: [first], nextCursor: "task-page-2", nextArchiveCursor: null, incomplete: false })
      .mockImplementationOnce(() => new Promise(resolve => { resolvePage = resolve; }));
    render(<App />);
    const more = await screen.findByRole("button", { name: "加载更多历史" });
    fireEvent.click(more);
    expect(more).toBeDisabled();
    expect(client.agentListSessionHistory).toHaveBeenLastCalledWith("task-page-2");
    act(() => useSessionsStore.getState().upsert({ sessionId: "recent", status: "completed" }));
    await act(async () => resolvePage({ sessions: [old, first], nextCursor: null, nextArchiveCursor: null, incomplete: false }));
    expect(useSessionsStore.getState().independent).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: "recent", status: "completed" }),
      expect.objectContaining(old),
    ]));
    expect(screen.queryByRole("button", { name: "加载更多历史" })).toBeNull();
  });

  it("归档未加载的任务后，在归档管理中立即显示", async () => {
    const first = { sessionId: "recent", title: "近期任务", cwd: "/workspace" };
    vi.mocked(client.agentListSessionHistory).mockResolvedValueOnce({
      sessions: [first], nextCursor: "task-next", nextArchiveCursor: null, incomplete: false,
    });
    vi.mocked(client.agentFindSessionSummary).mockResolvedValueOnce({
      sessionId: "unpaged", title: "刚归档的早期任务", cwd: "/workspace/earlier", archived: true,
    });
    vi.mocked(invoke).mockImplementation(async command => command === "agent_set_session_archived"
      ? true : command === "notification_take_pending_opens" ? [] : null);
    render(<App />);
    await screen.findByRole("button", { name: "加载更多历史" });
    fireEvent.click(screen.getByRole("button", { name: "归档未加载任务" }));
    const manageArchive = await screen.findByRole("button", { name: "管理归档" });
    await act(async () => { fireEvent.click(manageArchive); });
    const settings = await screen.findByRole("dialog", { name: "设置" });
    expect(within(settings).getByText("刚归档的早期任务", { exact: true })).toBeVisible();
    expect(client.agentFindSessionSummary).toHaveBeenCalledExactlyOnceWith("unpaged");
  });

  it.each(["stopped", "working"] as const)("恢复 %s 任务时只结束已中断的历史轮次，保留仍在执行的任务", async status => {
    saveRecoverySessionId("auto-1");
    vi.mocked(invoke).mockImplementation(async command => command === "desktop_recovery_status"
      ? { phase: "restored" } : command === "notification_take_pending_opens" ? [] : null);
    vi.mocked(sessionCatalog).mockResolvedValue([
      { sessionId: "auto-1", cwd: "/workspace", title: "原任务", status, currentModelId: "model-a" },
    ]);
    vi.mocked(client.agentLoadSession).mockImplementationOnce(async () => {
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "恢复的回复" }, _meta: { isReplay: true } } as never);
      return "model-a";
    });
    render(<App />);
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    expect(useSessionStore.getState().streaming).toBe(status === "working");
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("R1 重载时由持久化无进展终态纠正仍在工作的摘要", async () => {
    saveRecoverySessionId("auto-1");
    vi.mocked(invoke).mockImplementation(async command => command === "desktop_recovery_status"
      ? { phase: "restored" } : command === "notification_take_pending_opens" ? [] : null);
    vi.mocked(sessionCatalog).mockResolvedValue([
      { sessionId: "auto-1", cwd: "/workspace", title: "原任务", status: "working", currentModelId: "model-a" },
    ]);
    vi.mocked(client.agentRecoverSession).mockImplementationOnce(async () => {
      handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "turn_completed", prompt_id: "stalled",
        stop_reason: "end_turn", _meta: { isReplay: true, cancellationCategory: "action_stationarity" } });
      return { modelId: "model-a", activePromptId: null };
    });
    render(<App />);
    await waitFor(() => expect(useSessionsStore.getState().independent.find(row => row.sessionId === "auto-1")?.status).toBe("failed"));
    expect(useSessionStore.getState().streaming).toBe(false);
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("运行时接回未产生首条输出的任务，旧目录状态不会结束该轮", async () => {
    saveRecoverySessionId("auto-1");
    vi.mocked(invoke).mockImplementation(async command => command === "desktop_recovery_status"
      ? { phase: "restored" } : command === "notification_take_pending_opens" ? [] : null);
    vi.mocked(sessionCatalog).mockResolvedValue([
      { sessionId: "auto-1", cwd: "/workspace", title: "原任务", status: "stopped", currentModelId: "model-a" },
    ]);
    vi.mocked(client.agentRecoverSession).mockResolvedValueOnce({ modelId: "model-a", activePromptId: "native-live" });
    render(<App />);
    await waitFor(() => expect(useSessionStore.getState().streaming).toBe(true));
    expect(useSessionStore.getState().messages.find(message => message.promptId === "native-live")?.complete).toBe(false);
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("界面恢复后保留仍在等待确认的计划审批", async () => {
    saveRecoverySessionId("auto-1");
    const actual = await vi.importActual<typeof client>("@/lib/agent-client");
    vi.mocked(client.replayPendingAgentInteractions).mockImplementationOnce(actual.replayPendingAgentInteractions);
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === "desktop_recovery_status") return { phase: "restored" };
      if (command === "agent_list_pending_interactions") return { ...emptyInteractions, planApprovals: [stopPlan] };
      if (command === "notification_take_pending_opens") return [];
      return null;
    });
    vi.mocked(sessionCatalog).mockResolvedValue([
      { sessionId: "auto-1", cwd: "/workspace", title: "原任务", status: "awaiting_approval", currentModelId: "model-a" },
    ]);
    vi.mocked(client.agentRecoverSession).mockResolvedValueOnce({ modelId: "model-a", activePromptId: "native-live" });
    render(<App />);
    await screen.findByText("追问");
    expect(useSessionStore.getState().transcripts["auto-1"].planApprovals).toMatchObject([stopPlan]);
    expect(useSessionsStore.getState().independent.find(entry => entry.sessionId === "auto-1")?.status).toBe("awaiting_approval");
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("打开目录显示已完成的任务时接回实际仍在运行的回合", async () => {
    await start();
    act(() => useSessionsStore.getState().upsert({
      sessionId: "other", cwd: "/workspace", currentModelId: "model-a", status: "completed",
    }));
    vi.mocked(client.agentRecoverSession).mockResolvedValueOnce({ modelId: "model-a", activePromptId: "resident-turn" });
    fireEvent.click(screen.getByText("打开其他任务"));
    await waitFor(() => expect(useSessionStore.getState().messages).toMatchObject([
      { role: "assistant", promptId: "resident-turn", complete: false },
    ]));
    expect(useSessionsStore.getState().independent.find(session => session.sessionId === "other")?.status).toBe("working");
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("恢复首次回放中途失败后，重试重新加载完整历史而不保留半份缓存", async () => {
    saveRecoverySessionId("auto-1");
    vi.mocked(invoke).mockImplementation(async command => command === "desktop_recovery_status"
      ? { phase: "restored" } : command === "notification_take_pending_opens" ? [] : null);
    vi.mocked(sessionCatalog).mockResolvedValue([
      { sessionId: "auto-1", cwd: "/workspace", title: "原任务", status: "stopped", currentModelId: "model-a" },
    ]);
    const replay = (text: string) => handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "agent_message_chunk",
      content: { type: "text", text }, _meta: { isReplay: true, promptIndex: 3 } } as never);
    vi.mocked(client.agentLoadSession).mockImplementationOnce(async () => {
      replay("不完整历史"); throw new Error("历史读取中断");
    }).mockImplementationOnce(async () => { replay("完整历史"); return "model-a"; });
    render(<App />);
    await screen.findByText(/历史读取中断/);
    fireEvent.click(screen.getByRole("button", { name: "重试初始化" }));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    const texts = useSessionStore.getState().messages.flatMap(message => message.parts.flatMap(part => part.kind === "text" ? [part.text] : []));
    expect(texts).toEqual(["完整历史"]);
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("普通启动保留首页，不因上次任务记录自动加载会话", async () => {
    saveRecoverySessionId("auto-1");
    vi.mocked(invoke).mockImplementation(async command => command === "desktop_recovery_status"
      ? { phase: "ready" } : command === "notification_take_pending_opens" ? [] : null);
    await start();
    expect(client.agentLoadSession).not.toHaveBeenCalled();
    expect(useSessionsStore.getState().currentSessionId).toBeNull();
  });

  it("原任务已归档时回到首页并说明原因，不恢复已归档任务", async () => {
    saveRecoverySessionId("auto-1");
    vi.mocked(invoke).mockImplementation(async command => command === "desktop_recovery_status"
      ? { phase: "restored" } : command === "notification_take_pending_opens" ? [] : null);
    vi.mocked(sessionCatalog).mockResolvedValue([
      { sessionId: "auto-1", cwd: "/workspace", title: "已归档任务", archived: true },
    ]);
    await start();
    expect(client.agentLoadSession).not.toHaveBeenCalled();
    expect(readRecoverySessionId()).toBeNull();
    expect(screen.getByText(/原任务已删除、归档或无法访问/)).toBeVisible();
  });

  it("恢复期间用户主动导航不会被迟到的恢复结果拉回旧任务", async () => {
    saveRecoverySessionId("auto-1");
    vi.mocked(invoke).mockImplementation(async command => command === "desktop_recovery_status"
      ? { phase: "restored" } : command === "notification_take_pending_opens" ? [] : null);
    let complete!: (entries: Awaited<ReturnType<typeof sessionCatalog>>) => void;
    vi.mocked(sessionCatalog).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    render(<App />);
    await waitFor(() => expect(sessionCatalog).toHaveBeenCalled());
    fireEvent.click(screen.getByText("打开项目页"));
    await act(async () => complete([{ sessionId: "auto-1", cwd: "/workspace", title: "原任务" }]));
    await screen.findByText("执行项目任务");
    expect(client.agentLoadSession).not.toHaveBeenCalled();
    expect(useSessionsStore.getState().currentSessionId).toBeNull();
  });

  it("引擎异常退出后自动重建并加载原会话，不重新发送任务", async () => {
    await start(); created("model-a");
    act(() => {
      useSessionsStore.getState().setCurrent("auto-1");
      useSessionStore.getState().setSession("auto-1");
    });
    vi.mocked(sessionCatalog).mockResolvedValue([...useSessionsStore.getState().independent]);
    act(() => handlers.onAgentDied?.({ reason: "isolated automatic recovery" }));
    await screen.findByRole("button", { name: "停止自动恢复" });
    await waitFor(() => expect(client.agentInit).toHaveBeenCalledTimes(2), { timeout: 5000 });
    await waitFor(() => expect(client.agentLoadSession).toHaveBeenCalledWith("auto-1", "/workspace"));
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(useSessionsStore.getState().currentSessionId).toBe("auto-1");
  });

  it("用户可以停止自动恢复，停止后不会在后台再次初始化", async () => {
    await start();
    vi.useFakeTimers();
    try {
      await act(async () => handlers.onAgentDied?.({ reason: "stopped recovery" }));
      fireEvent.click(screen.getByRole("button", { name: "停止自动恢复" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(client.agentInit).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "重试初始化" })).toBeVisible();
    } finally { vi.useRealTimers(); }
  });

  it("崩溃恢复先加载当前会话，加载完成后才允许继续发送", async () => {
    await start();
    created("model-a");
    fireEvent.click(screen.getByText("打开自动化"));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    let finishLoad!: (model: string) => void;
    vi.mocked(client.agentLoadSession).mockImplementationOnce(() => new Promise((resolve) => { finishLoad = resolve; }));
    vi.mocked(sessionCatalog).mockResolvedValue([...useSessionsStore.getState().independent]);
    act(() => handlers.onAgentDied?.({ reason: "isolated crash" }));
    fireEvent.click(await screen.findByRole("button", { name: "重试初始化" }));
    await waitFor(() => expect(client.agentLoadSession).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("追问")).toBeNull();
    await act(async () => finishLoad("model-a"));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    fireEvent.click(screen.getByText("追问"));
    expect(client.agentSend).toHaveBeenCalledWith("auto-1", "继续解释", [], "继续解释", expect.any(String));
  });

  it("引擎退出会释放加载中的历史，迟到的旧回执不能覆盖恢复后的会话", async () => {
    const realClient = await vi.importActual<typeof client>("@/lib/agent-client");
    vi.mocked(client.agentRecoverSession).mockImplementation(realClient.agentRecoverSession);
    const native = vi.mocked(invoke).getMockImplementation()!;
    let settleOld!: (receipt: { modelId: string; activePromptId: string }) => void;
    let loads = 0;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command !== "agent_recover_session") return native(command, args);
      if (++loads === 1) return new Promise(resolve => { settleOld = resolve as typeof settleOld; });
      return { modelId: "model-b", activePromptId: null };
    });
    await start();
    created("model-a");
    fireEvent.click(screen.getByText("打开自动化"));
    await waitFor(() => expect(loads).toBe(1));
    vi.mocked(sessionCatalog).mockImplementation(async () => [...useSessionsStore.getState().independent]);
    act(() => handlers.onAgentDied?.({ reason: "isolated crash during history load" }));
    fireEvent.click(await screen.findByRole("button", { name: "重试初始化" }));
    await waitFor(() => expect(loads).toBe(2));
    await waitFor(() => {
      expect(screen.getByText("追问")).toBeEnabled();
      expect(screen.getByTestId("model")).toHaveTextContent("model-b");
    });
    await act(async () => settleOld({ modelId: "model-a", activePromptId: "stale-turn" }));
    expect(screen.getByTestId("model")).toHaveTextContent("model-b");
    expect(screen.getByText("追问")).toBeEnabled();
    expect(useSessionStore.getState().transcripts["auto-1"]?.streamingMessageId).toBeFalsy();
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("会话恢复失败后保留上下文，并能再次重试恢复", async () => {
    await start(); created("model-a");
    fireEvent.click(screen.getByText("打开自动化"));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    vi.mocked(sessionCatalog).mockResolvedValue([...useSessionsStore.getState().independent]);
    vi.mocked(client.agentLoadSession).mockRejectedValueOnce(new Error("会话读取暂时失败"));
    act(() => handlers.onAgentDied?.({ reason: "isolated crash" }));
    fireEvent.click(await screen.findByRole("button", { name: "重试初始化" }));
    await screen.findByText(/会话读取暂时失败/);
    expect(useSessionsStore.getState().currentSessionId).toBe("auto-1");
    fireEvent.click(screen.getByRole("button", { name: "重试初始化" }));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    expect(client.agentLoadSession).toHaveBeenCalledTimes(3);
  });

  it("定时任务运行事件不会把用户已暂停的会话改回运行中", async () => {
    await start();
    act(() => useSessionsStore.getState().upsert({
      sessionId: "auto-1",
      cwd: "/workspace",
      title: "已暂停任务",
      status: "paused",
    }));
    created("model-a");
    expect(useSessionsStore.getState().independent[0]).toMatchObject({
      sessionId: "auto-1",
      status: "paused",
      currentModelId: "model-a",
    });
  });

  it("自动化事件保存本次实际模型，打开后可以追问，不改用当前默认模型", async () => {
    await start();
    created("model-a");
    expect(useSessionsStore.getState().independent[0].currentModelId).toBe("model-a");
    fireEvent.click(screen.getByText("打开自动化"));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    expect(screen.getByTestId("model")).toHaveTextContent("model-a");
    expect(useSessionStore.getState().error).toBeNull();
    fireEvent.click(screen.getByText("追问"));
    expect(client.agentSend).toHaveBeenCalledWith("auto-1", "继续解释", [], "继续解释", expect.any(String));
  });

  it("旧事件缺少模型时，加载响应补齐；加载期间不误报未配置", async () => {
    let complete!: (id: string) => void;
    vi.mocked(client.agentLoadSession).mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
    await start();
    created();
    fireEvent.click(screen.getByText("打开自动化"));
    expect(await screen.findByRole("status")).toHaveTextContent("正在恢复会话");
    expect(screen.getByText("追问")).toBeDisabled();
    expect(useSessionStore.getState().error).toBeNull();
    await act(async () => complete("model-a"));
    expect(screen.getByText("追问")).toBeEnabled();
    expect(useSessionsStore.getState().independent[0].currentModelId).toBe("model-a");
  });

  it("重启后从持久化列表打开，运行时模型优先于陈旧摘要", async () => {
    vi.mocked(sessionCatalog).mockResolvedValueOnce([{ sessionId: "auto-1", cwd: "/workspace", title: "历史自动化", currentModelId: "model-b" }]);
    await start();
    fireEvent.click(screen.getByText("打开自动化"));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    expect(screen.getByTestId("model")).toHaveTextContent("model-a");
  });

  it.each([true, false])("打开带斜杠草稿的任务，目录缺失=%s，按实际绑定加载目录和同步设置", async (missing) => {
    chatViewHarness.actual = actualChatView;
    const actual = await vi.importActual<typeof client>("@/lib/agent-client");
    const id = "other";
    const cwd = "/workspace/Tasks/01900000-0000-7000-8000-000000000000";
    let loaded = !missing;
    const permission = { sessionId: id, permissionMode: "ask", configuredPermissionMode: "ask",
      autoModeAvailable: true, alwaysApproveAvailable: true, locked: false, modeRevision: 1 };
    vi.mocked(sessionCatalog).mockResolvedValue([{ sessionId: id, cwd, title: "历史任务", currentModelId: "model-a" }]);
    vi.mocked(client.agentRecoverSession).mockImplementation(actual.agentRecoverSession);
    vi.mocked(client.agentSend).mockImplementation(actual.agentSend);
    const native = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "agent_recover_session") {
        if ((args as { forSend?: boolean }).forSend) loaded = true;
        return { modelId: "model-a", historyOnly: !loaded };
      }
      if (command === "agent_session_workspace_status") return loaded
        ? { cwd, status: "ready", loaded } : { cwd, status: "missing", loaded, recoverable: true };
      if (command === "permission_mode_get") return permission;
      if (command === "permission_mode_set") return { ...permission, permissionMode: "auto",
        configuredPermissionMode: "auto", runtimeSynced: true, runtimeSyncState: "synced", modeRevision: 2 };
      if (command === "agent_set_knowledge_sources") return { personalSelected: true, personalAttached: true,
        organizationSelected: false, organizationAttached: false };
      if (["commands_list", "agents_list", "skills_list", "mcp_list", "tasks_list"].includes(command)) return [];
      return native(command, args);
    });
    usePermissionModeStore.getState().clearSession(id);
    useKnowledgeStore.setState({ sessionSources: {}, sessionOrganizationScopeIds: {} });
    await start();
    vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } });
    act(() => useSessionsStore.getState().setDraft(id, "/"));
    fireEvent.click(screen.getByText("打开其他任务"));
    const input = await screen.findByRole("textbox", { name: "输入问题或任务" });
    // 恢复期间“发送”也可点击以显示等待提示，需等目录检查完成后再核对命令绑定。
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("commands_list", {
      sessionId: missing ? null : id, cwd: missing ? null : cwd,
    }));
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    if (missing) {
      expect(invoke).not.toHaveBeenCalledWith("commands_list", expect.objectContaining({ sessionId: id }));
      expect(invoke).not.toHaveBeenCalledWith("agent_session_info", expect.anything());
    }
    fireEvent.change(input, { target: { value: "继续处理" } });
    act(() => useKnowledgeStore.getState().setSourceCount(1));
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    for (const command of ["agents_list", "skills_list"]) {
      expect(invoke).toHaveBeenCalledWith(command, { cwd: missing ? null : cwd });
    }
    fireEvent.click(screen.getByRole("menuitem", { name: "知识来源" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /个人知识库/ }));
    fireEvent.mouseDown(document.body);
    fireEvent.click(screen.getByRole("button", { name: "请求批准" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /帮我批准/ }));
    await screen.findByRole("button", { name: "帮我批准" });
    expect(useKnowledgeStore.getState().sessionSources[id]).toEqual(["personal"]);
    const requests = (name: string) => vi.mocked(invoke).mock.calls.filter(([command]) => command === name);
    for (const name of ["agent_set_knowledge_sources", "permission_mode_set"]) {
      expect(requests(name)).toHaveLength(missing ? 0 : 1);
    }
    expect(client.agentRecoverSession).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(requests("agent_send")).toHaveLength(1));
    expect(client.agentRecoverSession).toHaveBeenCalledTimes(missing ? 2 : 1);
    expect(requests("permission_mode_set")).toHaveLength(1);
    expect(requests("agent_set_knowledge_sources")).toHaveLength(1);
    expect(requests("agent_session_info").length).toBeGreaterThan(0);
    expect(usePermissionModeStore.getState().pending[id]).toBeUndefined();
    act(() => {
      useKnowledgeStore.getState().forgetSession(id);
      useKnowledgeStore.getState().setSourceCount(0);
      usePermissionModeStore.getState().clearSession(id);
    });
  });

  it("目录缺失时显示持久历史，发送失败保留草稿，重试在同一会话发送一次", async () => {
    chatViewHarness.actual = actualChatView;
    const actual = await vi.importActual<typeof client>("@/lib/agent-client");
    vi.mocked(client.agentRecoverSession).mockImplementation(actual.agentRecoverSession);
    const id = "other";
    const cwd = "/workspace/Tasks/01900000-0000-7000-8000-000000000000";
    vi.mocked(sessionCatalog).mockResolvedValue([{ sessionId: id, cwd, title: "旧任务", currentModelId: "model-a" }]);
    let loaded = false;
    let attempts = 0;
    let finishRecovery!: () => void;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "agent_session_workspace_status") {
        return loaded ? { cwd, status: "ready", loaded } : { cwd, status: "missing", loaded, recoverable: true };
      }
      if (command === "agent_recover_session") {
        if ((args as { forSend?: boolean }).forSend) {
          if (++attempts === 1) throw new Error("目录暂时不可写");
          return new Promise(resolve => {
            finishRecovery = () => { loaded = true; resolve({ modelId: "model-a" }); };
          });
        }
        handlers.onUpdate?.({ __sessionId: id, sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "磁盘上的旧消息" }, _meta: { promptId: "old", isReplay: true } });
        return { modelId: "model-a", historyOnly: true };
      }
      if (command === "knowledge_traces_load" && !loaded) throw new Error("当前会话尚未建立可信工作区绑定");
      return null;
    });

    await start();
    vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } });
    fireEvent.click(screen.getByText("打开其他任务"));
    expect(await screen.findByText("磁盘上的旧消息")).toBeVisible();
    expect(client.agentRecoverSession).toHaveBeenCalledExactlyOnceWith(id, cwd);
    const input = screen.getByRole("textbox", { name: "输入问题或任务" });
    const send = screen.getByRole("button", { name: "发送" });
    fireEvent.change(input, { target: { value: "继续原任务" } });
    await waitFor(() => expect(send).toBeEnabled());
    expect(invoke).not.toHaveBeenCalledWith("knowledge_traces_load", expect.anything());
    expect(screen.queryByText(/历史知识来源|工作目录可能已被重命名或删除/)).toBeNull();
    fireEvent.click(send);
    expect(await screen.findByText(/恢复工作目录失败，消息未发送.*目录暂时不可写/)).toBeVisible();
    expect(useSessionStore.getState().error).toBeNull();
    expect(input).toHaveValue("继续原任务");
    expect(client.agentSend).not.toHaveBeenCalled();

    fireEvent.click(send);
    await waitFor(() => expect(finishRecovery).toBeTypeOf("function"));
    fireEvent.click(send);
    expect(client.agentRecoverSession).toHaveBeenCalledTimes(3);
    expect(client.agentRecoverSession).toHaveBeenLastCalledWith(id, cwd, true);
    await act(async () => finishRecovery());
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledExactlyOnceWith(id, "继续原任务", [], "继续原任务", expect.any(String)));
    expect(invoke).toHaveBeenCalledWith("knowledge_traces_load", { sessionId: id, cursor: null });
    expect(client.agentNewSession).not.toHaveBeenCalled();
  });

  it.each([false, true])("恢复后权限未确认前不发送，期间切换任务=%s", async switchAway => {
    const id = "other";
    const cwd = "/workspace/Tasks/01900000-0000-7000-8000-000000000000";
    vi.mocked(sessionCatalog).mockResolvedValue([
      { sessionId: id, title: "旧任务", cwd, currentModelId: "model-a" },
      { sessionId: "auto-1", title: "其他任务", cwd: "/workspace", currentModelId: "model-b" },
    ]);
    let resume!: () => void;
    vi.mocked(client.agentRecoverSession)
      .mockResolvedValueOnce({ modelId: "model-a", historyOnly: true })
      .mockImplementationOnce(() => new Promise(resolve => { resume = () => resolve({ modelId: "model-a" }); }));
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === "agent_session_workspace_status") return { cwd, status: "missing", loaded: false, recoverable: true };
      if (command === "permission_mode_set") throw new Error("任务权限已变化，请重新确认");
      return null;
    });
    await start();
    fireEvent.click(screen.getByText("打开其他任务"));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    usePermissionModeStore.getState().setPending(id, { mode: "ask", confirmed: false, expectedRevision: 1 });
    fireEvent.click(screen.getByText("追问"));
    await waitFor(() => expect(resume).toBeTypeOf("function"));
    if (switchAway) {
      fireEvent.click(screen.getByText("打开自动化"));
      await waitFor(() => expect(useSessionStore.getState().sessionId).toBe("auto-1"));
    }
    await act(async () => resume());
    if (switchAway) {
      expect(invoke).not.toHaveBeenCalledWith("permission_mode_set", expect.anything());
    } else {
      expect(await screen.findByText(/同步任务权限失败，消息未发送/)).toBeVisible();
    }
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(usePermissionModeStore.getState().pending[id]?.mode).toBe("ask");
    usePermissionModeStore.getState().clearSession(id);
  });

  it("没有可用旧模型的离线会话可先选模型，发送时才恢复运行", async () => {
    const id = "other";
    const cwd = "/workspace/Tasks/01900000-0000-7000-8000-000000000000";
    vi.mocked(sessionCatalog).mockResolvedValue([{ sessionId: id, cwd, title: "旧任务" }]);
    vi.mocked(client.agentRecoverSession)
      .mockResolvedValueOnce({ modelId: null, historyOnly: true })
      .mockResolvedValueOnce({ modelId: null });
    vi.mocked(invoke).mockImplementation(async command => command === "agent_session_workspace_status"
      ? { cwd, status: "missing", recoverable: true, loaded: false }
      : null);
    await start();
    fireEvent.click(screen.getByText("打开其他任务"));
    await waitFor(() => expect(screen.queryByText("正在恢复会话…")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "切换模型" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "切换模型" }));
    expect(client.agentSetModel).not.toHaveBeenCalled();
    expect(client.agentRecoverSession).toHaveBeenCalledExactlyOnceWith(id, cwd);

    fireEvent.click(screen.getByRole("button", { name: "追问" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledOnce());
    expect(client.agentRecoverSession).toHaveBeenLastCalledWith(id, cwd, true);
    expect(client.agentSetModel).toHaveBeenCalledExactlyOnceWith(id, "model-b");
    expect(vi.mocked(client.agentSetModel).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(client.agentSend).mock.invocationCallOrder[0]);
  });

  it("自选目录丢失时保留旧聊天，在选定的新目录打开关联会话", async () => {
    chatViewHarness.actual = actualChatView;
    const id = "other";
    const cwd = "/user-selected";
    const destination = "/new-project";
    const fork = { sessionId: "continued", cwd: destination, title: "接续对话", parentSessionId: id, currentModelId: "model-a" };
    vi.mocked(sessionCatalog).mockResolvedValue([{ sessionId: id, cwd, title: "旧任务", currentModelId: "model-a" }]);
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "agent_session_workspace_status") {
        return (args as { sessionId: string }).sessionId === id
          ? { cwd, status: "missing", loaded: false }
          : { cwd: destination, status: "ready", loaded: true };
      }
      if (command === "filesystem_pick_directory") return destination;
      if (command === "session_continue_in_workspace") return fork;
      return null;
    });
    vi.mocked(client.agentRecoverSession).mockImplementationOnce(async () => {
      handlers.onUpdate?.({ __sessionId: id, sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "自选目录的旧聊天" }, _meta: { promptId: "old", isReplay: true } });
      return { modelId: "model-a", historyOnly: true };
    });
    await start();
    vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } });
    fireEvent.click(screen.getByText("打开其他任务"));
    expect(await screen.findByText("自选目录的旧聊天")).toBeVisible();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();

    const expand = screen.queryByRole("button", { name: "展开工作区" });
    if (expand) fireEvent.click(expand);
    const panel = await screen.findByRole("complementary", { name: "工作区面板" });
    fireEvent.click(within(panel).getByRole("button", { name: "新标签页" }));
    const files = within(panel).queryByRole("button", { name: "任务文件" });
    if (!files) fireEvent.click(within(panel).getByText("更多工具"));
    fireEvent.click(files ?? within(panel).getByRole("button", { name: "任务文件" }));
    fireEvent.click(await screen.findByRole("button", { name: "在新目录继续" }));
    await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("continued"));
    expect(invoke).toHaveBeenCalledWith("session_continue_in_workspace", {
      sessionId: id, cwd, destination, requestId: expect.any(String),
    });
    expect(useSessionsStore.getState().independent.find(entry => entry.sessionId === id)?.cwd).toBe(cwd);
  });

  it.each(["慢读取", "读取失败"])("历史引用%s时可先写草稿，并在恢复后用会话模型发送", async traceOutcome => {
    chatViewHarness.actual = actualChatView;
    const actual = await vi.importActual<typeof client>("@/lib/agent-client");
    vi.mocked(client.agentLoadSession).mockImplementationOnce(actual.agentLoadSession);
    vi.mocked(client.agentSend).mockImplementationOnce(actual.agentSend);
    useKnowledgeStore.setState({ defaultSources: [], sessionSources: {}, turnTraces: {}, traceLoadErrors: {} });
    let finishLoad!: (model: string) => void;
    let finishTraces!: (page: unknown) => void;
    let rejectTraces!: (error: Error) => void;
    let loaded = false;
    vi.mocked(invoke).mockImplementation(async command => {
      switch (command) {
        case "notification_take_pending_opens": return [];
        case "agent_recover_session": return new Promise(resolve => {
          finishLoad = model => { loaded = true; resolve({ modelId: model }); };
        });
        case "agent_session_workspace_status": return { cwd: "/workspace", status: "ready", loaded };
        case "knowledge_traces_load": return new Promise((resolve, reject) => { finishTraces = resolve; rejectTraces = reject; });
        case "agent_set_knowledge_sources": return { personalSelected: false, personalAttached: false, organizationSelected: false, organizationAttached: false };
        default: return null;
      }
    });
    await start();
    vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } });
    const scheduled = traceOutcome === "读取失败";
    const id = scheduled ? "auto-1" : "other";
    if (scheduled) {
      created("model-a");
      fireEvent.click(screen.getByText("打开自动化"));
    } else {
      act(() => useSessionsStore.getState().upsert({ sessionId: id, cwd: "/workspace", title: "旧任务", currentModelId: "model-a", status: "completed" }));
      fireEvent.click(screen.getByRole("button", { name: "搜索任务" }));
      const search = await screen.findByRole("dialog", { name: "搜索会话" });
      fireEvent.click(within(search).getByRole("button", { name: /旧任务/ }));
      // The search dialog stays open until replay succeeds. Dismiss it to
      // edit the draft while the native replay is still pending.
      const enterSession = await within(search).findByRole("button", { name: "关闭搜索并进入会话" });
      expect(within(search).getByRole("status")).toHaveTextContent("可关闭搜索，先写草稿");
      fireEvent.click(enterSession);
    }

    const input = await screen.findByRole("textbox", { name: "输入问题或任务" });
    expect(screen.queryByRole("dialog", { name: "搜索会话" })).not.toBeInTheDocument();
    const waitHint = "正在恢复会话，请稍候再发送";
    expect(screen.queryByText(/正在恢复会话/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "模型 A" })).toBeDisabled();
    expect(input).toBeEnabled();
    act(() => handlers.onUpdate?.({ __sessionId: id, sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "历史消息已显示" }, _meta: { promptId: "old", isReplay: true } }));
    expect(screen.getByText("历史消息已显示")).toBeVisible();
    fireEvent.change(input, { target: { value: "停止" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText(waitHint)).toBeVisible();
    expect(input).toHaveValue("停止");
    fireEvent.change(input, { target: { value: "继续解释" } });
    const send = screen.getByRole("button", { name: "发送" });
    expect(send).toBeEnabled();
    fireEvent.click(send);
    expect(useSessionsStore.getState().drafts[id]).toBe("继续解释");
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("agent_cancel", expect.anything());

    await waitFor(() => expect(finishLoad).toBeTypeOf("function"));
    expect(invoke).not.toHaveBeenCalledWith("agent_session_workspace_status", expect.anything());
    expect(screen.queryByText("此对话尚未连接，请重新连接工作目录")).toBeNull();
    await act(async () => finishLoad("model-a"));
    expect(invoke).toHaveBeenCalledWith("agent_recover_session", { sessionId: id, cwd: "/workspace" });
    expect(invoke).toHaveBeenCalledWith("knowledge_traces_load", { sessionId: id, cursor: null });
    if (scheduled) {
      await act(async () => rejectTraces(new Error("引用磁盘读取失败")));
      const notice = screen.getByText("历史知识来源加载失败，不影响继续对话");
      expect(notice.closest(".toast")).toHaveAttribute("role", "status");
      expect(screen.queryByText(/引用磁盘读取失败/)).toBeNull();
      expect(screen.queryByRole("button", { name: "重试恢复知识来源" })).toBeNull();
      expect(useKnowledgeStore.getState().traceLoadErrors[id]).toBeUndefined();
    }
    await waitFor(() => expect(send).toBeEnabled());
    expect(invoke).toHaveBeenCalledWith("agent_session_workspace_status", { sessionId: id, cwd: "/workspace" });
    expect(screen.queryByText("此对话尚未连接，请重新连接工作目录")).toBeNull();
    expect(screen.getByRole("button", { name: "模型 A" })).toBeEnabled();
    expect(input).toHaveValue("继续解释");
    fireEvent.click(send);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_send", expect.objectContaining({ sessionId: id, text: "继续解释" })));
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "agent_send")).toHaveLength(1);
    expect(client.agentSetModel).not.toHaveBeenCalled();
    if (!scheduled) await act(async () => finishTraces({ traces: {}, nextCursor: null }));
  }, 15_000);

  it("后台引用尚未读取完成时，重开会话仍显示切换后的实际模型", async () => {
    const actual = await vi.importActual<typeof client>("@/lib/agent-client");
    vi.mocked(client.agentLoadSession).mockImplementationOnce(actual.agentLoadSession).mockImplementationOnce(actual.agentLoadSession);
    let runtimeModel = "model-a";
    let finishTraces: ((page: unknown) => void) | undefined;
    vi.mocked(client.agentSetModel).mockImplementationOnce(async (_sessionId, model) => { runtimeModel = model; });
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === "agent_recover_session") return { modelId: runtimeModel };
      if (command === "knowledge_traces_load") return new Promise(resolve => { finishTraces = resolve; });
      return command === "notification_take_pending_opens" ? [] : null;
    });
    await start();
    vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } });
    act(() => useSessionsStore.getState().upsert({ sessionId: "other", cwd: "/workspace", currentModelId: "model-a" }));
    try {
      fireEvent.click(screen.getByText("打开其他任务"));
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("knowledge_traces_load", { sessionId: "other", cursor: null }));
      fireEvent.click(screen.getByRole("button", { name: "切换模型" }));
      await waitFor(() => expect(screen.getByTestId("model")).toHaveTextContent("model-b"));
      fireEvent.click(screen.getByText("打开项目页"));
      await screen.findByText("执行项目任务");
      fireEvent.click(screen.getByText("打开其他任务"));
      await waitFor(() => expect(screen.getByRole("button", { name: "追问" })).toBeEnabled());
      expect(screen.getByTestId("model")).toHaveTextContent("model-b");
      expect(useSessionsStore.getState().independent.find(session => session.sessionId === "other")?.currentModelId).toBe("model-b");
    } finally {
      await act(async () => finishTraces?.({ traces: {}, nextCursor: null }));
    }
  });

  it("新电脑可查看导入记录并进入模型设置，配置后恢复同一会话并保留草稿", async () => {
    chatViewHarness.actual = actualChatView;
    vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } });
    const native = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (command, args) => command === "agent_session_workspace_status"
      ? { cwd: "/workspace/Tasks/other", status: "ready", loaded: vi.mocked(client.agentLoadSession).mock.calls.length > 1 }
      : native(command, args));
    await openImportedTaskWithoutModels();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_session_workspace_status", { sessionId: "other", cwd: "/workspace/Tasks/other" }));
    expect(screen.queryByText("此对话尚未连接，请重新连接工作目录")).toBeNull();
    expect(screen.queryByText(/会话恢复失败|凭证同步尚未完成|重试恢复会话/)).toBeNull();
    const input = screen.getByRole("textbox", { name: "输入问题或任务" });
    fireEvent.change(input, { target: { value: "继续上次的任务" } });
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "打开模型设置" }));
    const close = await screen.findByRole("button", { name: "关闭设置" });
    expect(await screen.findByRole("button", { name: "添加模型" })).toBeVisible();
    fireEvent.click(close);
    await act(async () => handlers.onModelsUpdate?.({}));
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "模型 A" })).toBeEnabled();
    expect(client.agentLoadSession).toHaveBeenCalledTimes(2);
    expect(client.agentLoadSession).toHaveBeenLastCalledWith("other", "/workspace/Tasks/other");
    expect(input).toHaveValue("继续上次的任务");
    expect(client.agentSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledWith("other", "继续上次的任务", [], "继续上次的任务", expect.any(String)));
  });

  it("知识工具列表变化会清除缓存，确认断开后才提示", async () => {
    const sessionId = "knowledge-reconfigure";
    const notice = "个人知识连接已中断，下次发送前将自动重连";
    const native = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (command, args) => command === "agent_set_knowledge_sources"
      ? { personalSelected: true, personalAttached: true, organizationSelected: false, organizationAttached: false }
      : native(command, args));
    await start();
    act(() => useKnowledgeStore.getState().setSessionSources(sessionId, ["personal"]));
    await client.agentSetKnowledgeSources(sessionId, ["personal"]);
    const event = { sessionId, name: client.KNOWLEDGE_MCP_SERVER_NAME, source: "local" };
    act(() => handlers.onMcpStatus?.({ ...event, status: "ready", reason: "config_changed" }));
    expect(screen.queryByText(notice)).toBeNull();
    expect(client.invalidateAgentKnowledgeSourceSync(sessionId)).toBe(false);

    await client.agentSetKnowledgeSources(sessionId, ["personal"]);
    act(() => handlers.onMcpStatus?.({ ...event, status: "unavailable", reason: "transport_closed" }));
    expect(await screen.findByText(notice)).toBeVisible();
  });

  it("模型配置完成时不抢回已离开的导入会话", async () => {
    await openImportedTaskWithoutModels();
    fireEvent.click(screen.getByText("打开项目页"));
    await screen.findByText("执行项目任务");
    await act(async () => handlers.onModelsUpdate?.({}));
    expect(client.agentLoadSession).toHaveBeenCalledTimes(1);
    expect(screen.getByText("执行项目任务")).toBeVisible();
  });

  it("模型目录就绪后仍缺凭证时保留重试，避免循环恢复", async () => {
    await openImportedTaskWithoutModels();
    vi.mocked(client.agentLoadSession).mockRejectedValueOnce(new Error(missingAuth));
    await act(async () => handlers.onModelsUpdate?.({}));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("会话恢复失败"));
    expect(client.agentLoadSession).toHaveBeenCalledTimes(2);
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("已有摘要模型的会话恢复失败后保留草稿，重试成功前不能发送", async () => {
    chatViewHarness.actual = actualChatView;
    let failLoad!: (error: Error) => void;
    vi.mocked(client.agentLoadSession).mockImplementationOnce(() => new Promise((_, reject) => { failLoad = reject; }));
    await start();
    act(() => useSessionsStore.getState().upsert({ sessionId: "other", cwd: "/workspace", currentModelId: "model-a" }));
    fireEvent.click(screen.getByText("打开其他任务"));
    const input = await screen.findByRole("textbox", { name: "输入问题或任务" });
    fireEvent.change(input, { target: { value: "保留此草稿" } });
    await waitFor(() => expect(failLoad).toBeTypeOf("function"));
    await act(async () => failLoad(new Error("运行时恢复失败")));
    expect(screen.getByText("运行时恢复失败")).toBeVisible();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(input).toBeEnabled();
    expect(input).toHaveValue("保留此草稿");
    fireEvent.click(screen.getByRole("button", { name: "重试恢复会话" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    expect(input).toHaveValue("保留此草稿");
    expect(client.agentLoadSession).toHaveBeenCalledTimes(2);
  });

  it("兼容未返回模型的加载响应，保留创建事件的确定模型", async () => {
    vi.mocked(client.agentLoadSession).mockResolvedValue(null);
    await start();
    created("model-a");
    fireEvent.click(screen.getByText("打开自动化"));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    expect(screen.getByTestId("model")).toHaveTextContent("model-a");
  });

  it("没有任何权威模型信息时不猜默认模型，并允许用户恢复", async () => {
    vi.mocked(client.agentLoadSession).mockResolvedValue(null);
    await start();
    created();
    fireEvent.click(screen.getByText("打开自动化"));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("未能获取此会话的模型信息"));
    expect(screen.getByText("追问")).toBeDisabled();
    expect(useSessionStore.getState().error).toBeNull();
    fireEvent.click(screen.getByText("切换模型"));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
  });

  it("快速切换会话，迟到的加载响应不覆盖新会话模型", async () => {
    let complete!: (id: string) => void;
    vi.mocked(client.agentLoadSession).mockImplementation((id) => id === "auto-1" ? new Promise((resolve) => { complete = resolve; }) : Promise.resolve("model-b"));
    await start();
    created();
    act(() => useSessionsStore.getState().upsert({ sessionId: "other", cwd: "/workspace", currentModelId: "model-b" }));
    fireEvent.click(screen.getByText("打开自动化"));
    // Group ownership is resolved before loading. Establish the in-flight
    // load explicitly so this still tests a late model response, not a task
    // selection superseded before it ever reaches the Runtime.
    await waitFor(() => expect(client.agentLoadSession).toHaveBeenCalledWith("auto-1", "/workspace"));
    fireEvent.click(screen.getByText("打开其他任务"));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    await act(async () => complete("model-a"));
    expect(screen.getByTestId("model")).toHaveTextContent("model-b");
    expect(screen.getByText("追问")).toBeEnabled();
  });

  it("模型确实不可用时只显示恢复提示，选择有效模型后恢复追问", async () => {
    vi.mocked(client.agentLoadSession).mockResolvedValue("removed-model");
    await start();
    created("removed-model");
    fireEvent.click(screen.getByText("打开自动化"));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("removed-model"));
    expect(screen.getByText("追问")).toBeDisabled();
    fireEvent.click(screen.getByText("切换模型"));
    await waitFor(() => expect(screen.getByText("追问")).toBeEnabled());
    // A duplicate creation event must not undo a subsequent user model switch.
    created("model-a");
    expect(screen.getByTestId("model")).toHaveTextContent("model-b");
  });

  it("项目任务将用户指定的模型原样传入新会话并留存执行凭证", async () => {
    useProjectsStore.setState({
      projects: [{
        id: "project-1",
        name: "测试项目",
        cwd: "/workspace",
        defaultModelId: "model-b",
        createdAt: new Date().toISOString(),
        connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [], conversations: [],
      }],
    });
    await start();
    fireEvent.click(screen.getByText("打开项目页"));
    fireEvent.click(await screen.findByRole("button", { name: "执行项目任务" }));

    await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledWith("/workspace", "model-a", undefined, "ask", undefined, "project-1"));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledWith(
      "project-session",
      expect.stringContaining("执行项目任务"),
      [],
      "执行项目任务",
      expect.any(String),
    ));
    await waitFor(() => expect(useProjectsStore.getState().projects[0].conversations[0]).toMatchObject({
      sessionId: "project-session",
      modelId: "model-a",
    }));
    expect(useSessionsStore.getState().independent).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: "project-session", currentModelId: "model-a" }),
    ]));
  });

  it("点击系统通知打开关联任务，并把通知标记为已读", async () => {
    let onNotificationOpen: (() => void) | undefined;
    let pending: Array<{ id: string; sessionId: string }> = [];
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === "notification://opened") onNotificationOpen = () => handler({} as never);
      return () => {};
    });
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "notification_take_pending_opens") {
        const opens = pending;
        pending = [];
        return opens;
      }
      return null;
    });
    await start();
    act(() => useSessionsStore.getState().upsert({ sessionId: "auto-1", cwd: "/workspace", title: "日报" }));
    expect(onNotificationOpen).toBeDefined();
    pending = [{ id: "42", sessionId: "auto-1" }];
    await act(async () => onNotificationOpen?.());
    await waitFor(() => expect(client.agentLoadSession).toHaveBeenCalledWith("auto-1", "/workspace"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("notification_mark_read", { id: 42 }));
  });

  it("通知历史已清空时，系统通知仍打开准确的定时任务运行", async () => {
    let onNotificationOpen: (() => void) | undefined;
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === "notification://opened") onNotificationOpen = () => handler({} as never);
      return () => {};
    });
    let pending: Array<{ id: string; sessionId: string; automationId: string; automationRecordId: string }> = [];
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === "notification_list") return [];
      if (command !== "notification_take_pending_opens") return null;
      const opens = pending;
      pending = [];
      return opens;
    });
    await start();
    pending = [{ id: "42", sessionId: "reused-session", automationId: "automation-1", automationRecordId: "run-7" }];
    await act(async () => onNotificationOpen?.());
    const navigation = await screen.findByTestId("automation-navigation");
    expect(JSON.parse(navigation.textContent!)).toMatchObject({
      kind: "task", automationId: "automation-1", recordId: "run-7",
    });
    expect(invoke).not.toHaveBeenCalledWith("notification_list");
    expect(invoke).not.toHaveBeenCalledWith("notification_mark_read", expect.anything());
    expect(client.agentLoadSession).not.toHaveBeenCalled();
  });
});


describe("队列发送与原生接收确认", () => {
  function moveToProject() {
    useProjectsStore.setState({ projects: [{
      id: "project-1", name: "测试项目", instructions: "PROJECT_CONTRACT",
      createdAt: "2026-11-09", connectors: [], experts: [], skills: [], plans: [],
      tasks: [], assets: [], members: [],
      conversations: [{ sessionId: "auto-1", title: "原任务", createdAt: "2026-11-09", pendingProjectContext: true }],
    }] });
  }

  it.each(["stop", "reject", "reject-queued", "reject-quota", "reject-document", "public", "durable", "retry", "removed"])("F05 检索中的原消息被立即发送替换后不再提交：%s", async outcome => {
    const retry = outcome === "retry" || outcome === "removed";
    if (retry) chatViewHarness.actual = (await vi.importActual<typeof import("../ChatView")>("../ChatView")).ChatView;
    const real = await vi.importActual<typeof client>("@/lib/agent-client");
    const { registerKbProvider, unregisterKbProvider } = await import("@/lib/knowledge-base");
    const knowledge = useKnowledgeStore.getState();
    const id = "auto-1";
    const documentEdit = { sessionId: id, path: "/workspace/a.docx", title: "a.docx", revision: 3, selectedText: "原文" };
    const queue = () => useMessageQueueStore.getState().getQueue(id);
    const native = vi.mocked(invoke).getMockImplementation()!;
    let releaseSearch: (() => void) | undefined;
    let finishReplacement: (() => void) | undefined;
    vi.mocked(client.agentSend).mockImplementation(real.agentSend);
    vi.mocked(client.agentSendNow).mockImplementation(real.agentSendNow);
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "rewind_points") return [];
      if (command === "agent_session_workspace_status") return { cwd: "/workspace", status: "ready", loaded: true };
      if (command === "personal_knowledge_allowed") return true;
      if (command === "agent_set_knowledge_sources") return {
        personalSelected: true, personalAttached: true, organizationSelected: false, organizationAttached: false,
      };
      if (command === "personal_knowledge_search") return new Promise(resolve => {
        releaseSearch = () => resolve({ items: [], retrievalMode: "hybrid", index: {
          state: "ready", fileCount: 1, chunkCount: 1, embeddedChunkCount: 1, pendingEmbeddingCount: 0,
          embeddingModel: "mock", rerankModel: "mock",
        } });
      });
      if (command === "agent_send" && (args as { sendNow: boolean }).sendNow) {
        if (outcome === "public" || outcome === "durable") {
          const promptId = (args as { promptId: string }).promptId;
          if (outcome === "durable") handlers.onUpdate?.({ __sessionId: id, sessionUpdate: "turn_completed",
            prompt_id: promptId, stop_reason: "error", agent_result: "接收失败" });
          handlers.onComplete?.({ sessionId: id, promptId, stopReason: "error", agentResult: "接收失败" });
        }
        if (outcome !== "stop") throw new Error("接收失败");
        return new Promise<void>(resolve => { finishReplacement = resolve; });
      }
      return native(command, args);
    });
    real.invalidateAgentKnowledgeSourceSync();
    registerKbProvider({ id: "f05", label: "mock", isEnabled: () => true, list: () => [] });
    const setItem = Storage.prototype.setItem;
    const quota = outcome === "reject-quota" ? vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "echoagent.outbox.v1" && value.includes("继续解释")) throw new DOMException("quota", "QuotaExceededError");
      setItem.call(this, key, value);
    }) : undefined;
    try {
      await start();
      vi.stubGlobal("__TAURI_INTERNALS__", {});
      created("model-a");
      fireEvent.click(screen.getByText("打开自动化"));
      const input = retry ? await screen.findByRole("textbox", { name: "输入问题或任务" }) : undefined;
      await waitFor(() => expect(input ?? screen.getByText("追问")).toBeEnabled());
      act(() => useKnowledgeStore.setState({ sessionSources: { [id]: ["personal"] }, turnTraces: {} }));
      let originalId: string | undefined;
      if (input) {
        fireEvent.change(input, { target: { value: "继续解释" } });
        fireEvent.click(screen.getByRole("button", { name: "发送" }));
      } else if (outcome === "reject-document") {
        const { beginAgentTurn } = await import("@/lib/agent-turn");
        const { documentEditPrompt } = await import("@/lib/document-workspace");
        act(() => { beginAgentTurn({ sessionId: id, displayText: "继续解释", promptText: documentEditPrompt(documentEdit, "继续解释") }); });
      } else if (outcome === "reject-queued") {
        act(() => { originalId = useMessageQueueStore.getState().enqueue(id, "继续解释", ["/tmp/A.txt"]); });
        fireEvent.click(screen.getByRole("button", { name: "立即发送" }));
      } else fireEvent.click(screen.getByText("追问"));
      await waitFor(() => expect(releaseSearch).toBeDefined());
      expect(useKnowledgeStore.getState().retrievals[id]?.state).toBe("searching");
      // A 在真实知识检索中等待，单字 B 跳过检索并先抵达宿主。
      act(() => {
        useMessageQueueStore.getState().enqueue(id, "B", ["/tmp/B.txt"]);
        if (outcome === "reject-queued") useMessageQueueStore.getState().enqueue(id, "C");
      });
      if (retry) fireEvent.click(screen.getByRole("button", { name: /待发送 1 条/ }));
      const row = screen.getByRole("button", { name: "编辑消息：B" }).closest<HTMLElement>("[role=listitem]")!;
      fireEvent.click(within(row).getByRole("button", { name: "中断当前回复并立即发送这条" }));
      const sends = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "agent_send");
      await waitFor(() => expect(sends()).toHaveLength(1));
      const promptId = vi.mocked(client.agentSendNow).mock.calls[0][4]!;
      expect(sends()[0][1]).toMatchObject({ sessionId: id, promptId, displayText: "B", sendNow: true });
      if (outcome === "stop") {
        act(() => handlers.onUpdate?.({ __sessionId: id, sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "B" }, _meta: { promptId, promptIndex: 0 } }));
        fireEvent.click(screen.getByText("停止执行"));
        await waitFor(() => expect(useSessionStore.getState().control?.phase).toBe("stopped"));
        expect(invoke).toHaveBeenCalledWith("agent_cancel", expect.objectContaining({ sessionId: id, promptId }));
      } else await waitFor(() => expect(queue().find(item => item.text === "B")?.status).toBe("paused"));
      expect(useKnowledgeStore.getState().retrievals[id]?.state).toBe("idle");
      await act(async () => {
        releaseSearch!();
        await vi.mocked(client.agentSend).mock.results[0].value;
      });
      expect(sends()).toHaveLength(1);
      expect(useKnowledgeStore.getState().retrievals[id]?.state).toBe("idle");
      expect(useSessionStore.getState().streaming).toBe(false);
      if (outcome === "stop") {
        expect(queue()).toEqual([]);
        return;
      }
      expect(useSessionsStore.getState().independent.find(row => row.sessionId === id)?.status).toBe("failed");
      expect(queue().find(item => item.text === "B")).toMatchObject({ status: "paused", attachments: ["/tmp/B.txt"] });
      if (quota) {
        expect(quota.mock.results.some(result => result.type === "throw")).toBe(true);
        expect(useSessionStore.getState().messages.find(message => message.role === "user")).toMatchObject({
          parts: [{ kind: "text", text: "继续解释" }],
        });
      } else if (outcome === "reject-queued") {
        expect(queue().map(item => item.text)).toEqual(["继续解释", "B", "C"]);
        expect(queue()[0]).toMatchObject({ id: originalId, attachments: ["/tmp/A.txt"] });
      } else {
        expect(queue().map(item => item.text)).toEqual(["继续解释", "B"]);
        if (outcome === "reject-document") expect(queue()[0].documentEdit).toEqual(documentEdit);
      }
      for (const item of queue()) {
        expect(item.status).toBe("paused");
        expect(item.promptId).toBeUndefined();
        expect(screen.getByRole("button", { name: `编辑消息：${item.text}` })).toBeEnabled();
      }
      if (retry) {
        const [original, rejected] = queue();
        if (outcome === "removed") {
          act(() => { useMessageQueueStore.getState().remove(id, rejected.id); });
        }
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "重试" })));
        expect(invoke).not.toHaveBeenCalledWith("rewind_points", expect.anything());
        expect(invoke).not.toHaveBeenCalledWith("rewind_execute", expect.anything());
        if (outcome === "removed") {
          expect(sends()).toHaveLength(1);
          expect(queue()).toEqual([original]);
          return;
        }
        await waitFor(() => expect(sends()).toHaveLength(2));
        const sent = sends()[1][1] as { promptId: string };
        expect(sent).toMatchObject({ sessionId: id, displayText: "B", attachments: ["/tmp/B.txt"], sendNow: false });
        expect(sent.promptId).not.toBe(promptId);
        expect(queue()).toMatchObject([original, { id: rejected.id, promptId: sent.promptId, status: "sending" }]);
        act(() => {
          handlers.onUpdate?.({ __sessionId: id, sessionUpdate: "user_message_chunk",
            content: { type: "text", text: "B" }, _meta: { promptId: sent.promptId, promptIndex: 0 } });
          handlers.onComplete?.({ sessionId: id, promptId: sent.promptId, stopReason: "end_turn" });
        });
        expect(queue()).toEqual([original]);
      }
    } finally {
      quota?.mockRestore();
      await act(async () => {
        releaseSearch?.();
        finishReplacement?.();
        await Promise.allSettled([client.agentSend, client.agentSendNow].flatMap(send => vi.mocked(send).mock.results.map(r => r.value)));
        useKnowledgeStore.setState(knowledge);
      });
      unregisterKbProvider("f05");
      real.invalidateAgentKnowledgeSourceSync();
    }
  });

  it.each(["public", "durable", "changed", "restored"])("F05 未回显的替换请求先收到 %s 失败，再撤回旧请求；重试始终复用同一行", async first => {
    chatViewHarness.actual = (await vi.importActual<typeof import("../ChatView")>("../ChatView")).ChatView;
    const sessionId = "auto-1";
    const queue = useMessageQueueStore.getState();
    let reject!: (error: Error) => void;
    vi.mocked(client.agentSendNow).mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    let onWorkspaceCheck: (() => Promise<void>) | undefined;
    const native = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "agent_session_workspace_status" && onWorkspaceCheck) await onWorkspaceCheck();
      if (command === "agent_session_workspace_status") return { cwd: "/workspace", status: "ready", loaded: true };
      if (command === "rewind_points") return [];
      if (command === "agent_set_knowledge_sources") {
        const { personal, organization } = args as { personal: boolean; organization: boolean };
        return { personalSelected: personal, personalAttached: personal, organizationSelected: organization, organizationAttached: organization };
      }
      return native(command, args);
    });
    await start();
    created("model-a");
    fireEvent.click(screen.getByText("打开自动化"));
    await screen.findByRole("textbox", { name: "输入问题或任务" });
    act(() => {
      const store = useSessionStore.getState();
      store.pushUser("相同内容", ["/tmp/A.txt"], sessionId);
      store.startStreaming(sessionId, "A");
      queue.enqueue(sessionId, "相同内容", ["/tmp/B.txt"]);
    });
    const rowId = queue.getQueue(sessionId)[0].id;
    fireEvent.click(screen.getByRole("button", { name: /待发送 1 条/ }));
    fireEvent.click(screen.getByRole("button", { name: "中断当前回复并立即发送这条" }));
    await waitFor(() => expect(client.agentSendNow).toHaveBeenCalledOnce());
    const promptId = vi.mocked(client.agentSendNow).mock.calls[0][4]!;
    await act(async () => {
      if (first === "durable") handlers.onUpdate?.({ __sessionId: sessionId, sessionUpdate: "turn_completed",
        prompt_id: promptId, stop_reason: "error", agent_result: "接收失败" });
      handlers.onComplete?.({ sessionId, promptId, stopReason: "error", agentResult: "接收失败" });
      reject(new Error("接收失败"));
    });
    expect(queue.getQueue(sessionId)).toMatchObject([{ id: rowId, status: "paused" }]);
    act(() => handlers.onUpdate?.({ __sessionId: sessionId, sessionUpdate: "prompt_superseded",
      promptId: "A", replacementPromptId: promptId, restorePrevious: true }));
    if (first === "changed" || first === "restored") {
      let release: (() => void) | undefined;
      onWorkspaceCheck = () => new Promise<void>(resolve => { release = resolve; });
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "重试" })));
      await waitFor(() => expect(release).toBeDefined());
      onWorkspaceCheck = undefined;
      await act(async () => {
        useSessionsStore.getState().upsert({ sessionId, currentModelId: "model-b" });
        if (first === "restored") useSessionsStore.getState().upsert({ sessionId, currentModelId: "model-a" });
        release!();
      });
      expect(queue.getQueue(sessionId)).toMatchObject([{ id: rowId, status: "paused", attachments: ["/tmp/B.txt"] }]);
      expect(client.agentSend).not.toHaveBeenCalled();
      return;
    }
    vi.mocked(client.agentSend).mockRejectedValueOnce(new Error("再次被拒绝"));
    for (const attempt of [1, 2]) {
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "重试" })));
      await waitFor(() => expect(client.agentSend).toHaveBeenCalledTimes(attempt));
      expect(vi.mocked(client.agentSend).mock.calls[attempt - 1][2]).toEqual(["/tmp/B.txt"]);
      expect(queue.getQueue(sessionId)).toMatchObject([{ id: rowId, status: attempt === 1 ? "paused" : "sending" }]);
    }
    expect(invoke).not.toHaveBeenCalledWith("rewind_points", expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("rewind_execute", expect.anything());
  });

  it.each(["normal", "queued", "background", "replace"])("移入项目后将原消息交给宿主附加当前项目约定：%s", async (route) => {
    await start();
    created("model-a");
    if (route !== "background") {
      fireEvent.click(screen.getByRole("button", { name: "打开自动化" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "追问" })).toBeEnabled());
    }
    act(() => {
      useSessionStore.getState().pushUser("上一轮", [], "auto-1");
      if (route !== "normal") {
        useSessionStore.getState().startStreaming("auto-1", "previous");
        useMessageQueueStore.getState().enqueue("auto-1", "继续解释");
      }
      moveToProject();
    });
    if (route === "normal") fireEvent.click(screen.getByRole("button", { name: "追问" }));
    else if (route === "replace") fireEvent.click(screen.getByRole("button", { name: "中断当前回复并立即发送这条" }));
    else await act(async () => handlers.onComplete?.({ sessionId: "auto-1", promptId: "previous", stopReason: "end_turn" }));

    const send = route === "replace" ? client.agentSendNow : client.agentSend;
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    const [sessionId, prompt, , displayText, promptId] = vi.mocked(send).mock.calls[0];
    expect({ sessionId, displayText }).toEqual({ sessionId: "auto-1", displayText: "继续解释" });
    expect(prompt).toBe("继续解释");
    expect(promptId).toBeTruthy();
    expect(client.agentsValidateReferences).toHaveBeenCalledWith("/workspace", []);
    await waitFor(() => expect(useProjectsStore.getState().projects[0].conversations[0].pendingProjectContext).toBe(false));
  });

  it("文档入队先登记接收方，上一轮完成后等待保存期间切换再切回仍暂停", async () => {
    chatViewHarness.actual = (await vi.importActual<typeof import("../ChatView")>("../ChatView")).ChatView;
    const panel = vi.spyOn(await import("../ToolSidePanel"), "ToolSidePanel");
    const sessionId = "auto-1";
    const context = { sessionId, path: "/workspace/queued.docx", title: "queued.docx", revision: 3, selectedText: "原文" };
    const { DocumentSession } = await import("@/lib/document-workspace");
    let release!: () => void;
    const flush = vi.spyOn(DocumentSession.prototype, "flush").mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const native = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "agent_session_workspace_status") return { cwd: "/workspace", status: "ready", loaded: true };
      if (command === "document_workspace_open") return { path: context.path, document: { path: context.path, revision: 3, exportedRevision: 3, document: {} } };
      return native(command, args);
    });
    try {
      await start();
      created("model-a");
      fireEvent.click(screen.getByText("打开自动化"));
      const input = await screen.findByRole("textbox", { name: "输入问题或任务" });
      act(() => {
        panel.mock.calls[panel.mock.calls.length - 1][0].onEditDocument!(context);
        useSessionStore.getState().pushUser("上一轮", [], sessionId);
        useSessionStore.getState().startStreaming(sessionId, "previous");
      });
      fireEvent.change(input, { target: { value: "修改原文" } });
      fireEvent.click(screen.getByRole("button", { name: "加入队列" }));
      const rows = () => useMessageQueueStore.getState().getQueue(sessionId);
      expect(rows()).toMatchObject([{ status: "queued", recipient: { modelId: "model-a" }, documentEdit: context }]);
      expect(flush).not.toHaveBeenCalled();
      await act(async () => handlers.onComplete?.({ sessionId, promptId: "previous", stopReason: "end_turn" }));
      expect(flush).toHaveBeenCalledOnce();
      await act(async () => {
        useSessionsStore.getState().upsert({ sessionId, currentModelId: "model-b" });
        useSessionsStore.getState().upsert({ sessionId, currentModelId: "model-a" });
        release();
      });
      expect(rows()).toMatchObject([{ status: "paused", documentEdit: context }]);
      expect(client.agentSend).not.toHaveBeenCalled();
    } finally {
      flush.mockRestore();
      panel.mockRestore();
    }
  });

  it("队列准备期间接收方变化并出现待交互请求时，重试也保持暂停", async () => {
    let release!: () => void;
    vi.mocked(client.agentsValidateReferences).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await start(); created("model-a");
    act(() => {
      useSessionStore.getState().pushUser("上一轮", [], "auto-1");
      useSessionStore.getState().startStreaming("auto-1", "previous");
      useMessageQueueStore.getState().enqueue("auto-1", "待续发", ["/docs/data.csv"]);
      moveToProject();
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "previous", stopReason: "end_turn" });
      useQuestionStore.setState({queues:{"auto-1":[stopQuestion]}});
      useSessionsStore.getState().upsert({sessionId:"auto-1",currentModelId:"model-b"});
      useSessionsStore.getState().upsert({sessionId:"auto-1",currentModelId:"model-a"});
    });
    await act(async () => release());
    expect(useMessageQueueStore.getState().getQueue("auto-1")[0].status).toBe("paused");
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("引用验证期间的会话标题更新不会暂停项目队列", async () => {
    let release!: () => void;
    vi.mocked(client.agentsValidateReferences).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await start();
    created("model-a");
    act(() => {
      useSessionStore.getState().pushUser("上一轮", [], "auto-1");
      useSessionStore.getState().startStreaming("auto-1", "previous");
      useMessageQueueStore.getState().enqueue("auto-1", "保持续发");
      moveToProject();
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "previous", stopReason: "end_turn" });
    });
    expect(release).toBeDefined();
    act(() => useProjectsStore.getState().updateConversationTitle("project-1", "auto-1", "新的标题"));
    await act(async () => release());
    expect(client.agentSend).toHaveBeenCalledWith("auto-1", "保持续发", [], "保持续发", expect.any(String),
      {expectedRecipient: expect.objectContaining({modelId:"model-a",authority:"auth-v1"})});
  });

  it("项目引用校验晚于引擎恢复时，旧提交不会发送且项目上下文仍可重试", async () => {
    let release!: () => void;
    vi.mocked(client.agentsValidateReferences).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await start();
    created("model-a");
    fireEvent.click(screen.getByRole("button", { name: "打开自动化" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "追问" })).toBeEnabled());
    act(moveToProject);
    fireEvent.click(screen.getByRole("button", { name: "追问" }));
    expect(release).toBeDefined();

    vi.mocked(sessionCatalog).mockImplementation(async () => [...useSessionsStore.getState().independent]);
    act(() => handlers.onAgentDied?.({ reason: "isolated crash during project preflight" }));
    fireEvent.click(await screen.findByRole("button", { name: "重试初始化" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "追问" })).toBeEnabled());
    await act(async () => release());
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(useProjectsStore.getState().projects[0].conversations[0].pendingProjectContext).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "追问" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledOnce());
  });

  it("立即发送校验期间原回复结束时，保留顺序并明确暂停后续消息", async () => {
    let release!: () => void;
    vi.mocked(client.agentsValidateReferences).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await start();
    created("model-a");
    fireEvent.click(screen.getByRole("button", { name: "打开自动化" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "追问" })).toBeEnabled());
    act(() => {
      useSessionStore.getState().pushUser("上一轮", [], "auto-1");
      useSessionStore.getState().startStreaming("auto-1", "previous");
      useMessageQueueStore.getState().enqueue("auto-1", "第一条");
      useMessageQueueStore.getState().enqueue("auto-1", "第二条");
      moveToProject();
    });
    fireEvent.click(within(screen.getAllByRole("listitem")[0]).getByRole("button", { name: "中断当前回复并立即发送这条" }));
    expect(release).toBeDefined();
    await act(async () => {
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "previous", stopReason: "end_turn" });
      release();
    });
    expect(client.agentSendNow).not.toHaveBeenCalled();
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([
      { text: "第一条", status: "paused", sendError: expect.stringContaining("原回复已结束") },
      { text: "第二条", status: "paused", sendError: expect.stringContaining("按顺序恢复发送") },
    ]);
    const first = within(screen.getAllByRole("listitem")[0]);
    fireEvent.click(first.getByRole("button", { name: "恢复" }));
    fireEvent.click(first.getByRole("button", { name: "立即发送" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledWith("auto-1", "第一条", [], "第一条", expect.any(String),
      expect.objectContaining({expectedRecipient:expect.objectContaining({modelId:"model-a",authority:"auth-v1"})})));
  });

  it("空白项目会话原生拒绝后，重发仍核验项目并提交原消息", async () => {
    vi.mocked(client.agentSend).mockRejectedValueOnce(new Error("暂时无法接收"));
    await start();
    created("model-a");
    fireEvent.click(screen.getByRole("button", { name: "打开自动化" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "追问" })).toBeEnabled());
    act(() => {
      moveToProject();
      useProjectsStore.getState().setProjectContextPending("project-1", "auto-1", false);
    });
    fireEvent.click(screen.getByRole("button", { name: "追问" }));
    await waitFor(() => expect(useProjectsStore.getState().projects[0].conversations[0].pendingProjectContext).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "追问" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledTimes(2));
    expect(vi.mocked(client.agentSend).mock.calls[1][1]).toBe("继续解释");
    expect(client.agentsValidateReferences).toHaveBeenCalledTimes(2);
  });

  it("项目引用验证失败时后台队列仍保留且不会派发", async () => {
    vi.mocked(client.agentsValidateReferences).mockRejectedValueOnce(new Error("项目专家不存在"));
    await start();
    created("model-a");
    await act(async () => {
      useSessionStore.getState().pushUser("上一轮", [], "auto-1");
      useSessionStore.getState().startStreaming("auto-1", "previous");
      useMessageQueueStore.getState().enqueue("auto-1", "保留我的提示", ["/workspace/资料.md"]);
      moveToProject();
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "previous", stopReason: "end_turn" });
    });
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([
      { text: "保留我的提示", status: "paused", attachments: ["/workspace/资料.md"] },
    ]);
    expect(useProjectsStore.getState().projects[0].conversations[0].pendingProjectContext).toBe(true);
  });

  it("Runtime 重启时旧的后台队列准备完成也不会发送", async () => {
    let restartRuntime!: () => void;
    vi.mocked(listen).mockImplementation(async (event, callback) => {
      if (event === "desktop://runtime-restart-required") {
        restartRuntime = () => callback({ event, id: 1, payload: null } as never);
      }
      return () => {};
    });
    let finishValidation!: () => void;
    vi.mocked(client.agentsValidateReferences).mockImplementationOnce(() => new Promise(resolve => {
      finishValidation = resolve;
    }));
    await start();
    created("model-a");
    await act(async () => {
      useSessionStore.getState().pushUser("上一轮", [], "auto-1");
      useSessionStore.getState().startStreaming("auto-1", "previous");
      useMessageQueueStore.getState().enqueue("auto-1", "保留我的提示", ["/workspace/资料.md"]);
      moveToProject();
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "previous", stopReason: "end_turn" });
    });
    expect(client.agentsValidateReferences).toHaveBeenCalledTimes(1);
    expect(useMessageQueueStore.getState().getQueue("auto-1")[0].status).toBe("sending");
    vi.mocked(sessionCatalog).mockResolvedValue(useSessionsStore.getState().independent);
    act(() => restartRuntime());
    await waitFor(() => expect(client.agentInit).toHaveBeenCalledTimes(2));
    await act(async () => finishValidation());
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([
      { text: "保留我的提示", status: "paused", attachments: ["/workspace/资料.md"] },
    ]);
  });

  async function sendReplacement(next = false) {
    await start(); created("model-a");
    fireEvent.click(screen.getByRole("button", { name: "打开自动化" }));
    await screen.findByTestId("model");
    act(() => {
      useSessionStore.getState().pushUser("上一轮", [], "auto-1");
      useSessionStore.getState().startStreaming("auto-1", "previous");
      useMessageQueueStore.getState().enqueue("auto-1", "1123", ["/tmp/附件.docx"]);
      if (next) useMessageQueueStore.getState().enqueue("auto-1", "下一条");
    });
    await act(async () => {
      fireEvent.click(within(screen.getAllByRole("listitem")[0]).getByRole("button", { name: "中断当前回复并立即发送这条" }));
    });
    expect(client.agentSendNow).toHaveBeenCalledOnce();
    return vi.mocked(client.agentSendNow).mock.calls[0][4]!;
  }
  const admit = (promptId: string) => handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "user_message_chunk",
    content: { type: "text", text: "1123" }, _meta: { promptId } });

  const summaryStatus = () => useSessionsStore.getState().independent.find(row => row.sessionId === "auto-1")?.status;
  const absorb = (promptId: string, ownerPromptId = "previous") => handlers.onUpdate?.({
    __sessionId: "auto-1", sessionUpdate: "prompt_absorbed", promptId, ownerPromptId,
  });

  it.each([
    ["owner", "end_turn"], ["receipt", "end_turn"],
    ["owner", "cancelled"], ["receipt", "cancelled"],
    ["owner", "error"], ["receipt", "error"],
  ] as const)("F08 并入后只按原回合结算一次（%s 先到，%s）", async (first, stopReason) => {
    const promptId = await sendReplacement(true);
    const queue = () => useMessageQueueStore.getState().getQueue("auto-1");
    const finish = () => handlers.onComplete?.({ sessionId: "auto-1", promptId: "previous", stopReason });
    act(() => {
      absorb("stale");
      absorb(promptId, "other");
      const output = () => handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "原回复" }, _meta: { promptId: "previous", eventId: "owner-chunk" } });
      output();
      output();
      if (first === "owner") {
        handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "turn_completed",
          prompt_id: "previous", stop_reason: stopReason, _meta: { eventId: "owner-terminal" } });
        finish();
      }
    });
    expect(useSessionStore.getState().sendNowPending).toBe(true);
    expect(useSessionStore.getState().messages.find(message => message.promptId === "previous")?.parts)
      .toMatchObject([{ kind: "text", text: "原回复" }]);
    expect(queue()[0]).toMatchObject({ status: "sending", promptId });
    expect(client.agentSend).not.toHaveBeenCalled();
    act(() => absorb(promptId));
    expect(useSessionStore.getState().sendNowPending).toBe(false);
    expect(queue().some(item => item.promptId === promptId)).toBe(false);
    expect(useSessionStore.getState().messages.some(item => item.promptId === promptId)).toBe(false);
    if (first === "receipt") {
      expect(useSessionStore.getState().streaming).toBe(true);
      expect(summaryStatus()).toBe("working");
      expect(client.agentSend).not.toHaveBeenCalled();
      act(finish);
    }
    act(() => { absorb(promptId); finish(); });
    if (stopReason === "end_turn") {
      expect(client.agentSend).toHaveBeenCalledExactlyOnceWith("auto-1", "下一条", [], "下一条", expect.any(String),
        {expectedRecipient:expect.objectContaining({modelId:"model-a",authority:"auth-v1"})});
      expect(summaryStatus()).toBe("working");
      expect(queue()).toMatchObject([{ status: "sending", text: "下一条" }]);
    } else {
      expect(useSessionStore.getState().streaming).toBe(false);
      expect(summaryStatus()).toBe(stopReason === "cancelled" ? "stopped" : "failed");
      expect(queue()).toMatchObject([{ status: "paused", text: "下一条" }]);
      expect(client.agentSend).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["RAOC", "end_turn"], ["AROC", "end_turn"], ["AOCR", "error"], ["AORC", "end_turn"],
    ["ROCA", "error"], ["ORAC", "end_turn"], ["OCAR", "end_turn"], ["OCRE", "error"],
    ["AOCP", "error"], ["AOPC", "error"],
  ] as const)("F08 新目标接管时保留首段、只结算真正的目标（%s，%s）", async (order, stopReason) => {
    const replacement = await sendReplacement(true);
    const sessionId = "auto-1";
    const promptId = "goal-summary-123";
    const old = () => handlers.onComplete?.({ sessionId, promptId: "previous", stopReason: "end_turn", usage: { totalTokens: 1 } });
    const finish = () => handlers.onComplete?.({ sessionId, promptId, stopReason, usage: { totalTokens: 42 } });
    const output = () => handlers.onUpdate?.({ __sessionId: sessionId, sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "新目标的第一段" }, _meta: { promptId, eventId: "new-goal-first" } });
    act(() => {
      for (const step of order) {
        if (step === "R") absorb(replacement, promptId);
        if (step === "P") absorb(replacement, "previous");
        if (step === "A") old();
        if (step === "O") { output(); output(); }
        if (step === "C") finish();
        if (step === "E") handlers.onUpdate?.({ __sessionId: sessionId, sessionUpdate: "turn_completed",
          prompt_id: "previous", stop_reason: "end_turn", _meta: { eventId: "old-durable" } });
      }
    });
    const current = () => useSessionStore.getState().transcripts[sessionId];
    expect(current().pendingSendNowPromptId).toBeNull();
    expect(current().streamingMessageId).toBeNull();
    expect(current().messages.filter(message => message.promptId === promptId))
      .toMatchObject([{ complete: true, parts: [{ kind: "text", text: "新目标的第一段" }], stopReason }]);
    expect(summaryStatus()).toBe(stopReason === "error" ? "failed" : "completed");
    act(() => { old(); absorb(replacement, promptId); output(); finish(); });
    expect(current().usage.totalTokens).toBe(42);
    expect(summaryStatus()).toBe(stopReason === "error" ? "failed" : "completed");
    expect(useMessageQueueStore.getState().getQueue(sessionId)).toMatchObject([{ text: "下一条", status: "paused" }]);
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("F08 连续补充与后台切换只结算各自的发送行", async () => {
    const first = await sendReplacement(true);
    await act(async () => absorb(first));
    const send = screen.getByRole("button", { name: "中断当前回复并立即发送这条" });
    await waitFor(() => expect(send).toBeEnabled());
    await act(async () => { fireEvent.click(send); });
    const second = vi.mocked(client.agentSendNow).mock.calls[1][4]!;
    act(() => {
      useSessionsStore.getState().setCurrent("other");
      useSessionStore.getState().setSession("other");
      useSessionStore.getState().startStreaming("other", "unrelated");
      absorb(first);
    });
    expect(useSessionStore.getState().transcripts["auto-1"].pendingSendNowPromptId).toBe(second);
    act(() => {
      absorb(second);
      handlers.onComplete?.({ sessionId: "auto-1", promptId: "previous", stopReason: "end_turn" });
    });
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toHaveLength(0);
    expect(summaryStatus()).toBe("completed");
    expect(useSessionStore.getState().streaming).toBe(true);
    expect(useSessionStore.getState().messages[0].promptId).toBe("unrelated");
  });

  it.each(["before", "after"])("F05 宿主撤回只清理旧准备行，交接回执在回显 %s 到达", async order => {
    const replacementPromptId = await sendReplacement();
    const queue = useMessageQueueStore.getState();
    const retire = () => handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "prompt_superseded",
      promptId: "previous", replacementPromptId });
    act(() => {
      queue.claimById("auto-1", queue.enqueue("auto-1", "准备附件"), "previous");
      if (order === "before") retire();
      admit(replacementPromptId);
      retire();
    });
    expect(queue.getQueue("auto-1")).toMatchObject([{ status: "accepted", promptId: replacementPromptId }]);
    expect(useSessionStore.getState().messages.filter(message => !message.complete))
      .toMatchObject([{ promptId: replacementPromptId }]);
    expect(summaryStatus()).toBe("working");
  });

  it("F05 旧消息的恢复回执迟于下一次立即发送时，不清除新请求", async () => {
    const replacementPromptId = await sendReplacement();
    const sessionId = "auto-1";
    const queue = useMessageQueueStore.getState();
    act(() => {
      queue.claimById(sessionId, queue.enqueue(sessionId, "旧消息"), "previous");
      handlers.onComplete?.({ sessionId, promptId: replacementPromptId, stopReason: "error" });
      useSessionStore.getState().requestSendNow("newer", sessionId);
      handlers.onUpdate?.({ __sessionId: sessionId, sessionUpdate: "prompt_superseded",
        promptId: "previous", replacementPromptId, restorePrevious: true });
    });
    expect(queue.getQueue(sessionId).find(row => row.text === "旧消息")?.status).toBe("paused");
    expect(useSessionStore.getState().transcripts[sessionId].pendingSendNowPromptId).toBe("newer");
  });

  it.each(["before", "after"])("F05 替换在权限检查时被拒绝，旧消息按原位保留（撤回回执 %s）", async order => {
    const replacementPromptId = await sendReplacement(true);
    const sessionId = "auto-1";
    const queue = useMessageQueueStore.getState();
    const restore = () => handlers.onUpdate?.({ __sessionId: sessionId, sessionUpdate: "prompt_superseded",
      promptId: "previous", replacementPromptId, restorePrevious: true });
    let previousId = "";
    act(() => {
      previousId = queue.enqueue(sessionId, "准备附件", ["/tmp/a.docx"]);
      queue.claimById(sessionId, previousId, "previous");
      if (order === "before") restore();
      handlers.onComplete?.({ sessionId, promptId: replacementPromptId, stopReason: "error", agentResult: "无法应用桌面权限" });
      restore();
      restore();
    });
    expect(queue.getQueue(sessionId)).toMatchObject([
      { text: "1123", status: "paused" }, { text: "下一条", status: "paused" },
      { id: previousId, text: "准备附件", status: "paused", attachments: ["/tmp/a.docx"] },
    ]);
    expect(queue.getQueue(sessionId)[2].promptId).toBeUndefined();
    expect(summaryStatus()).toBe("failed");
    expect(useSessionStore.getState().streaming).toBe(false);
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it.each(["error", "complete"])("R1 无进展终态不会被覆盖，后继回合不受旧错误影响（%s 先到）", async first => {
    const promptId = await sendReplacement(true);
    const sessionId = "auto-1";
    const cancellationCategory = "action_stationarity";
    const error = () => handlers.onTurnError?.({ sessionId, promptId, kind: "end_turn", detail: cancellationCategory });
    const finish = () => handlers.onComplete?.({ sessionId, promptId, stopReason: "end_turn", cancellationCategory });
    act(() => {
      admit(promptId);
      if (first === "error") error();
      finish();
      handlers.onUpdate?.({ __sessionId: sessionId, sessionUpdate: "turn_completed",
        prompt_id: promptId, stop_reason: "end_turn", _meta: { eventId: "terminal", cancellationCategory } });
      finish();
    });
    expect(summaryStatus()).toBe("failed");
    act(error);
    expect(summaryStatus()).toBe("failed");
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(useMessageQueueStore.getState().getQueue(sessionId)).toMatchObject([
      { text: "1123", status: "paused", recovery: "failed" }, { text: "下一条", status: "paused" },
    ]);
    act(() => {
      const store = useSessionStore.getState();
      store.startStreaming(sessionId, "local");
      store.requestControl(sessionId, "stop", "local");
      store.confirmControl(sessionId, "stop");
      useSessionsStore.getState().upsert({ sessionId, status: "stopped" });
      error();
    });
    expect(summaryStatus()).toBe("stopped");
    act(() => {
      useSessionStore.getState().startStreaming(sessionId, "successor");
      handlers.onComplete?.({ sessionId, promptId: "successor", stopReason: "end_turn" });
      finish();
      error();
      handlers.onAutomationUpdate?.({ phase: "finished", automationId: "a", automationName: "每日任务",
        recordId: "r", sessionId, promptId, status: "failed", cwd: "/workspace" });
    });
    expect(summaryStatus()).toBe("completed");
    expect(useSessionStore.getState().error).toBeNull();
  });

  it.each(["before", "after"])("接收后立即隐藏整块队列，旧轮 %s 完成不会误删或重复发送", async order => {
    const promptId = await sendReplacement();
    expect(screen.getByText("待发送队列(1)")).toBeInTheDocument();
    expect(useMessageQueueStore.getState().getQueue("auto-1")[0].status).toBe("sending");
    act(() => {
      const old = () => handlers.onComplete?.({ sessionId: "auto-1", promptId: "previous", stopReason: "cancelled", cancelTrigger: "send_now" });
      if (order === "before") old();
      admit(promptId);
      if (order === "after") old();
    });
    expect(screen.queryByRole("list", { name: "待发送队列" })).toBeNull();
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([{ text: "1123", status: "accepted", promptId }]);
    expect(client.agentSend).not.toHaveBeenCalled();
    act(() => handlers.onComplete?.({ sessionId: "auto-1", promptId, stopReason: "end_turn" }));
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toHaveLength(0);
    expect(client.agentSendNow).toHaveBeenCalledOnce();
  });

  it("前一轮完成时保留正在编辑的第一条消息，恢复后只发送已保存内容", async () => {
    const promptId = await sendReplacement(true);
    act(() => {
      admit(promptId);
      useMessageQueueStore.getState().enqueue("auto-1", "另一个跟进");
    });
    fireEvent.click(screen.getByRole("button", { name: "编辑消息：下一条" }));
    const editor = screen.getByRole("textbox");
    fireEvent.change(editor, { target: { value: "本次编辑后的内容" } });
    await act(async () => handlers.onComplete?.({ sessionId: "auto-1", promptId, stopReason: "end_turn" }));

    expect(client.agentSend).not.toHaveBeenCalled();
    expect(editor).toBeVisible();
    expect(editor).toHaveValue("本次编辑后的内容");
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([
      { text: "下一条", status: "paused" },
      { text: "另一个跟进", status: "paused" },
    ]);

    fireEvent.keyDown(editor, { key: "Enter" });
    expect(client.agentSend).not.toHaveBeenCalled();
    const edited = screen.getByRole("button", { name: "编辑消息：本次编辑后的内容" }).closest("[role=listitem]")!;
    fireEvent.click(within(edited as HTMLElement).getByRole("button", { name: "恢复" }));
    fireEvent.click(within(edited as HTMLElement).getByRole("button", { name: "立即发送" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledOnce());
    expect(vi.mocked(client.agentSend).mock.calls[0][1]).toBe("本次编辑后的内容");
  });

  it.each([false, true])("队首编辑保存失败时，编辑器阻止发送原文和越过队首（重排 %s）", async (reorder) => {
    const promptId = await sendReplacement(true);
    act(() => {
      admit(promptId);
      useMessageQueueStore.getState().enqueue("auto-1", "另一个跟进");
    });
    fireEvent.click(screen.getByRole("button", { name: "编辑消息：下一条" }));
    const editor = screen.getByRole("textbox");
    const edited = "这段编辑暂时无法保存";
    fireEvent.change(editor, { target: { value: edited } });
    await act(async () => handlers.onComplete?.({ sessionId: "auto-1", promptId, stopReason: "end_turn" }));
    expect(client.agentSend).not.toHaveBeenCalled();

    const setItem = Storage.prototype.setItem;
    const failedSave = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "echoagent.outbox.v1" && value.includes(edited)) throw new DOMException("quota", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    const later = within(screen.getByRole("button", { name: "编辑消息：另一个跟进" }).closest<HTMLElement>("[role=listitem]")!);
    try {
      fireEvent.blur(editor);
      expect(screen.getByText(/^队列修改未能保存/)).toHaveAttribute("role", "alert");
      fireEvent.click(later.getByRole("button", { name: "恢复" }));
      if (reorder) fireEvent.click(later.getByRole("button", { name: "上移" }));
      await act(async () => fireEvent.click(later.getByRole("button", { name: "立即发送" })));
      expect(editor).toHaveValue(edited);
      expect(client.agentSend).not.toHaveBeenCalled();
      expect(useMessageQueueStore.getState().claimNext("auto-1", "next-completion")).toBeNull();
      const queue = [
        { text: "下一条", status: "paused" },
        { text: "另一个跟进", status: "queued" },
      ];
      expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject(reorder ? queue.reverse() : queue);
    } finally {
      failedSave.mockRestore();
    }

    fireEvent.keyDown(editor, { key: "Escape" });
    fireEvent.click(later.getByRole("button", { name: "立即发送" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledOnce());
    expect(vi.mocked(client.agentSend).mock.calls[0][1]).toBe("另一个跟进");
    expect(useMessageQueueStore.getState().getQueue("auto-1").find(item => item.text === "下一条")).toMatchObject({ status: "paused" });
  });

  it("剩余消息继续显示，当前轮结束之前不会自动续发，下一条接收后也会隐藏", async () => {
    const promptId = await sendReplacement(true);
    act(() => admit(promptId));
    expect(screen.getByText("待发送队列(1)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "编辑消息：1123" })).toBeNull();
    expect(screen.getByRole("button", { name: "编辑消息：下一条" })).toBeInTheDocument();
    expect(client.agentSend).not.toHaveBeenCalled();
    act(() => handlers.onComplete?.({ sessionId: "auto-1", promptId, stopReason: "end_turn" }));
    expect(client.agentSend).toHaveBeenCalledOnce();
    const nextPromptId = vi.mocked(client.agentSend).mock.calls[0][4]!;
    act(() => handlers.onUpdate?.({ __sessionId: "auto-1", sessionUpdate: "user_message_chunk", content: { type: "text", text: "下一条" }, _meta: { promptId: nextPromptId } }));
    expect(screen.queryByRole("list", { name: "待发送队列" })).toBeNull();
    act(() => {
      handlers.onComplete?.({ sessionId: "auto-1", promptId, stopReason: "end_turn" });
      handlers.onComplete?.({ sessionId: "auto-1", promptId: nextPromptId, stopReason: "end_turn" });
    });
    expect(client.agentSend).toHaveBeenCalledOnce();
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toHaveLength(0);
  });

  it("原生接收前拒绝保留原条目并暂停，旧轮结束不会偷偷重试", async () => {
    let reject!: (error: Error) => void;
    vi.mocked(client.agentSendNow).mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    await sendReplacement();
    await act(async () => reject(new Error("接收失败")));
    expect(screen.getByText("待发送队列(1)")).toBeInTheDocument();
    expect(useMessageQueueStore.getState().getQueue("auto-1")[0]).toMatchObject({ text: "1123", status: "paused", recovery: undefined, attachments: ["/tmp/附件.docx"] });
    act(() => handlers.onComplete?.({ sessionId: "auto-1", promptId: "previous", stopReason: "end_turn" }));
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("接收后执行失败保留完整内容并要求确认，不能自动重发", async () => {
    const promptId = await sendReplacement(true);
    act(() => { admit(promptId); handlers.onComplete?.({ sessionId: "auto-1", promptId, stopReason: "error" }); });
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toMatchObject([
      { text: "1123", status: "paused", recovery: "failed", attachments: ["/tmp/附件.docx"] },
      { text: "下一条", status: "paused" },
    ]);
    expect(screen.getByText("执行失败，等待确认")).toBeInTheDocument();
    expect(client.agentSend).not.toHaveBeenCalled();
  });

  it("空闲时从队列发送也要等原生确认再隐藏，不能以乐观气泡代替确认", async () => {
    await start(); created("model-a");
    fireEvent.click(screen.getByRole("button", { name: "打开自动化" }));
    await screen.findByTestId("model");
    act(() => { useMessageQueueStore.getState().enqueue("auto-1", "1123"); });
    fireEvent.click(screen.getByRole("button", { name: "立即发送" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledOnce());
    const promptId = vi.mocked(client.agentSend).mock.calls[0][4]!;
    expect(useMessageQueueStore.getState().getQueue("auto-1")[0].status).toBe("sending");
    expect(screen.getByText("待发送队列(1)")).toBeInTheDocument();
    act(() => admit(promptId));
    expect(screen.queryByRole("list", { name: "待发送队列" })).toBeNull();
    act(() => handlers.onComplete?.({ sessionId: "auto-1", promptId, stopReason: "end_turn" }));
    expect(useMessageQueueStore.getState().getQueue("auto-1")).toHaveLength(0);
  });

  it("旧运行记录排在队尾时，无身份的旧取消完成也只能释放旧条目", async () => {
    await start(); created("model-a");
    fireEvent.click(screen.getByRole("button", { name: "打开自动化" }));
    await screen.findByTestId("model");
    const queue = useMessageQueueStore.getState();
    let replacement!: string;
    act(() => {
      replacement = queue.enqueue("auto-1", "1123");
      const old = queue.enqueue("auto-1", "之前已接收的消息");
      queue.claimById("auto-1", old, "previous");
      queue.acknowledgePrompt("auto-1", "previous");
      useSessionStore.getState().pushUser("之前已接收的消息", [], "auto-1");
      useSessionStore.getState().startStreaming("auto-1", "previous");
    });
    fireEvent.click(screen.getByRole("button", { name: "中断当前回复并立即发送这条" }));
    const promptId = vi.mocked(client.agentSendNow).mock.calls[0][4]!;
    act(() => handlers.onComplete?.({ sessionId: "auto-1", promptId: "", stopReason: "cancelled", cancelTrigger: "send_now" }));
    expect(queue.getQueue("auto-1")).toMatchObject([{ id: replacement, status: "sending", promptId }]);
    act(() => admit(promptId));
    expect(queue.getQueue("auto-1")[0].status).toBe("accepted");
    expect(screen.queryByRole("list", { name: "待发送队列" })).toBeNull();
  });
});
