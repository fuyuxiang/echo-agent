import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ComponentProps, ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("qrcode", () => ({ default: { toDataURL: vi.fn(async () => "data:image/png;base64,cXI=") } }));
vi.mock("@/lib/kb-source-storage", () => ({ hydrateKnowledgeSources: vi.fn(async () => {}) }));
vi.mock("@/lib/artifact-catalog", async original => ({ ...await original<object>(), indexTaskArtifacts: vi.fn() }));
vi.mock("@/stores/projects-store", async (original) => ({
  ...await original<object>(), hydrateProjectsFromBackend: vi.fn(async () => {}),
}));
vi.mock("@/components/ThemeProvider", () => ({ ThemeProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/TitleBar", () => ({ TitleBar: () => null }));
vi.mock("@/components/HomePage", () => ({HomePage: () => <div>首页</div>}));
vi.mock("@/components/PlaceholderPage", () => ({PlaceholderPage: (props: ComponentProps<typeof import("@/components/PlaceholderPage").PlaceholderPage>) =>
  <ProjectsPanel cwd="/workspace" models={[{ id: "model-a", label: "Model A" }]} defaultModelId="model-a"
    onNavigate={props.onProjectNavigate} onStartProjectConversation={props.onStartProjectConversation} onStartTeamWork={props.onStartTeamWork}
    onViewChange={props.onProjectViewChange} onShowProjectList={props.onShowProjectList}
    onOpenSession={props.onOpenSession} onOpenProjectWorkItemSession={props.onOpenProjectWorkItemSession}
    onToast={props.onToast} />}));
vi.mock("@/components/TasksPanel", () => ({ TasksPanel: () => null }));
vi.mock("@/components/TopbarActions", () => ({ TopbarActions: () => null }));
vi.mock("@/components/FolderTrustDialog", () => ({ FolderTrustDialog: () => null }));
vi.mock("@/components/Sidebar", () => ({Sidebar: (props: ComponentProps<typeof import("@/components/Sidebar").Sidebar>) => <aside>
  <button id="sidebar-projects-heading">项目列表</button>
  <output data-testid="sidebar-project-view">{props.projectView ? `${props.projectView.projectId}:${props.projectView.tab}` : "无项目"}</output>
  <button onClick={() => props.onOpenProjectDraft?.("project-no-cwd")}>新建项目对话</button>
  <button onClick={() => props.onOpenProjectDraft?.("project-b")}>新建 B 对话</button>
  <button onClick={() => props.onOpenProject?.("project-b")}>打开 B 项目</button>
  {useProjectsStore(state => state.projects).map(project => project.tasks.map(task =>
    <button key={`${project.id}:${task.id}`} onClick={() => props.onProjectAction?.({ kind: "task", projectId: project.id, taskId: task.id })}>
      打开任务详情 {task.title}
    </button>))}
  <button onClick={() => props.onSelect("work-session", "/workspace")}>从侧栏打开项目会话</button>
  <button onClick={() => props.onSelect("second-session", "/workspace")}>同项目第二个任务</button>
  <button onClick={() => props.onSelect("other-session", "/workspace")}>打开 B 的任务</button>
  <button onClick={props.onOpenAssistant}>打开我的助理</button>
  <button onClick={() => props.onNavigate?.("项目")}>查看项目</button>
  <button onClick={() => props.onNewSession()}>返回首页</button>
</aside>}));
vi.mock("@/components/ChatView", async () => {
  const { SessionHeader } = await import("@/components/SessionHeader");
  const { DeliveryCards } = await import("@/components/DeliveryCards");
  return { ChatView: (props: ComponentProps<typeof import("@/components/ChatView").ChatView>) => <>
    <SessionHeader sessionId={useSessionsStore.getState().currentSessionId!} title={props.title ?? ""}
      projectBreadcrumb={props.projectBreadcrumb} onRename={props.onRename} leading={props.headerLeading}
      searchable={false}
      activeView={null} onView={() => {}} onFind={() => {}} findOpen={false} />
    <div>已进入会话<span data-testid="session-cwd">{props.cwd}</span><button onClick={props.onNewTask}>从任务新建</button></div>
    {props.notice}
    {props.assistantActions}
    {props.introduction}
    <output data-testid="chat-model">{props.apiReady ? props.modelId : props.setupHint}</output>
    <button onClick={() => void props.onSend("解绑微信", [])}>发送微信解绑指令</button>
    <button onClick={() => void props.onSend("微信连接", [])}>发送微信连接指令</button>
    <button onClick={() => void props.onSend("帮我查查有哪些项目", [])}>查询 Echo 项目</button>
    <output data-testid="composer-state">{props.draftOnly ? "只读" : "可编辑"}</output>
    {props.cwd === "/workspace/output-test" && <DeliveryCards cwd={props.cwd} onOpen={() => {}}
      files={[{id:"artifact", path:"/workspace/output-test/report.md", title:"report.md", toolCallId:"write",
        kind:"file", status:"completed", verifiedOutput:true, producedAt:100}]}
      onSaveProject={props.onSaveProjectArtifact} shareInProjectGroup={props.projectGroup?.canShare} />}
    {props.projectGroup && <button aria-expanded={!!props.projectGroup.panel} onClick={props.projectGroup.onToggle}>项目群</button>}
    {props.projectGroup?.panel?.(false)}
  </> };
});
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
  agentFindSessionSummaries: vi.fn(async () => []),
  agentsValidateReferences: vi.fn(async () => {}),
  agentPrepareTaskWorkspace: vi.fn(async () => "/workspace/Tasks/default-task"),
  agentNewSession: vi.fn(async () => "new-session"),
  agentRecoverSession: vi.fn(async () => ({ modelId: "model-a" })), agentSend: vi.fn(async () => {}), projectsSave: vi.fn(async () => {}),
  internalReload: vi.fn(async () => {}), subscribeAgentEvents: vi.fn(async () => () => {}),
  replayPendingAgentInteractions: vi.fn(async () => {}),
}));

import App from "@/App";
import { ProjectsPanel } from "@/components/ProjectsPanel";
import * as client from "@/lib/agent-client";
import { defaultAssistantPreferences } from "@/lib/assistant-client";
import { useSessionsStore } from "@/stores/sessions-store";
import { useSessionStore } from "@/stores/session-store";
import { useProjectsStore } from "@/stores/projects-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { usePermissionModeStore } from "@/stores/permission-mode-store";
import { resetOrgSessionMirror, useOrgSessionStore } from "@/stores/org-session-store";

