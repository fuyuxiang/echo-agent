import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps, ReactNode } from "react";
import type { StartTeamWork, TeamProjectSnapshot, TeamTask } from "@/lib/team-project-client";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/kb-source-storage", () => ({ hydrateKnowledgeSources: vi.fn(async () => {}) }));
vi.mock("@/lib/artifact-catalog", async original => ({ ...await original<object>(), indexTaskArtifacts: vi.fn() }));
vi.mock("@/stores/projects-store", async (original) => ({
  ...await original<object>(), hydrateProjectsFromBackend: vi.fn(async () => {}),
}));
vi.mock("@/components/ThemeProvider", () => ({ ThemeProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/TitleBar", () => ({ TitleBar: () => null }));
vi.mock("@/components/HomePage", () => ({HomePage: () => <div>首页</div>}));
const teamStart = vi.hoisted(() => vi.fn<(start?: StartTeamWork) => void>());
vi.mock("@/components/PlaceholderPage", () => ({PlaceholderPage: (props: ComponentProps<typeof import("@/components/PlaceholderPage").PlaceholderPage>) => {
  teamStart(props.onStartTeamWork);
  return <button onClick={() => void props.onStartProjectConversation?.("project-no-cwd", "项目任务", "model-a", {
    cwd: useProjectsStore.getState().projects[0]?.cwd ?? null,
    expectedPermissionMode: "ask",
    teamContext: useProjectsStore.getState().projects[0]?.originShared,
  }).catch(error => props.onToast?.(`发送失败：${String(error).replace(/^Error:\s*/, "")}`))}>发送项目草稿</button>; }}));
vi.mock("@/components/TasksPanel", () => ({ TasksPanel: () => null }));
vi.mock("@/components/TopbarActions", () => ({ TopbarActions: () => null }));
vi.mock("@/components/FolderTrustDialog", () => ({ FolderTrustDialog: () => null }));
vi.mock("@/components/Sidebar", () => ({Sidebar: (props: ComponentProps<typeof import("@/components/Sidebar").Sidebar>) => <aside>
  <button onClick={() => props.onNavigate?.("项目")}>查看项目</button>
  <button onClick={() => props.onNewSession()}>返回首页</button>
</aside>}));
vi.mock("@/components/ChatView", () => ({ ChatView: (props: ComponentProps<typeof import("@/components/ChatView").ChatView>) => <div>已进入会话<span data-testid="session-cwd">{props.cwd}</span><button onClick={props.onNewTask}>从任务新建</button></div> }));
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
  agentPrepareTaskWorkspace: vi.fn(async () => "/workspace/Tasks/default-task"),
  agentNewSession: vi.fn(async () => "new-session"),
  agentDeleteSession: vi.fn(async () => ({})),
  agentSessionInfo: vi.fn(async () => ({ model: "model-a" })),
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
  resetOrgSessionMirror();
  useKnowledgeStore.setState({ defaultSources: [], defaultOrganizationScopeIds: [], sessionSources: {}, sessionOrganizationScopeIds: {} });
  useSessionsStore.setState(useSessionsStore.getInitialState()); useSessionStore.setState(useSessionStore.getInitialState());
  useProjectsStore.setState({ ...useProjectsStore.getInitialState(), projects: [] }); usePendingExpertStore.getState().clear();
  vi.mocked(client.agentInit).mockResolvedValue({ ok:true,cwd:"/workspace",auth } as never);
  vi.mocked(client.agentAuthStatus).mockResolvedValue(auth);
  vi.mocked(client.providersList).mockResolvedValue({providers:[],models:[{modelId:"model-a",name:"Model A",providerId:"p"}]} as never);
  vi.mocked(sessionCatalog).mockResolvedValue([]);
  vi.mocked(client.agentNewSession).mockReset().mockResolvedValue("new-session");
  vi.mocked(client.agentPrepareTaskWorkspace).mockReset().mockImplementation(async id => `/workspace/Tasks/${id}`);
  vi.mocked(invoke).mockImplementation(async command => ["notification_take_pending_opens"].includes(String(command)) ? [] : null);
});
async function start() {
  useProjectsStore.setState({projects:[{id:"project-no-cwd",name:"Project",createdAt:"2026-10-26T00:00:00Z",connectors:[],experts:[],skills:[],assets:[],members:[],plans:[],tasks:[],conversations:[]}]});
  render(<App />); await screen.findByText("首页"); await waitFor(()=>expect(client.providersList).toHaveBeenCalled()); await act(async()=>{}); }


async function sendProjectDraft() {
  if (!screen.queryByRole("button", { name: "发送项目草稿" })) {
    fireEvent.click(screen.getByRole("button", { name: "查看项目" }));
  }
  fireEvent.click(await screen.findByRole("button", { name: "发送项目草稿" }));
}

describe("团队项目中的个人会话", () => {
  async function open(role: "collaborator" | "viewer") {
    await start();
    const originShared = { account: "account", projectId: "shared" };
    act(() => {
      useOrgSessionStore.getState().setSession({ loggedIn: true, accountId: "account", accountGeneration: 1 });
      useProjectsStore.setState({ projects: useProjectsStore.getState().projects.map(p => ({
        ...p, originShared, sharedProjects: { account: "shared" },
      })) });
      useKnowledgeStore.setState({ defaultSources: ["personal"] });
    });
    vi.mocked(invoke).mockImplementation(async command => command === "org_project_request" ? {
      id: "shared", role, tasks: [], assets: [], members: [],
      decisions: [{ id: "approved", content: "[约束] 只读快照", revision: 2, status: "active" }],
    } : null);
    await sendProjectDraft();
    return originShared;
  }

  it("按账号绑定，只取项目快照，不共享任务、正文或个人知识源", async () => {
    const originShared = await open("collaborator");
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledOnce());
    const calls = vi.mocked(invoke).mock.calls.filter(([name]) => name === "org_project_request");
    expect(calls).toEqual([["org_project_request", expect.objectContaining({ action: "snapshot", body: null })]]);
    expect(invoke).toHaveBeenCalledWith("org_bind_project_session", expect.objectContaining({ taskId: null, projectId: "shared" }));
    const record = useProjectsStore.getState().projects[0].conversations[0];
    expect(record.originShared).toEqual(originShared);
    expect(record.executionMemory).toEqual({ ...originShared, decisions: [{ id: "approved", revision: 2 }] });
    expect(useKnowledgeStore.getState().sessionSources[record.sessionId]).toEqual([]);
    expect(vi.mocked(client.agentSend).mock.calls[0][1]).toBe("项目任务");
    act(() => useOrgSessionStore.getState().clearSession());
    expect(useSessionsStore.getState().currentSessionId).toBeNull();
  });

  it("只读权限不能执行", async () => {
    await open("viewer");
    await screen.findByText(/项目权限不足/);
    expect(client.agentNewSession).not.toHaveBeenCalled();
    expect(client.agentSend).not.toHaveBeenCalled();
  });
});

