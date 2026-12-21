import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps, ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";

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
  <span data-testid="new-task-cwd">{props.cwd}</span>
  <span data-testid="new-task-model" data-ready={props.apiReady}>{props.modelId}</span>
  {props.models?.map(model => <button key={model.id} onClick={() => props.onModelChange?.(model.id)}>选择 {model.label}</button>)}
  <button onClick={() => props.onSelectWorkspace?.("/workspace/B")}>新任务选择 B</button>
  <button onClick={() => props.onSelectWorkspace?.("/workspace/C")}>新任务选择 C</button>
  <button onClick={() => props.onSelectWorkspace?.("")}>恢复默认目录</button>
  <button onClick={() => props.onSelectExpert?.({name:"Review",description:"review",scope:"user",path:"/fixture/agents/review.md",raw:"---\nname: Review\n---\nVerify the task"})}>输入菜单选择专家</button>
  <button onClick={() => void props.onSend("my unsent task")}>发送专家任务</button>
  {props.pendingTask && <div role="status">{props.pendingTask.text}</div>}
  {props.pendingTask && props.onCancelPendingTask && <button onClick={props.onCancelPendingTask}>取消创建</button>}
  {props.sendError && <div role="alert">{props.sendError}</div>}
</div> }));
const teamProject = { id: "project", name: "Team", goal: "Deliver", scopeId: "scope", ownerId: "c", revision: 1, updatedAt: 0, role: "admin" as const, members: [], tasks: [{ id: "task", title: "Review", description: "Check interface", acceptance: "Pass", assigneeId: "other", assigneeName: "Other", status: "pending" as const, revision: 1, updatedAt: 0 }], decisions: [], assets: [], events: [] };
const teamEntry = vi.hoisted(() => ({
  start: null as null | ((...args: any[]) => Promise<string>),
  open: null as null | import("@/lib/team-project-client").OpenTeamExecution,
}));
vi.mock("../PlaceholderPage", () => ({ PlaceholderPage: (props: ComponentProps<typeof import("../PlaceholderPage").PlaceholderPage>) => {
  teamEntry.start = props.onStartTeamWork ?? null;
  teamEntry.open = props.onOpenTeamExecution ?? null;
  return null;
} }));
vi.mock("../TasksPanel", () => ({ TasksPanel: () => null }));
vi.mock("../TopbarActions", () => ({ TopbarActions: () => null }));
vi.mock("../FolderTrustDialog", () => ({ FolderTrustDialog: () => null }));
vi.mock("../Sidebar", () => ({ Sidebar: (props: ComponentProps<typeof import("../Sidebar").Sidebar>) => <aside><button onClick={() => props.onNavigate?.("项目")}>打开团队项目入口</button><button onClick={() => void props.onSelect("history-A", "/workspace/A")}>打开历史 A</button><button onClick={() => props.onNewSession()}>返回首页新建</button></aside> }));
vi.mock("../ChatView", () => ({ ChatView: (props: ComponentProps<typeof import("../ChatView").ChatView>) => <div>已进入会话<span data-testid="session-cwd">{props.cwd}</span><button onClick={props.onNewTask}>从任务新建</button></div> }));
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
  agentPrepareTaskWorkspace: vi.fn(async () => "/workspace/Tasks/default-task"),
  agentNewSession: vi.fn(async () => "new-session"), agentSessionInfo: vi.fn(async () => ({ model: "model-a" })), agentDeleteSession: vi.fn(async () => ({memorySummariesDeleted:0})), agentSetSessionExpert: vi.fn(async () => true),
  agentRecoverSession: vi.fn(async () => ({ modelId: "model-a" })), agentSend: vi.fn(async () => {}), projectsSave: vi.fn(async () => {}),
  internalReload: vi.fn(async () => {}), subscribeAgentEvents: vi.fn(async () => () => {}),
  replayPendingAgentInteractions: vi.fn(async () => {}),
}));

import App from "@/App";
import * as client from "@/lib/agent-client";
import { useSessionsStore } from "@/stores/sessions-store";
import { useSessionStore } from "@/stores/session-store";
import { useProjectsStore } from "@/stores/projects-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { resetOrgSessionMirror, useOrgSessionStore } from "@/stores/org-session-store";