import { usePendingExpertStore } from "@/stores/pending-expert-store";
const auth = { ready:true,runtimeReady:true,synchronized:true,providers:["model-a"],runtimeModels:["model-a"],defaultModelId:"model-a" };
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear();
  resetOrgSessionMirror();
  useKnowledgeStore.setState({defaultSources:[],defaultOrganizationScopeIds:[],sessionSources:{},sessionOrganizationScopeIds:{}});
  useSessionsStore.setState(useSessionsStore.getInitialState()); useSessionStore.setState(useSessionStore.getInitialState());
  usePermissionModeStore.setState(usePermissionModeStore.getInitialState());
  useProjectsStore.setState({ ...useProjectsStore.getInitialState(), projects: [] }); usePendingExpertStore.getState().clear();
  vi.mocked(client.agentInit).mockResolvedValue({ ok:true,cwd:"/workspace",auth } as never);
  vi.mocked(client.agentAuthStatus).mockResolvedValue(auth);
  vi.mocked(client.providersList).mockResolvedValue({providers:[],models:[{modelId:"model-a",name:"Model A",providerId:"p"}]} as never);
  vi.mocked(sessionCatalog).mockResolvedValue([]);
  vi.mocked(client.agentNewSession).mockReset().mockResolvedValue("new-session");
  vi.mocked(client.agentPrepareTaskWorkspace).mockReset().mockImplementation(async id => `/workspace/Tasks/${id}`);
  let permissionMode = "ask";
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "desktop_permission_mode_set") permissionMode = (args as { mode: string }).mode;
    if (command === "permission_mode_get" || command === "desktop_permission_mode_set") {
      return { permissionMode, configuredPermissionMode: permissionMode, locked: false };
    }
    return ["notification_take_pending_opens"].includes(String(command)) ? [] : null;
  });
});
async function start() {
  useProjectsStore.setState({projects:[{id:"project-no-cwd",name:"Project",createdAt:"2026-10-26T00:00:00Z",connectors:[],experts:[],skills:[],assets:[],members:[],plans:[],tasks:[],conversations:[]}]});
  render(<App />); await screen.findByText("首页"); await waitFor(()=>expect(client.providersList).toHaveBeenCalled()); await act(async()=>{}); }

async function sendProjectDraft() {
  const input = await screen.findByRole("textbox", { name: "输入问题或任务" });
  fireEvent.change(input, { target: { value: "执行项目任务" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
}

async function startGroupNavigation() {
  await start();
  const original = useProjectsStore.getState().projects[0];
  const project = { ...original, sharedProjects: { account: "shared", other: "shared" } };
  const snapshot = { id: "shared", name: project.name, role: "admin", scopeId: "scope", ownerId: "a",
    revision: 1, updatedAt: 100, goal: "", members: [], assets: [], decisions: [], events: [], runs: [] };
  const task = { id: "team-task", title: "执行项目任务", description: "执行项目任务", revision: 1, status: "pending" };
  const previousInvoke = vi.mocked(invoke).getMockImplementation()!;
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "org_project_request" && args && "action" in args) {
      switch (args.action) {
        case "list": return [snapshot];
        case "snapshot": case "claimTask": return { ...snapshot, tasks: [task] };
        case "createTask": return { id: task.id };
        case "capabilities": return { version: 3, taskIdentity: true, projectConversation: true };
        case "conversation": return { messages: [], experts: [] };
      }
    }
    if (command === "project_conversation_snapshot") return { messages: [], experts: [] };
    return previousInvoke(command, args);
  });
  const conversation = (sessionId: string) => ({ sessionId, title: sessionId, createdAt: original.createdAt });
  act(() => {
    useOrgSessionStore.getState().setSession({ loggedIn: true, accountId: "account", accountGeneration: 1 });
    useProjectsStore.setState({ projects: [
      { ...project, conversations: [conversation("work-session"), conversation("second-session")] },
      { ...original, id: "project-b", name: "项目 B", sharedProjects: { account: "shared-b" }, conversations: [conversation("other-session")] },
    ] });
    for (const sessionId of ["work-session", "second-session", "other-session"]) {
      useSessionsStore.getState().upsert({ sessionId, cwd: "/workspace", currentModelId: "model-a", updatedAt: original.createdAt });
    }
  });
}

const clickNavigation = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const groupMessage = () => screen.findByRole("textbox", { name: "项目消息" });
async function expectSelected(id: string) {
  await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe(id));
  await screen.findByTestId("session-cwd");
}

it("切换任务仅在同项目、同组织下保留已开启的项目群和草稿", async () => {
  await startGroupNavigation();
  clickNavigation("从侧栏打开项目会话");
  await expectSelected("work-session");
  clickNavigation("项目群");
  const input = await groupMessage();
  fireEvent.change(input, { target: { value: "等反馈" } });
  clickNavigation("同项目第二个任务");
  await expectSelected("second-session");
  expect(screen.getByRole("textbox", { name: "项目消息" })).toBe(input);
  expect(input).toHaveValue("等反馈");
  clickNavigation("打开 B 的任务");
  await expectSelected("other-session");
  expect(screen.getByRole("button", { name: "项目群" })).toHaveAttribute("aria-expanded", "false");
  clickNavigation("从侧栏打开项目会话");
  await expectSelected("work-session");
  expect(screen.getByRole("button", { name: "项目群" })).toHaveAttribute("aria-expanded", "false");
  clickNavigation("项目群");
  expect(await groupMessage()).toHaveValue("等反馈");
  act(() => useOrgSessionStore.getState().setSession({ loggedIn: true, accountId: "other", accountGeneration: 1 }));
  expect(screen.getByRole("button", { name: "项目群" })).toHaveAttribute("aria-expanded", "false");
});

it.each(["个人", "团队"])("新建任务时保留同项目群，%s任务打开后仍可继续编辑群草稿", async kind => {
  await startGroupNavigation();
  clickNavigation("从侧栏打开项目会话");
  await expectSelected("work-session");
  clickNavigation("项目群");
  fireEvent.change(await groupMessage(), { target: { value: "群草稿" } });
  clickNavigation("新建项目对话");
  expect(await screen.findByRole("textbox", { name: "输入问题或任务" })).toHaveFocus();
  expect(screen.getByRole("button", { name: "项目群" })).toHaveAttribute("aria-expanded", "true");
  if (kind === "团队") {
    clickNavigation("Project 更多操作");
    fireEvent.click(await screen.findByRole("menuitem", { name: "发起团队任务" }));
  }
  await sendProjectDraft();
  await expectSelected("new-session");
  expect(await groupMessage()).toHaveValue("群草稿");
});