describe("发送项目草稿与创建恢复", () => {
  it("创建期间离开项目，迟到结果注册原项目但不重新选择会话", async () => {
    await start();
    let finish!: (id: string) => void;
    vi.mocked(client.agentNewSession).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await sendProjectDraft();
    await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "返回首页" }));
    await act(async () => { finish("background-project-task"); });
    expect(useSessionsStore.getState().currentSessionId).toBeNull();
    expect(useSessionStore.getState().sessionId).toBeNull();
    expect(useProjectsStore.getState().projects[0].conversations.some(item => item.sessionId === "background-project-task")).toBe(true);
    expect(vi.mocked(client.agentSend).mock.calls[0][0]).toBe("background-project-task");
    expect(useSessionStore.getState().transcripts["background-project-task"].messages.some(message => message.role === "user")).toBe(true);
  });
  it("超时重试沿用原目录，成功后的新任务才分配另一目录", async () => {
    await start();
    vi.mocked(client.agentNewSession).mockRejectedValueOnce(new Error("创建超时，请重试"))
      .mockResolvedValueOnce("reclaimed").mockResolvedValueOnce("next-task");
    await sendProjectDraft();
    await screen.findByText(/失败：创建超时/);
    const originalCwd = vi.mocked(client.agentNewSession).mock.calls[0][0];
    await sendProjectDraft();
    await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("reclaimed"));
    expect(vi.mocked(client.agentNewSession).mock.calls[1][0]).toBe(originalCwd);
    expect(useProjectsStore.getState().projects[0].conversations.filter(c => c.sessionId === "reclaimed")).toHaveLength(1);
    await sendProjectDraft();
    await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("next-task"));
    expect(vi.mocked(client.agentNewSession).mock.calls[2][0]).not.toBe(originalCwd);
  });
  it("创建尚未完成时连续点击不会重复创建或发送首条消息", async () => {
    await start();
    let finish!: (id: string) => void;
    vi.mocked(client.agentNewSession).mockImplementationOnce(() => new Promise(resolve => {finish=resolve;}));
    await sendProjectDraft();
    await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledOnce());
    await sendProjectDraft();
    expect(client.agentNewSession).toHaveBeenCalledOnce();
    await act(async () => finish("created-once"));
    await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe("created-once"));
    expect(useProjectsStore.getState().projects[0].conversations).toHaveLength(1);
    expect(client.agentSend).toHaveBeenCalledOnce();
  });
  it("手动指定的项目目录保持固定且不分配默认目录", async () => {
    await start();
    act(() => useProjectsStore.setState({projects:useProjectsStore.getState().projects.map(project => ({...project,cwd:"/manual-repository"}))}));
    await sendProjectDraft();
    await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledWith("/manual-repository", "model-a", undefined, "ask", undefined, "project-no-cwd"));
    expect(client.agentPrepareTaskWorkspace).not.toHaveBeenCalled();
  });
});