import { usePendingExpertStore } from "@/stores/pending-expert-store";
const auth = { ready:true,runtimeReady:true,synchronized:true,providers:["model-a"],runtimeModels:["model-a"],defaultModelId:"model-a" };
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear();
  useSessionsStore.setState(useSessionsStore.getInitialState()); useSessionStore.setState(useSessionStore.getInitialState());
  useProjectsStore.setState({ ...useProjectsStore.getInitialState(), projects: [] }); usePendingExpertStore.getState().clear();
  useKnowledgeStore.setState({ defaultSources: [], defaultOrganizationScopeIds: [], sessionSources: {}, sessionOrganizationScopeIds: {} });
  resetOrgSessionMirror();
  vi.mocked(client.agentInit).mockResolvedValue({ ok:true,cwd:"/workspace",auth } as never);
  vi.mocked(client.agentAuthStatus).mockResolvedValue(auth);
  vi.mocked(client.providersList).mockResolvedValue({providers:[],models:[{modelId:"model-a",name:"Model A",providerId:"p"}]} as never);
  vi.mocked(sessionCatalog).mockResolvedValue([]);
  vi.mocked(client.agentSetSessionExpert).mockReset().mockResolvedValue(true);
  vi.mocked(client.agentPrepareTaskWorkspace).mockReset().mockImplementation(async id => `/workspace/Tasks/${id}`);
  vi.mocked(invoke).mockImplementation(async command => command === "notification_take_pending_opens" ? [] : null);
});
async function start() { render(<App />); await screen.findByText("首页"); await waitFor(()=>expect(client.providersList).toHaveBeenCalled()); await act(async()=>{}); }