it("新建任务时手动关闭项目群，任务就绪后不再自动打开", async () => {
  await startGroupNavigation();
  clickNavigation("新建项目对话");
  fireEvent.click(await screen.findByRole("button", { name: "项目群" }));
  await groupMessage();
  let finish!: (id: string) => void;
  vi.mocked(client.agentNewSession).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await sendProjectDraft();
  await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledOnce());
  clickNavigation("关闭项目群");
  await act(async () => finish("created-session"));
  await expectSelected("created-session");
  expect(screen.getByRole("button", { name: "项目群" })).toHaveAttribute("aria-expanded", "false");
});

it("本机讨论不会在进入项目任务时自动切成共享群", async () => {
  await startGroupNavigation();
  clickNavigation("新建项目对话");
  await screen.findByRole("textbox", { name: "输入问题或任务" });
  clickNavigation("项目群");
  await groupMessage();
  clickNavigation("Project 更多操作");
  fireEvent.click(screen.getByRole("menuitem", { name: "本机讨论" }));
  await screen.findByRole("button", { name: "关闭本机讨论" });
  clickNavigation("从侧栏打开项目会话");
  await expectSelected("work-session");
  expect(screen.getByRole("button", { name: "项目群" })).toHaveAttribute("aria-expanded", "false");
});

it("保存任务成果到项目，明确共享后将版本化资料加入群草稿", async () => {
  await start();
  const project = useProjectsStore.getState().projects[0];
  const snapshot = {id:"shared-project", name:"Project", role:"admin", ownerId:"member",
    scopeId:"scope", goal:"", revision:1, updatedAt:100, members:[], tasks:[], assets:[], decisions:[], events:[]};
  const document = {id:"shared-report", familyId:"report-family", title:"report.md", version:1, status:"ready", currentDocumentId:"shared-report"};
  const draftKey = "project-chat:test-account:shared-project";
  const oldInvoke = vi.mocked(invoke).getMockImplementation()!;
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "org_project_request" && args && "action" in args) {
      switch (args.action) {
        case "list": return [snapshot];
        case "snapshot": return snapshot;
        case "capabilities": return {version:3, taskIdentity:true, projectConversation:true, projectEchoMainOnly:true};
        case "conversation": return {messages:[], experts:[]};
      }
    }
    if (command === "path_stat") return {absolute:"/workspace/output-test/report.md"};
    if (command === "project_assets_import") return [{name:"report.md", path:"/private/project/report.md", kind:"file", fileRevision:"valid", updatedAt:"2026-01-01"}];
    if (command === "project_assets_use") return ["/private/project/report.md"];
    if (command === "org_project_upload") {
      Object.assign(snapshot, {assets:[document]});
      return {docId:document.id, familyId:document.familyId};
    }
    return oldInvoke(command, args);
  });
  const entry = {sessionId:"work-session", title:"生成项目报价", cwd:"/workspace/output-test", currentModelId:"model-a"};
  vi.mocked(sessionCatalog).mockResolvedValue([entry]);
  act(() => {
    useOrgSessionStore.getState().setSession({loggedIn:true, accountId:"test-account", accountGeneration:1});
    useProjectsStore.setState({projects:[{...project, sharedProjects:{"test-account":snapshot.id},
      conversations:[{sessionId:entry.sessionId, title:entry.title, createdAt:project.createdAt}]}]});
    useSessionsStore.getState().setDraft(draftKey, "请同事核对这份结果");
  });
  fireEvent.click(screen.getByRole("button", {name:"从侧栏打开项目会话"}));
  const card = within(await screen.findByRole("group", {name:"本次交付的文件"}));
  const select = (name: string) => {
    fireEvent.click(card.getByRole("button", {name:"更多文件操作"}));
    fireEvent.click(screen.getByRole("menuitem", {name}));
  };
  select("保存到项目");
  await screen.findByText("已保存到项目资料");
  expect(useProjectsStore.getState().projects[0].assets).toHaveLength(1);
  expect(invoke).not.toHaveBeenCalledWith("org_project_upload", expect.anything());
  select("分享到项目群");
  const confirm = within(screen.getByRole("dialog", {name:"共享「report.md」到项目？"}));
  expect(invoke).not.toHaveBeenCalledWith("org_project_upload", expect.anything());
  fireEvent.click(confirm.getByRole("button", {name:"共享并加入草稿"}));
  await screen.findByText("已添加到项目群草稿");
  const message = await screen.findByRole("textbox", {name:"项目消息"});
  expect(message).toHaveValue("请同事核对这份结果");
  expect(JSON.parse(useSessionsStore.getState().drafts[draftKey + ":attachments"])).toEqual([{id:document.id, title:document.title, version:1}]);
  expect(useProjectsStore.getState().projects[0].assets).toHaveLength(1);
  expect(vi.mocked(invoke).mock.calls.filter(([action]) => action === "org_project_upload")).toHaveLength(1);
  expect(vi.mocked(invoke).mock.calls.some(([, args]) => args && "action" in args && args.action === "sendConversationMessage")).toBe(false);
});

it("从旧微信会话跳转到同一条 Echo 对话", async () => {
  const history = { sessionId: "work-session", cwd: "/workspace/Assistant/previous", title: "历史助理", currentModelId: "model-a" };
  const local = { sessionId: "assistant-local", cwd: "/workspace/Assistant/local", title: "我的助理", currentModelId: "model-a" };
  vi.mocked(sessionCatalog).mockResolvedValue([history, local] as never);
  const invokeOther = vi.mocked(invoke).getMockImplementation();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "assistant_session_scope") {
      return (args as { sessionId?: string }).sessionId === history.sessionId
        ? { localOnly: false, historyOnly: true, weixinConnected: true }
        : { localOnly: true, historyOnly: false, weixinConnected: true };
    }
    if (command === "assistant_preferences") return { name: "我的助理", configured: true };
    if (command === "assistant_open") return { ...local, localOnly: true, historyOnly: false, weixinConnected: true };
    return invokeOther?.(command, args) ?? null;
  });
  await start();
  fireEvent.click(screen.getByRole("button", { name: "从侧栏打开项目会话" }));
  await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe(local.sessionId));
  await waitFor(() => expect(screen.getByTestId("composer-state")).toHaveTextContent("可编辑"));
  expect(invoke).toHaveBeenCalledWith("assistant_open");
});

