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
import { usePermissionModeStore } from "@/stores/permission-mode-store";
import { resetOrgSessionMirror, useOrgSessionStore } from "@/stores/org-session-store";


import { usePendingExpertStore } from "@/stores/pending-expert-store";
const auth = { ready:true,runtimeReady:true,synchronized:true,providers:["model-a"],runtimeModels:["model-a"],defaultModelId:"model-a",queueAuthority:"auth-v1" };
const grantRecipient = { modelId: "model-a", authority: "auth-v1", boundary: 1 };
beforeEach(() => {
  usePermissionModeStore.setState(usePermissionModeStore.getInitialState());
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
    expect(client.agentNewSession).toHaveBeenCalledExactlyOnceWith(expect.any(String), "model-b", undefined, "ask");
    expect(client.agentSend).toHaveBeenCalledTimes(1);
  });

  it("创建中再次点新建任务保留等待预览，宿主确认后只发送一次", async () => {
    let finishWorkspace!: (cwd: string) => void;
    vi.mocked(client.agentPrepareTaskWorkspace).mockImplementationOnce(() => new Promise(resolve => { finishWorkspace = resolve; }));
    await start();
    const send = screen.getByRole("button", { name: "发送专家任务" });
    fireEvent.click(send);
    fireEvent.click(send);
    fireEvent.click(screen.getByRole("button", { name: "返回首页新建" }));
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
  it("会话创建超时后结束等待，允许重试并只发送一次首条消息", async () => {
    let rejectCreation!: (error: Error) => void;
    vi.mocked(client.agentNewSession)
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectCreation = reject; }))
      .mockResolvedValueOnce("retry-session");
    await start();
    const send = screen.getByRole("button", { name: "发送专家任务" });
    fireEvent.click(send);
    await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledOnce());
    expect(screen.getByText("my unsent task", { selector: '[role="status"]' })).toBeVisible();

    const timeout = "创建 Agent 会话超时（45 秒），请重试";
    await act(async () => { rejectCreation(new Error(timeout)); });
    expect(screen.queryByText("my unsent task", { selector: '[role="status"]' })).not.toBeInTheDocument();
    expect(screen.getByText(timeout, { selector: '[role="alert"]' })).toBeVisible();
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(useSessionsStore.getState().currentSessionId).toBeNull();

    fireEvent.click(send);
    await screen.findByText("已进入会话");
    const workspaceCalls = vi.mocked(client.agentPrepareTaskWorkspace).mock.calls;
    expect(workspaceCalls).toHaveLength(2);
    expect(workspaceCalls[1]).toEqual(workspaceCalls[0]);
    expect(client.agentSend).toHaveBeenCalledExactlyOnceWith("retry-session", "my unsent task", [], "my unsent task", expect.any(String));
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
  it("创建任务时校验所示默认权限，迟到的默认值变动不覆盖已创建任务", async () => {
    let complete!: (id: string) => void;
    vi.mocked(client.agentNewSession).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    await start();
    const defaults = { autoModeAvailable: true, alwaysApproveAvailable: true, locked: false, runtimeSyncState: "offline" } as const;
    act(() => usePermissionModeStore.getState().setStatus({
      ...defaults, permissionMode: "auto", configuredPermissionMode: "auto", modeRevision: 1,
    }));
    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledWith(expect.any(String), "model-a", undefined, "auto"));
    act(() => usePermissionModeStore.getState().setStatus({
      ...defaults, permissionMode: "ask", configuredPermissionMode: "ask", modeRevision: 2,
    }));
    await act(async () => { complete("snapshot-task"); });
    expect(useSessionsStore.getState().independent.find(task => task.sessionId === "snapshot-task")?.permissionMode).toBe("auto");
    expect(usePermissionModeStore.getState().capabilityStatus?.permissionMode).toBe("ask");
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
  it("创建中从历史会话点新建任务会回到等待预览", async () => {
    let complete!: (id: string) => void;
    vi.mocked(client.agentNewSession).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    vi.mocked(sessionCatalog).mockResolvedValue([{ sessionId: "history-A", title: "History", cwd: "/workspace/A", currentModelId: "model-a" }]);
    await start();
    fireEvent.click(screen.getByRole("button", { name: "发送专家任务" }));
    await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "打开历史 A" }));
    await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("history-A"));

    fireEvent.click(screen.getByRole("button", { name: "返回首页新建" }));
    expect(screen.getByText("my unsent task", { selector: '[role="status"]' })).toBeVisible();
    expect(client.agentSend).not.toHaveBeenCalled();

    await act(async () => { complete("resumed-task"); });
    await screen.findByText("已进入会话");
    expect(useSessionsStore.getState().currentSessionId).toBe("resumed-task");
    expect(client.agentSend).toHaveBeenCalledExactlyOnceWith("resumed-task", "my unsent task", [], "my unsent task", expect.any(String));
  });
  it("waits for the native binding ACK before showing the task or sending its persona", async () => {
    let resolve!: (value:boolean)=>void;
    vi.mocked(client.agentSetSessionExpert).mockImplementationOnce(()=>new Promise<boolean>(accept=>{resolve=accept;}));
    await start(); fireEvent.click(screen.getByRole("button",{name:"输入菜单选择专家"})); fireEvent.click(screen.getByRole("button",{name:"发送专家任务"}));
    await waitFor(()=>expect(client.agentSetSessionExpert).toHaveBeenCalledWith("new-session","/fixture/agents/review.md","Review","local",undefined,"/fixture/agents/review.md","---\nname: Review\n---\nVerify the task"));
    expect(client.agentSend).not.toHaveBeenCalled(); expect(useSessionsStore.getState().currentSessionId).not.toBe("new-session");
    expect(usePendingExpertStore.getState().expert?.name).toBe("Review");
    await act(async()=>{resolve(true);});
    await waitFor(()=>expect(client.agentSend).toHaveBeenCalled());
    expect(client.agentNewSession).toHaveBeenCalledWith(expect.any(String), "model-a", undefined, "ask", expect.objectContaining({ raw: "---\nname: Review\n---\nVerify the task", path: "/fixture/agents/review.md" }));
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
  await waitFor(() => expect(client.agentNewSession).toHaveBeenLastCalledWith("/workspace/C", "model-a", undefined, "ask"));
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
  it.each(["manual", "title", "automatic", "automatic-full", "image"])("preflights a one-time task before claim and sends only an explicit full-read command (%s)", async mode => {
    await openTeam();
    const session = useOrgSessionStore.getState().session!;
    act(() => useOrgSessionStore.setState({ hydrated: true, session: { ...session,
      serverUrl: "https://example.invalid", organizationMemoryEnabled: true,
      bootstrap: { apiVersion: 1, user: session.user!, scopes: [{ id: "scope", kind: "team", name: "团队" }], policy: {}, serverTime: 1 },
    } }));
    const fullTaskDocuments = mode === "manual" || mode === "image" || mode === "automatic-full";
    const ref = { messageId: "m", revision: 3, fileId: "f" };
    const task = { ...teamProject.tasks[0], title: mode === "manual" ? "/json 核对" : "/read-all 核对",
      assigneeId: "c", executor: "echo", chatFileInputs: [{ ...ref, name: mode === "image" ? "图.png" : "表.txt",
        size: 3, mime: mode === "image" ? "image/png" : "text/plain" }] };
    const project = { ...teamProject, tasks: [task], executionLeases: true, projectTaskChatFiles: true };
    const capability = { background: true, fullTaskDocuments, ...(mode.startsWith("automatic") && {
      autoGrant: { id: "grant", deviceId: "device", assertCurrent: vi.fn(),
        recipient: { ...grantRecipient }, verifyRecipient: vi.fn(async () => {}) },
    }) };
    vi.mocked(invoke).mockImplementation(async (command, args: any) => {
      if (command === "agent_set_knowledge_sources") return { personalSelected: false, personalAttached: false,
        organizationSelected: true, organizationAttached: true };
      if (command === "org_project_request" && args?.action === "claimTask") return { ...project,
        tasks: [{ ...task, revision: 2, status: "in_progress", executionBusy: true }] };
      return command === "notification_take_pending_opens" ? [] : null;
    });
    const launch = () => teamEntry.start!(project, task, "model-a", capability);
    const calls = vi.mocked(invoke).mock.calls;
    if (mode === "automatic-full" || mode === "image") {
      await act(async () => { await expect(launch()).rejects.toThrow(mode === "image" ? "仅支持" : "自动执行"); });
      expect(client.agentNewSession).not.toHaveBeenCalled();
      expect(calls.some(([cmd, args]) => cmd === "agent_send" || (args as any)?.action === "claimTask")).toBe(false);
      return;
    }
    const realClient = await vi.importActual<typeof client>("@/lib/agent-client");
    realClient.invalidateAgentKnowledgeSourceSync();
    vi.mocked(client.agentSend).mockImplementationOnce(realClient.agentSend);
    await act(async () => { await expect(launch()).resolves.toBe("new-session"); });
    const preflight = calls.findIndex(([cmd]) => cmd === "org_preflight_task_documents");
    const claim = calls.findIndex(([cmd, args]) => cmd === "org_project_request" && (args as any)?.action === "claimTask");
    const send = calls.findIndex(([cmd]) => cmd === "agent_send");
    expect(preflight).toBeGreaterThanOrEqual(0);
    expect(calls[preflight][1]).toEqual({ expectedGeneration: 7, sessionId: "new-session", names: ["表.txt"], full: fullTaskDocuments });
    expect(claim).toBeGreaterThan(preflight);
    expect((calls[claim][1] as any).body).toEqual({ expectedRevision: 1, sessionId: "new-session", chatFileInputs: [ref],
      ...(mode === "automatic" && { grantId: "grant", deviceId: "device" }) });
    expect(send).toBeGreaterThan(claim);
    if (mode === "automatic") expect(calls[send][1]).toMatchObject({ expectedRecipient: { modelId: "model-a", authority: "auth-v1" } });
    if (fullTaskDocuments) expect(calls[send][1]).toMatchObject({ promptCommand: "/read-all", displayText: "/read-all 项目任务「/json 核对」" });
    else expect(calls[send][1]).not.toHaveProperty("promptCommand");
  });
  it.each(["revoke", "unlink", "after-claim", "redirect", "redirect-after-claim", "session-model"])("rechecks local execution authority on %s", async reason => {
    await openTeam();
    const account = JSON.stringify([null, "c"]);
    const local = { id: "local", sharedProjects: { [account]: teamProject.id }, tasks: [], conversations: [], assets: [] };
    act(() => useProjectsStore.setState({ projects: [local as never] }));
    let approved = true;
    let claims = 0;
    if (reason === "session-model") vi.mocked(client.agentSessionInfo).mockResolvedValueOnce({ model: "model-b" } as never);
    const verifyRecipient = async () => {
      if (reason === "redirect" || (reason === "redirect-after-claim" && claims)) throw new Error("模型连接已变化");
    };
    const assertCurrent = () => { if (!approved) throw new Error("执行授权已变化"); };
    vi.mocked(invoke).mockImplementation(async (command, args: any) => {
      if (command === "org_preflight_task_documents") {
        expect(args).toMatchObject({ names: ["input.txt"], full: false });
        if (reason === "revoke") approved = false;
        if (reason === "unlink") useProjectsStore.setState({ projects: [] });
      }
      if (command === "org_project_request" && args?.action === "claimTask") {
        claims++;
        if (reason === "after-claim") approved = false;
        return teamProject;
      }
      return command === "notification_take_pending_opens" ? [] : null;
    });
    await act(async () => {
      await expect(teamEntry.start!(teamProject, teamProject.tasks[0], "model-a", {
        localProjectId: "local", autoGrant: { id: "approval", deviceId: "device", assertCurrent,
          recipient: { ...grantRecipient }, verifyRecipient },
        options: { cwd: null, expectedPermissionMode: "ask", prepareAttachments: async () => ["/data/input.txt"] },
      })).rejects.toThrow(/已变化/);
    });
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "org_preflight_task_documents")).toHaveLength(reason === "session-model" ? 0 : 1);
    expect(claims).toBe(reason.endsWith("after-claim") ? 1 : 0);
    expect(client.agentSend).not.toHaveBeenCalled();
    if (reason.endsWith("after-claim")) expect(client.agentDeleteSession).not.toHaveBeenCalled();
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