describe("群聊交办的本机执行", () => {
  async function handoff(mode: "recover" | "offline" | "denied" | "overlap") {
    await start();
    act(() => {
      useOrgSessionStore.getState().setSession({ loggedIn: true, accountId: "account", accountGeneration: 1,
        user: { id: "me", username: "me", displayName: "Me", role: "member", clearance: 1 } });
      useProjectsStore.setState({ projects: useProjectsStore.getState().projects.map(p => ({
        ...p, sharedProjects: { account: "shared" },
      })) });
    });
    fireEvent.click(screen.getByRole("button", { name: "查看项目" }));
    await screen.findByRole("button", { name: "发送项目草稿" });
    const task: TeamTask = {id:"task", title:"汇总材料",description:"产出报告",acceptance:"来源明确",status:"pending",
      executor:"echo", assigneeId:"me", assigneeName:"Me",revision:1, updatedAt:0, sourceText:"只应出现在原生受限依据中"};
    const snapshot: TeamProjectSnapshot = {id:"shared", role:"collaborator", scopeId:"scope", name:"项目", goal:"",
      ownerId:"me",revision:1,updatedAt:1,tasks:[task],members:[],decisions:[],assets:[],events:[],executionLeases:true};
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "projects_preflight_workspace" && mode === "overlap") throw new Error("目录重叠");
      if (command !== "org_project_request") return null;
      if ((args as {action:string}).action === "claimTask") throw new Error(mode === "denied" ? "已由其他执行接手" : "network timeout");
      if (mode === "offline") throw new Error("offline");
      return {...snapshot, tasks:[{...task,status:"in_progress",revision:2,executionBusy:true,
        activeExecution:{ actorId:"me", sessionId:"new-session", expiresAt:Date.now()+60_000 }}]};
    });
    return () => teamStart.mock.lastCall![0]!(snapshot,task,"model-a", { localProjectId:"project-no-cwd",
      background:true, options:{ cwd:"/one-time",expectedPermissionMode:"ask" } });
  }

  it("接手超时后只认本机租约，启动一次且保留群聊位置", async () => {
    const launch = await handoff("recover");
    await act(async () => { expect(await launch()).toBe("new-session"); });
    await waitFor(() => expect(client.agentSend).toHaveBeenCalledOnce());
    expect(client.agentPrepareTaskWorkspace).not.toHaveBeenCalled();
    expect(vi.mocked(client.agentNewSession).mock.calls[0][0]).toBe("/one-time");
    expect(vi.mocked(client.agentSend).mock.calls[0][1]).not.toContain("只应出现在原生受限依据中");
    expect(screen.getByRole("button", {name:"发送项目草稿"})).toBeTruthy();
    expect(useSessionsStore.getState().currentSessionId).toBeNull();
    expect(useProjectsStore.getState().projects[0].conversations[0].originShared).toMatchObject({projectId:"shared",taskId:"task"});
  });

  it.each(["offline","denied","overlap"] as const)("启动中断时按远端确认状态处理本机记录 %s", async mode => {
    const launch = await handoff(mode);
    await act(async () => { await expect(launch()).rejects.toThrow(); });
    expect(client.agentSend).not.toHaveBeenCalled();
    expect(client.agentNewSession).toHaveBeenCalledTimes(mode === "overlap" ? 0 : 1);
    expect(client.agentDeleteSession).toHaveBeenCalledTimes(mode === "denied" ? 1 : 0);
    expect(useProjectsStore.getState().projects[0].conversations).toHaveLength(mode === "offline" ? 1 : 0);
  });
});