it.each([false, true])("Echo 连接微信=%s 时沿用会话界面，不轮询专属操作和成果", async connected => {
  const session = { sessionId: "assistant-chat", cwd: "/workspace/Assistant/current", title: "我的助理", currentModelId: "unavailable-model" };
  const scope = { localOnly: !connected, historyOnly: false, weixinConnected: connected };
  vi.mocked(sessionCatalog).mockResolvedValue([session] as never);
  vi.mocked(client.agentRecoverSession).mockResolvedValueOnce({ modelId: session.currentModelId });
  const invokeOther = vi.mocked(invoke).getMockImplementation();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "weixin_status") return { connected, online: connected, allowedWorkspaces: [] };
    if (command === "assistant_session_scope") return scope;
    if (command === "assistant_open") return { ...session, ...scope };
    if (command === "assistant_preferences") return { ...defaultAssistantPreferences, configured: true };
    return invokeOther?.(command, args) ?? null;
  });
  await start();
  fireEvent.click(screen.getByRole("button", { name: "打开我的助理" }));
  await screen.findByText("已进入会话");
  expect(screen.getByTestId("composer-state")).toHaveTextContent("可编辑");
  expect(screen.queryByRole("button", { name: /^微信$/ })).toBeNull();
  expect(await screen.findByRole("button", { name: connected ? "微信已连接" : "绑定微信" })).toBeVisible();
  expect(screen.getByRole("button", { name: "编辑助手" })).toBeVisible();
  expect(screen.getByTestId("chat-model")).toHaveTextContent("model-a");
  expect(screen.queryByRole("button", { name: /桌面对话|微信同步对话/ })).toBeNull();
  expect(screen.queryByText(/仅桌面|微信共用|文件与交付物|活动记录|助理设置|重组微信文件分卷/)).toBeNull();
  expect(screen.queryByRole("region", { name: "待确认的助理操作" })).toBeNull();
  expect(vi.mocked(invoke).mock.calls.some(([command]) =>
    ["assistant_actions", "assistant_files", "assistant_activity"].includes(String(command)))).toBe(false);
});

it("打开 Echo 只读取历史状态，重新打开时保留较新的本地状态和保存重试", async () => {
  const session = {
    sessionId: "assistant-history", cwd: "/workspace/Assistant/history", title: "Echo",
    currentModelId: "model-a", status: "completed", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const scope = { historyOnly: false, weixinConnected: false };
  vi.mocked(client.agentRecoverSession).mockResolvedValueOnce({ modelId: session.currentModelId, historyOnly: true });
  const save = vi.fn().mockResolvedValue(undefined);
  const invokeOther = vi.mocked(invoke).getMockImplementation();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "assistant_open") return { ...session, ...scope };
    if (command === "assistant_session_scope") return scope;
    if (command === "assistant_preferences") return defaultAssistantPreferences;
    if (command === "agent_set_session_status") return save(args);
    return invokeOther?.(command, args) ?? null;
  });
  await start();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  try {
    const echo = screen.getByRole("button", { name: "打开我的助理" });
    fireEvent.click(echo);
    await screen.findByText("已进入会话");
    expect(client.agentRecoverSession).toHaveBeenCalledWith(session.sessionId, session.cwd);
    expect(useSessionsStore.getState().independent).toEqual([
      expect.objectContaining({ ...session, assistantConversation: true }),
    ]);
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "返回首页" }));
    await screen.findByText("首页");
    const latest = { sessionId: session.sessionId, status: "working" as const, updatedAt: "2026-01-02T00:00:00.000Z" };
    let failWrite!: (error: Error) => void;
    save.mockImplementationOnce(() => new Promise<void>((_, reject) => { failWrite = reject; }));
    await act(async () => { useSessionsStore.getState().upsert(latest); });
    fireEvent.click(echo);
    await screen.findByText("已进入会话");
    expect(useSessionsStore.getState().independent[0]).toMatchObject(latest);
    failWrite(new Error("disk busy"));
    await waitFor(() => expect(save.mock.calls).toEqual([[latest], [latest]]));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("Echo 历史权限变化时，在新会话发送普通查询", async () => {
  const previous = { sessionId: "assistant-previous", cwd: "/workspace/Assistant/previous", title: "Echo", currentModelId: "model-a" };
  const current = { sessionId: "assistant-current", cwd: "/workspace/Assistant/current", title: "Echo", currentModelId: "model-a", status: "completed" as const };
  const scope = { historyOnly: false, weixinConnected: true };
  vi.mocked(sessionCatalog).mockResolvedValue([previous, current]);
  vi.mocked(client.agentSend).mockClear();
  const open = vi.fn().mockResolvedValueOnce({ ...previous, ...scope }).mockResolvedValue({ ...current, ...scope });
  const invokeOther = vi.mocked(invoke).getMockImplementation();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "assistant_session_scope") return scope;
    if (command === "assistant_open") return open();
    if (command === "assistant_preferences") return { ...defaultAssistantPreferences, configured: true };
    if (command === "agent_session_workspace_status") return { status: "ready", loaded: true };
    return invokeOther?.(command, args) ?? null;
  });
  await start();
  fireEvent.click(screen.getByRole("button", { name: "打开我的助理" }));
  await waitFor(() => expect(useSessionsStore.getState().currentSessionId).toBe(previous.sessionId));
  await waitFor(() => expect(screen.getByTestId("chat-model")).toHaveTextContent("model-a"));
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  try {
    fireEvent.click(screen.getByRole("button", { name: "查询 Echo 项目" }));
    await waitFor(() => expect(client.agentSend).toHaveBeenCalled());
    expect(vi.mocked(client.agentSend).mock.calls.map(([sessionId]) => sessionId)).toEqual([current.sessionId]);
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "agent_set_session_status")).toEqual([
      ["agent_set_session_status", expect.objectContaining({ sessionId: current.sessionId, status: "working" })],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("快速连点 Echo 只打开一次，选中时不重放历史，离开后回到原会话", async () => {
  const session = { sessionId: "assistant-local", cwd: "/workspace/Assistant/local", title: "我的助理", currentModelId: "model-a" };
  const scope = { localOnly: true, historyOnly: false, weixinConnected: false };
  const task = { sessionId: "work-session", cwd: "/workspace", title: "项目任务", currentModelId: "model-a" };
  vi.mocked(sessionCatalog).mockResolvedValue([session, task]);
  const response = { ...session, ...scope };
  let completeOpen!: () => void;
  const opening = new Promise<typeof response>(resolve => { completeOpen = () => resolve(response); });
  const open = vi.fn(() => opening);
  let completeTaskLookup!: () => void;
  const taskLookup = new Promise<null>(resolve => { completeTaskLookup = () => resolve(null); });
  const invokeOther = vi.mocked(invoke).getMockImplementation();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "assistant_open") return open();
    if (command === "assistant_session_scope") return scope;
    if (command === "assistant_preferences") return { ...defaultAssistantPreferences, configured: true };
    if (command === "group_owner" && (args as { sessionId: string }).sessionId === task.sessionId) return taskLookup;
    return invokeOther?.(command, args) ?? null;
  });

  await start();
  const echo = screen.getByRole("button", { name: "打开我的助理" });
  fireEvent.click(echo);
  fireEvent.click(echo);
  expect(open).toHaveBeenCalledOnce();
  await act(async () => { completeOpen(); });
  expect(await screen.findByText("已进入会话")).toBeVisible();
  expect(useSessionsStore.getState().independent.filter(entry => entry.assistantConversation)).toEqual([
    expect.objectContaining({ sessionId: session.sessionId, assistantConversation: true }),
  ]);
  expect(client.agentRecoverSession).toHaveBeenCalledOnce();

  fireEvent.click(screen.getByRole("button", { name: "从侧栏打开项目会话" }));
  await act(async () => { fireEvent.click(echo); });
  await act(async () => { completeTaskLookup(); });
  expect(open).toHaveBeenCalledTimes(2);
  expect(useSessionsStore.getState().currentSessionId).toBe(session.sessionId);
  expect(client.agentRecoverSession).toHaveBeenCalledOnce();

  fireEvent.click(screen.getByRole("button", { name: "返回首页" }));
  await screen.findByText("首页");
  fireEvent.click(echo);
  expect(await screen.findByText("已进入会话")).toBeVisible();
  expect(useSessionsStore.getState().currentSessionId).toBe(session.sessionId);
  expect(client.agentRecoverSession).toHaveBeenCalledTimes(2);
  expect(client.agentNewSession).not.toHaveBeenCalled();
});