describe("expert task persistent binding admission", () => {
  it("首页手选模型被策略禁用后，要重新选模才能创建任务", async () => {
    const initialAuth = { ...auth, providers: ["model-a", "model-b"], runtimeModels: ["model-a", "model-b"] };
    vi.mocked(client.agentAuthStatus).mockResolvedValue(initialAuth);
    vi.mocked(client.providersList).mockResolvedValue({ providers: [], models: [
      { modelId: "model-a", name: "Model A", providerId: "p" },
      { modelId: "model-b", name: "Model B", providerId: "p" },
    ] } as never);
    await start();

    fireEvent.click(screen.getByRole("button", { name: "选择 Model A" }));
    expect(screen.getByTestId("new-task-model")).toHaveTextContent("model-a");
    vi.mocked(client.agentAuthStatus).mockResolvedValue({
      ...initialAuth, providers: ["model-b"], runtimeModels: ["model-b"], defaultModelId: "model-b", modelPolicyRestricted: true,
    });
    const [handlers] = vi.mocked(client.subscribeAgentEvents).mock.calls[0];
    await act(async () => handlers.onModelsUpdate?.(null));
    expect(screen.queryByRole("button", { name: "选择 Model A" })).not.toBeInTheDocument();
    expect(screen.getByTestId("new-task-model")).toHaveAttribute("data-ready", "false");

    const send = screen.getByRole("button", { name: "发送专家任务" });
    await act(async () => { fireEvent.click(send); });
    expect(client.agentPrepareTaskWorkspace).not.toHaveBeenCalled();
    expect(client.agentNewSession).not.toHaveBeenCalled();
    expect(client.agentSend).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "选择 Model B" }));
    expect(screen.getByTestId("new-task-model")).toHaveAttribute("data-ready", "true");
    fireEvent.click(send);
    await screen.findByText("已进入会话");
    expect(client.agentNewSession).toHaveBeenCalledExactlyOnceWith(expect.any(String), "model-b");
    expect(client.agentSend).toHaveBeenCalledTimes(1);
  });

  it("先展示首页提交的内容，宿主确认后只发送一次", async () => {
    let finishWorkspace!: (cwd: string) => void;
    vi.mocked(client.agentPrepareTaskWorkspace).mockImplementationOnce(() => new Promise(resolve => { finishWorkspace = resolve; }));
    await start();
    const send = screen.getByRole("button", { name: "发送专家任务" });
    fireEvent.click(send);
    fireEvent.click(send);
    expect(screen.getByText("my unsent task", { selector: '[role="status"]' })).toBeVisible();
    expect(client.agentPrepareTaskWorkspace).toHaveBeenCalledTimes(1);
    expect(client.agentNewSession).not.toHaveBeenCalled();
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(useSessionsStore.getState().currentSessionId).toBeNull();

    await act(async () => { finishWorkspace("/workspace/Tasks/new-task"); });
    await screen.findByText("已进入会话");
    expect(screen.queryByText("my unsent task", { selector: '[role="status"]' })).toBeNull();
    expect(client.agentNewSession).toHaveBeenCalledTimes(1);
    expect(client.agentSend).toHaveBeenCalledTimes(1);
  });
  it("准备工作区期间取消立即回到编辑，迟到目录不会创建会话", async () => {
    let finishWorkspace!: (cwd: string) => void;
    vi.mocked(client.agentPrepareTaskWorkspace).mockImplementationOnce(() => new Promise(resolve => { finishWorkspace = resolve; }));
    await start();
    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await waitFor(() => expect(client.agentPrepareTaskWorkspace).toHaveBeenCalledOnce());
    expect(screen.getByText("my unsent task", { selector: '[role="status"]' })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "取消创建" }));
    await waitFor(() => expect(screen.queryByText("my unsent task", { selector: '[role="status"]' })).toBeNull());
    expect(client.agentNewSession).not.toHaveBeenCalled();
    expect(client.agentSend).not.toHaveBeenCalled();
    await act(async () => { finishWorkspace("/workspace/Tasks/late"); });
    expect(client.agentNewSession).not.toHaveBeenCalled();
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(client.agentDeleteSession).not.toHaveBeenCalled();
    expect(useSessionsStore.getState().currentSessionId).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await screen.findByText("已进入会话");
    expect(client.agentNewSession).toHaveBeenCalledTimes(1);
    expect(client.agentSend).toHaveBeenCalledTimes(1);
  });
  it("会话创建期间取消：界面先恢复，迟到会话被清理且不发送首条消息", async () => {
    let complete!: (id: string) => void;
    vi.mocked(client.agentPrepareTaskWorkspace).mockResolvedValueOnce("/workspace/Tasks/cancelled");
    vi.mocked(client.agentNewSession).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    await start();
    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "取消创建" }));
    await waitFor(() => expect(screen.queryByText("my unsent task", { selector: '[role="status"]' })).toBeNull());
    expect(useSessionsStore.getState().currentSessionId).toBeNull();
    await act(async () => { complete("late-cancelled-session"); });
    await waitFor(() => expect(client.agentDeleteSession).toHaveBeenCalledWith("late-cancelled-session", "/workspace/Tasks/cancelled"));
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(useSessionsStore.getState().currentSessionId).toBeNull();
    expect(screen.queryByText("已进入会话")).toBeNull();
  });
  it("专家绑定等待期间取消：绑定返回后再清理未开始会话", async () => {
    let resolveBinding!: (value: boolean) => void;
    vi.mocked(client.agentSetSessionExpert).mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveBinding = resolve; }));
    await start();
    fireEvent.click(screen.getByRole("button", { name: "输入菜单选择专家" }));
    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await waitFor(() => expect(client.agentSetSessionExpert).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "取消创建" }));
    await waitFor(() => expect(screen.queryByText("my unsent task", { selector: '[role="status"]' })).toBeNull());
    expect(client.agentDeleteSession).not.toHaveBeenCalled();
    await act(async () => { resolveBinding(true); });
    await waitFor(() => expect(client.agentDeleteSession).toHaveBeenCalledWith("new-session", expect.stringMatching(/^\/workspace\/Tasks\//)));
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(usePendingExpertStore.getState().expert?.name).toBe("Review");
    expect(useSessionsStore.getState().currentSessionId).toBeNull();
  });
  it("专家会话信息等待期间取消：信息返回后才清理未开始会话", async () => {
    let resolveInfo!: (value: Awaited<ReturnType<typeof client.agentSessionInfo>>) => void;
    vi.mocked(client.agentSessionInfo).mockImplementationOnce(() => new Promise(resolve => { resolveInfo = resolve; }));
    await start();
    fireEvent.click(screen.getByRole("button", { name: "输入菜单选择专家" }));
    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await waitFor(() => expect(client.agentSessionInfo).toHaveBeenCalledWith("new-session"));
    fireEvent.click(screen.getByRole("button", { name: "取消创建" }));
    await waitFor(() => expect(screen.queryByText("my unsent task", { selector: '[role="status"]' })).toBeNull());
    expect(client.agentDeleteSession).not.toHaveBeenCalled();
    expect(client.agentSetSessionExpert).not.toHaveBeenCalled();
    await act(async () => { resolveInfo({ model: "model-b" } as never); });
    await waitFor(() => expect(client.agentDeleteSession).toHaveBeenCalledWith("new-session", expect.stringMatching(/^\/workspace\/Tasks\//)));
    expect(client.agentSetSessionExpert).not.toHaveBeenCalled();
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(usePendingExpertStore.getState().expert?.name).toBe("Review");
    expect(useSessionsStore.getState().currentSessionId).toBeNull();
    expect(screen.queryByText("已进入会话")).toBeNull();
  });
  it("取消后立即重试：新任务正常进入会话，旧请求迟到只清理旧会话", async () => {
    let completeLate!: (id: string) => void;
    vi.mocked(client.agentNewSession)
      .mockImplementationOnce(() => new Promise(resolve => { completeLate = resolve; }))
      .mockResolvedValueOnce("retry-session");
    await start();
    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "取消创建" }));
    await waitFor(() => expect(screen.queryByText("my unsent task", { selector: '[role="status"]' })).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await screen.findByText("已进入会话");
    expect(client.agentNewSession).toHaveBeenCalledTimes(2);
    expect(client.agentSend).toHaveBeenCalledExactlyOnceWith("retry-session", "my unsent task", [], "my unsent task", expect.any(String));
    expect(client.agentDeleteSession).not.toHaveBeenCalled();
    expect(useSessionsStore.getState().currentSessionId).toBe("retry-session");

    await act(async () => { completeLate("late-first-session"); });
    await waitFor(() => expect(client.agentDeleteSession).toHaveBeenCalledExactlyOnceWith("late-first-session", expect.stringMatching(/^\/workspace\/Tasks\//)));
    expect(client.agentSend).toHaveBeenCalledTimes(1);
    expect(useSessionsStore.getState().currentSessionId).toBe("retry-session");
    expect(screen.getByText("已进入会话")).toBeVisible();
  });
  it("组织恢复请求持续等待时，个人模型任务仍可初始化并发送", async () => {
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === "org_session") return new Promise(() => {});
      return command === "notification_take_pending_opens" ? [] : null;
    });
    await start();
    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledWith(
      "new-session", "my unsent task", [], "my unsent task", expect.any(String),
    ));
    expect(client.internalReload).not.toHaveBeenCalled();
  });
  it("创建期间保留发送时的知识来源，后续首页选择不会被消费", async () => {
    let complete!: (id: string) => void;
    vi.mocked(client.agentNewSession).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    await start();
    act(() => useKnowledgeStore.getState().setDefaultSources(["personal"]));
    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await waitFor(() => expect(client.agentNewSession).toHaveBeenCalled());
    act(() => useKnowledgeStore.getState().setDefaultSources(["organization"]));
    await act(async () => { complete("snapshot-task"); });
    expect(useKnowledgeStore.getState().sessionSources["snapshot-task"]).toEqual(["personal"]);
    expect(useKnowledgeStore.getState().defaultSources).toEqual(["organization"]);
  });
  it("组织来源任务创建期间发生身份变化，保留输入且不在新身份下发送", async () => {
    let complete!: (id: string) => void;
    vi.mocked(client.agentNewSession).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    await start();
    act(() => useKnowledgeStore.getState().setDefaultSources(["organization"]));
    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await waitFor(() => expect(client.agentNewSession).toHaveBeenCalled());
    act(() => useOrgSessionStore.getState().clearSession());
    await act(async () => { complete("obsolete-org-task"); });
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(client.agentDeleteSession).toHaveBeenCalledWith("obsolete-org-task", expect.any(String));
    expect(useSessionsStore.getState().currentSessionId).toBeNull();
    expect(screen.getAllByRole("alert").some(alert => alert.textContent?.includes("组织账号或权限已改变"))).toBe(true);
  });
  it("创建期间打开历史会话，迟到的新任务在后台发送且不抢走页面", async () => {
    let complete!: (id: string) => void;
    vi.mocked(client.agentNewSession).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    vi.mocked(sessionCatalog).mockResolvedValue([{ sessionId: "history-A", title: "History", cwd: "/workspace/A", currentModelId: "model-a" }]);
    await start();
    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await waitFor(() => expect(client.agentNewSession).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "打开历史 A" }));
    await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("history-A"));
    expect(screen.queryByText("my unsent task", { selector: '[role="status"]' })).toBeNull();
    await act(async () => { complete("late-new-session"); });
    await waitFor(() => expect(client.agentSend).toHaveBeenCalled());
    expect(vi.mocked(client.agentSend).mock.calls.slice(-1)[0]?.[0]).toBe("late-new-session");
    expect(useSessionsStore.getState().currentSessionId).toBe("history-A");
    expect(useSessionStore.getState().sessionId).toBe("history-A");
    expect(useSessionStore.getState().transcripts["late-new-session"].messages.some(message => message.parts.some(part => part.kind === "text" && part.text === "my unsent task"))).toBe(true);
  });
  it("waits for the native binding ACK before showing the task or sending its persona", async () => {
    let resolve!: (value:boolean)=>void;
    vi.mocked(client.agentSetSessionExpert).mockImplementationOnce(()=>new Promise<boolean>(accept=>{resolve=accept;}));
    await start(); fireEvent.click(screen.getByRole("button",{name:"输入菜单选择专家"})); fireEvent.click(screen.getByRole("button",{name:"发送专家任务"}));
    await waitFor(()=>expect(client.agentSetSessionExpert).toHaveBeenCalledWith("new-session","Review","Review","local",undefined,"/fixture/agents/review.md","---\nname: Review\n---\nVerify the task"));
    expect(client.agentSend).not.toHaveBeenCalled(); expect(useSessionsStore.getState().currentSessionId).not.toBe("new-session");
    expect(usePendingExpertStore.getState().expert?.name).toBe("Review");
    await act(async()=>{resolve(true);});
    await waitFor(()=>expect(client.agentSend).toHaveBeenCalled());
    expect(client.agentNewSession).toHaveBeenCalledWith(expect.any(String), "model-a", undefined, undefined, expect.objectContaining({ raw: "---\nname: Review\n---\nVerify the task", path: "/fixture/agents/review.md" }));
    expect(vi.mocked(client.agentSend).mock.calls[0][1]).not.toContain("Verify the task");
    expect(usePendingExpertStore.getState().expert).toBeNull();
    expect(useSessionsStore.getState().independent.find(session=>session.sessionId==="new-session")?.expertName).toBe("Review");
  });
  it("a binding error preserves pending selection and never sends the user prompt", async () => {
    vi.mocked(client.agentSetSessionExpert).mockRejectedValueOnce(new Error("专家配置已更新，请重新选择"));
    await start(); fireEvent.click(screen.getByRole("button",{name:"输入菜单选择专家"})); fireEvent.click(screen.getByRole("button",{name:"发送专家任务"}));
    await waitFor(()=>expect(client.agentDeleteSession).toHaveBeenCalledWith("new-session",expect.stringMatching(/^\/workspace\/Tasks\//)));
    expect(client.agentSend).not.toHaveBeenCalled(); expect(usePendingExpertStore.getState().expert?.name).toBe("Review");
    expect(screen.getAllByRole("alert").some(alert => alert.textContent?.includes("专家配置已更新"))).toBe(true);
  });
});

it("默认任务使用不同的独立目录，手动选择保留用户指定的位置", async () => {
  vi.mocked(client.agentNewSession).mockResolvedValueOnce("task-1").mockResolvedValueOnce("task-2").mockResolvedValueOnce("task-3").mockResolvedValueOnce("task-4");
  await start();
  fireEvent.click(screen.getByRole("button", {name:"发送专家任务"}));
  await screen.findByText("已进入会话");
  const firstCwd = useSessionsStore.getState().independent.find(s => s.sessionId === "task-1")?.cwd;
  expect(firstCwd).toMatch(/^\/workspace\/Tasks\//);
  fireEvent.click(screen.getByRole("button", {name:"从任务新建"}));
  fireEvent.click(screen.getByRole("button", {name:"发送专家任务"}));
  await screen.findByText("已进入会话");
  const secondCwd = useSessionsStore.getState().independent.find(s => s.sessionId === "task-2")?.cwd;
  expect(secondCwd).toMatch(/^\/workspace\/Tasks\//);
  expect(secondCwd).not.toBe(firstCwd);
  fireEvent.click(screen.getByRole("button", {name:"从任务新建"}));
  fireEvent.click(screen.getByRole("button", {name:"新任务选择 C"}));
  fireEvent.click(screen.getByRole("button", {name:"发送专家任务"}));
  await screen.findByText("已进入会话");
  expect(client.agentPrepareTaskWorkspace).toHaveBeenCalledTimes(2);
  expect(useSessionsStore.getState().independent.find(s => s.sessionId === "task-3")?.cwd).toBe("/workspace/C");
  expect(useSessionsStore.getState().independent.find(s => s.sessionId === "task-1")?.cwd).toBe(firstCwd);
  fireEvent.click(screen.getByRole("button", {name:"从任务新建"}));
  fireEvent.click(screen.getByRole("button", {name:"发送专家任务"}));
  await screen.findByText("已进入会话");
  const fourthCwd = useSessionsStore.getState().independent.find(s => s.sessionId === "task-4")?.cwd;
  expect(fourthCwd).toMatch(/^\/workspace\/Tasks\//);
  expect(fourthCwd).not.toBe(firstCwd);
  expect(fourthCwd).not.toBe(secondCwd);
});

it("目录准备失败时保留首页，重试使用同一请求避免生成多个默认目录", async () => {
  vi.mocked(client.agentPrepareTaskWorkspace).mockRejectedValueOnce(new Error("目录暂不可用"));
  await start();
  fireEvent.click(screen.getByRole("button", {name:"发送专家任务"}));
  await waitFor(() => expect(screen.getAllByRole("alert").some(a => a.textContent?.includes("目录暂不可用"))).toBe(true));
  expect(client.agentNewSession).not.toHaveBeenCalled();
  const firstId = vi.mocked(client.agentPrepareTaskWorkspace).mock.calls[0][0];
  fireEvent.click(screen.getByRole("button", {name:"发送专家任务"}));
  await screen.findByText("已进入会话");
  expect(vi.mocked(client.agentPrepareTaskWorkspace).mock.calls[1][0]).toBe(firstId);
});


it("历史 A 与下一任务 B/C 分离，最终新任务真正绑定 C", async () => {
  vi.mocked(sessionCatalog).mockResolvedValue([{sessionId:"history-A",title:"History",cwd:"/workspace/A",currentModelId:"model-a"}]);
  await start();
  fireEvent.click(screen.getByRole("button", {name:"新任务选择 B"}));
  expect(screen.getByTestId("new-task-cwd")).toHaveTextContent("/workspace/B");
  fireEvent.click(screen.getByRole("button", {name:"打开历史 A"}));
  expect(await screen.findByTestId("session-cwd")).toHaveTextContent("/workspace/A");
  await waitFor(() => expect(client.agentRecoverSession).toHaveBeenLastCalledWith("history-A", "/workspace/A"));
  fireEvent.click(screen.getByRole("button", {name:"从任务新建"}));
  expect(await screen.findByTestId("new-task-cwd")).toHaveTextContent("/workspace/B");
  fireEvent.click(screen.getByRole("button", {name:"新任务选择 C"}));
  fireEvent.click(screen.getByRole("button", {name:"打开历史 A"}));
  expect(await screen.findByTestId("session-cwd")).toHaveTextContent("/workspace/A");
  fireEvent.click(screen.getByRole("button", {name:"从任务新建"}));
  expect(await screen.findByTestId("new-task-cwd")).toHaveTextContent("/workspace/C");
  fireEvent.click(screen.getByRole("button", {name:"发送专家任务"}));
  await waitFor(() => expect(client.agentNewSession).toHaveBeenLastCalledWith("/workspace/C", "model-a"));
  expect(useSessionsStore.getState().independent.find(item => item.sessionId === "new-session")?.cwd).toBe("/workspace/C");
});

describe("team project start admission", () => {
  async function openTeam() {
    await start();
    act(() => useOrgSessionStore.setState({ session: { loggedIn: true, accountGeneration: 7, user: { id: "c", username: "c", displayName: "C", role: "member", clearance: 0 } }, boundaryRevision: 1 }));
    fireEvent.click(screen.getByRole("button", { name: "打开团队项目入口" }));
    await waitFor(() => expect(teamEntry.start).not.toBeNull());
  }
  const run = { id: "run", actorId: "c", taskId: "task", sessionId: "original", status: "completed" as const,
    summary: "", modelId: "model-a", expertName: null, expertVersion: null, updatedAt: 1 };
  it.each(["restored", "original"])("opens the exact authorized %s execution, even if a personal task has the same title", async sessionId => {
    vi.mocked(sessionCatalog).mockResolvedValue([sessionId, "private"].map(id => ({
      sessionId: id, title: "Review", cwd: "/workspace/" + id, currentModelId: "model-a",
    })));
    await openTeam();
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === "org_project_request") return { ...teamProject, runs: [run] };
      if (command === "work_backup_resolve_execution") return "restored";
      return command === "group_list" ? [] : null;
    });
    await act(async () => teamEntry.open!(teamProject, run));
    if (sessionId === "restored") {
      expect(invoke).toHaveBeenCalledWith("work_backup_resolve_execution", {
        sessionId: "original", projectId: "project", taskId: "task",
      });
    } else expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === "work_backup_resolve_execution")).toBe(false);
    expect(client.agentRecoverSession).toHaveBeenCalledWith(sessionId, "/workspace/" + sessionId);
    expect(useSessionsStore.getState().currentSessionId).toBe(sessionId);
  });
  it.each([["viewer", "c"], ["admin", "other"]])("does not resolve another user's or read-only execution (%s/%s)", async (role, actorId) => {
    await openTeam();
    vi.mocked(invoke).mockImplementation(async command => command === "org_project_request"
      ? { ...teamProject, role, runs: [{ ...run, actorId }] } : null);
    await act(async () => { await expect(teamEntry.open!(teamProject, run)).rejects.toThrow("共享报告"); });
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === "work_backup_resolve_execution")).toBe(false);
    expect(client.agentRecoverSession).not.toHaveBeenCalled();
  });
  it("prevents switching accounts during lookup from opening the restored execution", async () => {
    await openTeam();
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === "org_project_request") return { ...teamProject, runs: [run] };
      if (command === "work_backup_resolve_execution") {
        useOrgSessionStore.setState({ boundaryRevision: 2 });
        return "restored";
      }
      return command === "group_list" ? [] : null;
    });
    await act(async () => { await expect(teamEntry.open!(teamProject, run)).rejects.toThrow("组织身份或权限已变化"); });
    expect(client.agentFindSessionSummary).not.toHaveBeenCalledWith("restored");
    expect(client.agentRecoverSession).not.toHaveBeenCalled();
  });
  it("checks quota before creating a session or transferring responsibility", async () => {
    await openTeam();
    const now = new Date();
    const date = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,"0")}-${String(now.getDate()).padStart(2,"0")}`;
    localStorage.setItem("echoagent.quota", JSON.stringify({ period: "daily", tokenLimit: 1, enforcement: "block" }));
    localStorage.setItem("echoagent.usage", JSON.stringify([{ date, modelId: "model-a", promptTokens: 10, completionTokens: 0, ts: Date.now() }]));
    await act(async () => { await expect(teamEntry.start!(teamProject, teamProject.tasks[0], "model-a")).rejects.toThrow("配额不足"); });
    expect(client.agentNewSession).not.toHaveBeenCalled();
    expect(vi.mocked(invoke).mock.calls.some(([command, args]) => command === "org_project_request" && (args as any)?.action === "claimTask")).toBe(false);
  });
  it("prepares a real session before a versioned claim and sends only after the claim succeeds", async () => {
    await openTeam();
    vi.mocked(client.agentSessionInfo).mockResolvedValue({ model: "model-a" } as never);
    vi.mocked(invoke).mockImplementation(async (command, args: any) => {
      if (command === "org_project_request" && args?.action === "claimTask") return teamProject;
      return command === "notification_take_pending_opens" ? [] : null;
    });
    let execution: string | undefined;
    await act(async () => { execution = await teamEntry.start!(teamProject, teamProject.tasks[0], "model-a"); });
    expect(execution).toBe("new-session");
    const claimIndex = vi.mocked(invoke).mock.calls.findIndex(([command, args]) => command === "org_project_request" && (args as any)?.action === "claimTask");
    expect(claimIndex).toBeGreaterThanOrEqual(0);
    expect(vi.mocked(invoke).mock.invocationCallOrder[claimIndex]).toBeGreaterThan(vi.mocked(client.agentNewSession).mock.invocationCallOrder[0]);
    await waitFor(() => expect(client.agentSend).toHaveBeenCalled());
  });
  it("reports an uncertain claim without pretending responsibility was unchanged or sending a duplicate", async () => {
    await openTeam();
    vi.mocked(invoke).mockImplementation(async (command, args: any) => {
      if (command === "org_project_request" && args?.action === "claimTask") throw new Error("连接中断");
      return command === "notification_take_pending_opens" ? [] : null;
    });
    await act(async () => { await expect(teamEntry.start!(teamProject, teamProject.tasks[0], "model-a")).rejects.toThrow("接手结果未确认"); });
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(client.agentDeleteSession).toHaveBeenCalledWith("new-session", expect.any(String));
  });

});