it("首次打开直接进入 Echo 对话，连接微信可跳过，也可在对话中打开", async () => {
  const session = { sessionId: "assistant-local", cwd: "/workspace/Assistant/local", title: "Echo", currentModelId: "model-a" };
  const scope = { localOnly: true, historyOnly: false, weixinConnected: false };
  vi.mocked(sessionCatalog).mockResolvedValue([session] as never);
  const invokeOther = vi.mocked(invoke).getMockImplementation();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "assistant_session_scope") return scope;
    if (command === "assistant_open") return { ...session, ...scope };
    if (command === "assistant_preferences") return defaultAssistantPreferences;
    if (command === "weixin_status") return { connected: false, allowedWorkspaces: [] };
    if (command === "weixin_qr_start") return { qrUrl: "https://example.test/echo-pairing" };
    if (command === "weixin_qr_poll") return { status: "expired", connected: false };
    return invokeOther?.(command, args) ?? null;
  });

  await start();
  fireEvent.click(screen.getByRole("button", { name: "打开我的助理" }));
  const welcome = await screen.findByRole("region", { name: "Echo 欢迎消息" });
  expect(within(welcome).getByText(/想给我取个名字吗/)).toBeVisible();
  expect(screen.getByTestId("composer-state")).toHaveTextContent("可编辑");
  expect(screen.queryByRole("dialog", { name: "设置" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "发送微信连接指令" }));
  const binding = await screen.findByRole("dialog", { name: "绑定微信" });
  expect(await within(binding).findByRole("img", { name: "微信绑定二维码" })).toBeVisible();
  fireEvent.click(within(binding).getByRole("button", { name: "关闭微信连接" }));
  expect(screen.getByTestId("composer-state")).toHaveTextContent("可编辑");
  expect(useSessionsStore.getState().currentSessionId).toBe(session.sessionId);
});

it("离开助理后也能收到微信失效提醒，不切换当前页面", async () => {
  const fallback = vi.mocked(invoke).getMockImplementation();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "weixin_status") return { connected: true, online: false, sessionExpired: true };
    return fallback?.(command, args) ?? null;
  });
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  try {
    await start();
    const { listen } = await import("@tauri-apps/api/event");
    const notify = vi.mocked(listen).mock.calls.find(([event]) => event === "weixin://status-changed")![1];
    await act(async () => notify({ event: "weixin://status-changed", id: 1, payload: null }));
    expect(await screen.findByText("微信会话已失效，请在个人助手右上角重新绑定微信。")).toBeVisible();
    expect(screen.getByText("首页")).toBeVisible();
    expect(invoke).not.toHaveBeenCalledWith("weixin_disconnect");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("微信状态由通道更新，会话失效只提醒一次，解绑指令仍需确认", async () => {
  const session = { sessionId: "assistant-local", cwd: "/workspace/Assistant/local", title: "Echo", currentModelId: "model-a" };
  const scope = { historyOnly: false, weixinConnected: true };
  vi.mocked(sessionCatalog).mockResolvedValue([session] as never);
  const fallback = vi.mocked(invoke).getMockImplementation();
  const status = { connected: true, online: false, sessionExpired: false, contextReady: true };
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "assistant_session_scope") return scope;
    if (command === "assistant_open") return { ...session, ...scope };
    if (command === "assistant_preferences") return defaultAssistantPreferences;
    if (command === "weixin_status") return { ...status };
    if (command === "weixin_disconnect") status.connected = false;
    return fallback?.(command, args) ?? null;
  });
  await start();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  try {
    fireEvent.click(screen.getByRole("button", { name: "打开我的助理" }));
    await screen.findByRole("button", { name: "微信重连中" });
    expect(screen.queryByText("微信已连接")).toBeNull();
    const { listen } = await import("@tauri-apps/api/event");
    const notify = vi.mocked(listen).mock.calls.find(([event]) => event === "weixin://status-changed")![1];
    status.sessionExpired = true;
    await act(async () => notify({ event: "weixin://status-changed", id: 1, payload: null }));
    expect(await screen.findByText("微信会话已失效")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "关闭微信提醒" }));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(screen.queryByText("微信会话已失效")).toBeNull();
    expect(screen.getByRole("button", { name: "微信会话失效" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "发送微信解绑指令" }));
    const modal = await screen.findByRole("alertdialog", { name: "清除本机微信绑定？" });
    expect(invoke).not.toHaveBeenCalledWith("weixin_disconnect");
    fireEvent.click(within(modal).getByRole("button", { name: "清除绑定" }));
    expect(await screen.findByText("微信绑定已解除")).toBeVisible();
    expect(invoke).toHaveBeenCalledWith("weixin_disconnect");
    expect(useSessionsStore.getState().currentSessionId).toBe(session.sessionId);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([false, true])("扫码确认时已有首条消息=%s，在原 Echo 会话完成激活", async ready => {
  const session = { sessionId: "assistant-local", cwd: "/workspace/Assistant/local", title: "Echo", currentModelId: "model-a" };
  const scope = { historyOnly: false, weixinConnected: false };
  vi.mocked(sessionCatalog).mockResolvedValue([session] as never);
  const fallback = vi.mocked(invoke).getMockImplementation();
  let paired = false;
  let activated = ready;
  let confirmPairing!: (result: { connected: boolean; status: string }) => void;
  const pairing = new Promise(resolve => { confirmPairing = resolve; });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "assistant_session_scope") return scope;
    if (command === "assistant_open") return { ...session, ...scope };
    if (command === "assistant_preferences") return defaultAssistantPreferences;
    if (command === "weixin_status") return { connected: paired, online: paired, contextReady: activated, allowedWorkspaces: [] };
    if (command === "weixin_qr_start") return { qrUrl: "https://example.test/echo-pairing" };
    if (command === "weixin_qr_poll") return pairing;
    return fallback?.(command, args) ?? null;
  });

  await start();
  fireEvent.click(screen.getByRole("button", { name: "打开我的助理" }));
  fireEvent.click(await screen.findByRole("button", { name: "连接微信，离开电脑也能接着聊" }));
  const dialog = await screen.findByRole("dialog", { name: "绑定微信" });
  expect(await within(dialog).findByRole("img", { name: "微信绑定二维码" })).toBeVisible();
  expect(within(dialog).getByText(/绑定后.*桌面 Echo.*项目和任务权限/)).toBeVisible();
  paired = true;
  await act(async () => { confirmPairing({ connected: true, status: "confirmed" }); });
  if (!ready) {
    const activation = await screen.findByRole("dialog", { name: "微信已绑定" });
    expect(within(activation).getByText("等待首条微信消息")).toBeVisible();
    expect(screen.queryByText("微信已连接")).toBeNull();
    activated = true;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
  }
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(within(screen.getByRole("region", { name: "Echo 欢迎消息" })).getByText("微信已连接")).toBeVisible();
  expect(screen.queryByText(/普通文件和后台通知|连接详情|微信指令与使用说明/)).not.toBeInTheDocument();
  expect(useSessionsStore.getState().currentSessionId).toBe(session.sessionId);
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "weixin_status").length).toBeGreaterThan(1);
  expect(vi.mocked(invoke).mock.calls.some(([command]) => command === "agent_list_workspaces" || command === "weixin_task_workspaces")).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: "发送微信连接指令" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("把项目页面的实际位置传到侧栏，离开页面后清理选中位置", async () => {
  await start();
  const location = screen.getByTestId("sidebar-project-view");
  expect(location).toHaveTextContent("无项目");

  fireEvent.click(screen.getByRole("button", { name: "新建项目对话" }));
  await screen.findByRole("textbox", { name: "输入问题或任务" });
  expect(location).toHaveTextContent("project-no-cwd:overview");
  expect(useProjectsStore.getState().activeProjectId).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "项目文件" }));
  expect(location).toHaveTextContent("project-no-cwd:asset");
  fireEvent.click(screen.getByRole("button", { name: "Project 更多操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "本机讨论" }));
  await screen.findByRole("textbox", { name: "项目消息" });
  expect(location).toHaveTextContent("project-no-cwd:conversation");

  fireEvent.click(screen.getByRole("button", { name: "返回首页" }));
  await screen.findByText("首页");
  expect(location).toHaveTextContent("无项目");
  expect(client.agentNewSession).not.toHaveBeenCalled();
});

it("侧栏加号聚焦并复用项目草稿，只在发送时绑定任务目录", async () => {
  await start();
  const project = { ...useProjectsStore.getState().projects[0], cwd: "/project" };
  act(() => {
    useProjectsStore.setState({ projects: [project] });
    useSessionsStore.getState().setDraft("project:project-no-cwd", "未发送的草稿");
    useSessionsStore.getState().setDraft("project-workspace:project-no-cwd", "/task");
  });
  fireEvent.click(screen.getByRole("button", { name: "新建项目对话" }));
  const input = await screen.findByRole("textbox", { name: "输入问题或任务" });
  expect(input).toHaveFocus();
  expect(input).toHaveValue("未发送的草稿");
  expect(client.agentNewSession).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "请求批准" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /^帮我批准/ }));
  expect(await screen.findByRole("button", { name: "帮我批准" })).toBeVisible();
  await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledWith("/task", "model-a", undefined, "auto", undefined, "project-no-cwd"));
  await waitFor(() => expect(screen.getByTestId("session-cwd")).toHaveTextContent("/task"));
  expect(useSessionsStore.getState().independent.find(item => item.sessionId === "new-session")?.permissionMode).toBe("auto");
  expect(usePermissionModeStore.getState().capabilityStatus?.permissionMode).toBe("auto");
  expect(useProjectsStore.getState().projects[0].cwd).toBe("/project");
});

it("项目资料准备期间切换项目，晚完成的原任务留在后台", async () => {
  await start();
  const project = useProjectsStore.getState().projects[0];
  const assetPath = "/private-project/A.md";
  act(() => {
    useProjectsStore.setState({ projects: [
      { ...project, assets: [{ id: "a", kind: "file", name: "A.md", path: assetPath }] },
      { ...project, id: "project-b", name: "项目 B" },
    ] });
    useSessionsStore.getState().setDraft(`project-assets:${project.id}`, '["a"]');
  });
  let releaseAsset!: (paths: string[]) => void;
  const prepareAsset = new Promise<string[]>(resolve => { releaseAsset = resolve; });
  const previousInvoke = vi.mocked(invoke).getMockImplementation()!;
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "project_assets_use") return prepareAsset;
    if (command === "filesystem_attachment_stats") {
      return { files: [{ inputPath: assetPath, path: assetPath, sizeBytes: 12 }], rejected: [] };
    }
    return previousInvoke(command, args);
  });
  fireEvent.click(screen.getByRole("button", { name: "新建项目对话" }));
  await sendProjectDraft();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("project_assets_use", expect.any(Object)));
  expect(client.agentNewSession).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "打开 B 项目" }));
  await act(async () => releaseAsset([assetPath]));
  await waitFor(() => expect(client.agentSend).toHaveBeenCalledOnce());
  expect(useSessionsStore.getState().currentSessionId).toBeNull();
  expect(screen.getByRole("heading", { name: "项目 B" })).toBeVisible();
});

it("分配默认任务目录失败后显示真实原因和选取现有目录的入口", async () => {
  await start();
  vi.mocked(client.agentPrepareTaskWorkspace).mockRejectedValueOnce("无法分配默认任务目录：磁盘空间不足");
  fireEvent.click(screen.getByRole("button", { name: "新建项目对话" }));
  await sendProjectDraft();
  const recovery = await screen.findByRole("button", { name: "重新选择工作目录" });
  const error = recovery.closest('[role="alert"]');
  expect(error).toHaveTextContent("请选择一个现有文件夹后重试");
  expect(error).toHaveTextContent("磁盘空间不足");
  expect(screen.getByRole("textbox", { name: "输入问题或任务" })).toHaveValue("执行项目任务");
  expect(client.agentNewSession).not.toHaveBeenCalled();
});

it("离开项目后收到目录失败时标记来源并保留原草稿", async () => {
  await start();
  const original = useProjectsStore.getState().projects[0];
  act(() => useProjectsStore.setState({ projects: [original, { ...original, id: "project-b", name: "项目 B" }] }));
  let failWorkspace!: (error: Error) => void;
  vi.mocked(client.agentPrepareTaskWorkspace).mockImplementationOnce(() => new Promise((_, reject) => { failWorkspace = reject; }));

  fireEvent.click(screen.getByRole("button", { name: "新建项目对话" }));
  await sendProjectDraft();
  await waitFor(() => expect(client.agentPrepareTaskWorkspace).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "打开 B 项目" }));
  await act(async () => failWorkspace(new Error("无法分配默认任务目录：磁盘空间不足")));

  expect(await screen.findByText(/项目「Project」发送失败.*磁盘空间不足/)).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "项目 B" })).toBeVisible();
  expect(useSessionsStore.getState().drafts[`project:${original.id}`]).toBe("执行项目任务");
  expect(client.agentNewSession).not.toHaveBeenCalled();
});

it("临时目录不支持项目专家时保留草稿并说明如何恢复", async () => {
  await start();
  const project = useProjectsStore.getState().projects[0];
  const experts = [{ id: "/project/.echo-agent/agents/reviewer.md", name: "reviewer" }];
  act(() => {
    useProjectsStore.setState({ projects: [{ ...project, cwd: "/project", experts }] });
    useSessionsStore.getState().setDraft(`project-workspace:${project.id}`, "/other");
  });
  vi.mocked(client.agentsValidateReferences).mockRejectedValueOnce("专家 reviewer 在当前工作区由另一份定义生效");
  fireEvent.click(screen.getByRole("button", { name: "新建项目对话" }));
  await sendProjectDraft();
  const error = await screen.findByText(/无法验证项目专家/);
  expect(error.closest('[role="alert"]')).toHaveTextContent("请换回项目默认目录");
  expect(error).toHaveTextContent("专家 reviewer 在当前工作区由另一份定义生效");
  expect(screen.getByRole("textbox", { name: "输入问题或任务" })).toHaveValue("执行项目任务");
  expect(client.agentsValidateReferences).toHaveBeenCalledWith("/other", experts);
  expect(client.agentNewSession).not.toHaveBeenCalled();
});

it("权限变化时刷新预览并保留草稿，用户确认后才按新权限执行", async () => {
  await start();
  const previousInvoke = vi.mocked(invoke).getMockImplementation()!;
  let policyChanged = false;
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "permission_mode_get" && policyChanged) {
      return { permissionMode: "always-approve", configuredPermissionMode: "always-approve", locked: true };
    }
    return previousInvoke(command, args);
  });
  vi.mocked(client.agentNewSession).mockImplementationOnce(async () => {
    policyChanged = true;
    throw new Error("任务默认权限已变化，请确认当前权限后重新发送");
  });

  fireEvent.click(screen.getByRole("button", { name: "新建项目对话" }));
  await sendProjectDraft();
  await screen.findByText(/任务默认权限已变化，请确认当前权限后重新发送/);
  const settings = screen.getByRole("group", { name: "任务执行设置" });
  await waitFor(() => expect(settings).toHaveTextContent("完全访问权限"));
  expect(screen.getByRole("textbox", { name: "输入问题或任务" })).toHaveValue("执行项目任务");
  expect(client.agentNewSession).toHaveBeenCalledOnce();
  expect(client.agentNewSession).toHaveBeenLastCalledWith(expect.any(String), "model-a", undefined, "ask", undefined, "project-no-cwd");
  expect(client.agentSend).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(client.agentSend).toHaveBeenCalledOnce());
  expect(client.agentNewSession).toHaveBeenLastCalledWith(expect.any(String), "model-a", undefined, "always-approve", undefined, "project-no-cwd");
});

it("创建对话期间返回项目列表，迟到结果只注册原项目", async () => {
  await start();
  fireEvent.click(screen.getByRole("button", { name: "查看项目" }));
  act(() => useProjectsStore.getState().setActiveProjectId("project-no-cwd", false, "overview"));
  await screen.findByRole("button", { name: "返回项目列表" });
  let finish!: (id: string) => void;
  vi.mocked(client.agentNewSession).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await sendProjectDraft();
  await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "返回项目列表" }));
  expect(screen.getByRole("heading", { name: "项目" })).toBeVisible();
  await waitFor(() => expect(screen.getByRole("button", { name: "项目列表" })).toHaveFocus());
  await act(async () => { finish("breadcrumb-late-task"); });
  expect(useSessionsStore.getState().currentSessionId).toBeNull();
  expect(screen.getByRole("heading", { name: "项目" })).toBeVisible();
  expect(useProjectsStore.getState().projects[0].conversations.some(item => item.sessionId === "breadcrumb-late-task")).toBe(true);
});

async function openTaskFromSidebar(title: string) {
  fireEvent.click(await screen.findByRole("button", { name: `打开任务详情 ${title}` }));
  return screen.findByRole("region", { name: `任务：${title}` });
}

it("项目会话保留返回路径，各入口均能返回项目并查看任务", async () => {
  await start();
  const project = useProjectsStore.getState().projects[0];
  act(() => {
    useProjectsStore.setState({ projects: [{
      ...project,
      conversations: [{ sessionId: "work-session", title: "已保存的会话标题", createdAt: project.createdAt }],
      tasks: [{ id: "work", title: "验收工作项", scope: "personal", source: "manual",
        status: "in_progress", sessionId: "work-session" }],
    }] });
    useSessionsStore.getState().upsert({ sessionId: "work-session", cwd: "/workspace", currentModelId: "model-a", updatedAt: project.createdAt });
    useSessionsStore.getState().setDraft("work-session", "未发送的会话草稿");
  });
  fireEvent.click(screen.getByRole("button", { name: "新建项目对话" }));
  await openTaskFromSidebar("验收工作项");
  fireEvent.click(screen.getByRole("button", { name: "继续任务" }));
  const path = await screen.findByRole("navigation", { name: "项目会话路径" });
  expect(within(path).getByText("已保存的会话标题")).toBeVisible();
  expect(within(path).getByRole("button", { name: "编辑标题" })).toBeInTheDocument();

  fireEvent.click(within(path).getByRole("button", { name: "Project" }));
  expect(await openTaskFromSidebar("验收工作项")).toBeVisible();
  expect(useSessionsStore.getState().drafts["work-session"]).toBe("未发送的会话草稿");

  fireEvent.click(screen.getByRole("button", { name: "关闭任务详情" }));
  fireEvent.click(screen.getByRole("button", { name: "从侧栏打开项目会话" }));
  const reopenedPath = await screen.findByRole("navigation", { name: "项目会话路径" });
  fireEvent.click(within(reopenedPath).getByRole("button", { name: "Project" }));
  await openTaskFromSidebar("验收工作项");
  fireEvent.click(screen.getByRole("button", { name: "继续任务" }));
  const activityPath = await screen.findByRole("navigation", { name: "项目会话路径" });
  fireEvent.click(within(activityPath).getByRole("button", { name: "项目" }));
  expect(await screen.findByRole("heading", { name: "项目" })).toBeVisible();
  await waitFor(() => expect(screen.getByRole("button", { name: "项目列表" })).toHaveFocus());
});

it("未进入全局历史首屏的项目任务可以直接验收", async () => {
  await start();
  const project = useProjectsStore.getState().projects[0];
  act(() => useProjectsStore.setState({ projects: [{
    ...project,
    tasks: [{ id: "earlier-task", title: "早期交付", scope: "personal", source: "manual",
      status: "in_progress", sessionId: "earlier-session" }],
  }] }));
  vi.mocked(client.agentFindSessionSummaries).mockResolvedValueOnce([{
    sessionId: "earlier-session", cwd: "/workspace/early", title: "早期交付", status: "completed", updatedAt: project.createdAt,
  }]);
  const detail = await openTaskFromSidebar("早期交付");
  await waitFor(() => expect(detail).toHaveTextContent("待验收"));
  fireEvent.click(await screen.findByRole("button", { name: "确认验收" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认验收" }));
  await waitFor(() => expect(useProjectsStore.getState().projects[0].tasks[0].status).toBe("completed"));
  expect(client.agentFindSessionSummaries).toHaveBeenCalledExactlyOnceWith(["earlier-session"]);
});

it("从任务详情启动后可以回到项目继续任务", async () => {
  await start();
  const project = useProjectsStore.getState().projects[0];
  act(() => useProjectsStore.setState({ projects: [{
    ...project,
    tasks: [{ id: "work", title: "生成报告", scope: "personal", source: "manual", status: "pending" }],
  }] }));
  await openTaskFromSidebar("生成报告");
  const run = screen.getByRole("button", { name: "开始执行" });
  await waitFor(() => expect(run).toBeEnabled());
  fireEvent.click(run);
  const path = await screen.findByRole("navigation", { name: "项目会话路径" });
  fireEvent.click(within(path).getByRole("button", { name: "Project" }));
  await openTaskFromSidebar("生成报告");
  expect(await screen.findByRole("button", { name: "继续任务" })).toBeVisible();
});

it("等待原项目创建时进入另一项目，仍保留当前项目页面", async () => {
  await start();
  const original = useProjectsStore.getState().projects[0];
  act(() => useProjectsStore.setState({ projects: [original, { ...original, id: "project-b", name: "项目 B", conversations: [] }] }));
  fireEvent.click(screen.getByRole("button", { name: "查看项目" }));
  let finish!: (id: string) => void;
  vi.mocked(client.agentNewSession).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "新建项目对话" }));
  await sendProjectDraft();
  await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "打开 B 项目" }));
  await act(async () => { finish("project-a-background"); });
  expect(useSessionsStore.getState().currentSessionId).toBeNull();
  expect(screen.getByRole("heading", { name: "项目 B" })).toBeVisible();
  expect(useProjectsStore.getState().projects[0].conversations.some(item => item.sessionId === "project-a-background")).toBe(true);
});

it("两个项目连续创建时，仅最后发起的任务可以打开前台", async () => {
  await start();
  const original = useProjectsStore.getState().projects[0];
  act(() => useProjectsStore.setState({ projects: [original, { ...original, id: "project-b", name: "项目 B", conversations: [] }] }));
  let finishA!: (id: string) => void;
  let finishB!: (id: string) => void;
  vi.mocked(client.agentNewSession)
    .mockImplementationOnce(() => new Promise(resolve => { finishA = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishB = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "新建项目对话" }));
  await sendProjectDraft();
  await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "新建 B 对话" }));
  await sendProjectDraft();
  await waitFor(() => expect(client.agentNewSession).toHaveBeenCalledTimes(2));
  await act(async () => { finishB("project-b-foreground"); });
  expect(useSessionsStore.getState().currentSessionId).toBe("project-b-foreground");
  await act(async () => { finishA("project-a-late"); });
  expect(useSessionsStore.getState().currentSessionId).toBe("project-b-foreground");
  expect(useSessionStore.getState().sessionId).toBe("project-b-foreground");
  expect(useProjectsStore.getState().projects.map(project => project.conversations.length)).toEqual([1, 1]);
});
