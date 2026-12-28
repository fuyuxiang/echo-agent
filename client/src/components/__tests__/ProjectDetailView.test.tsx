import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ProjectDetailView } from "../ProjectDetailView";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { HOME_DRAFT_KEY, useSessionsStore } from "@/stores/sessions-store";
import { usePermissionModeStore } from "@/stores/permission-mode-store";
import { resetOrgSessionMirror, useOrgSessionStore } from "@/stores/org-session-store";
import { filesystemPickDirectory, projectAssetsUse } from "@/lib/agent-client";
import * as organizationClient from "@/lib/org-client";
import type { StartProjectConversation } from "@/lib/project-context";

vi.mock("@/lib/agent-client", () => ({
  projectAssetsUse: vi.fn().mockResolvedValue(["/private-project/A.md"]),
  filesystemAttachmentStats: vi.fn().mockResolvedValue({files:[{inputPath:"/private-project/A.md",path:"/private-project/A.md",sizeBytes:12}],rejected:[]}),
  projectsSave: vi.fn().mockResolvedValue(undefined),
  filesystemPickFiles: vi.fn().mockResolvedValue([]),
  filesystemPickDirectory: vi.fn(),
  openLocalPath: vi.fn(),
  projectAssetRemove: vi.fn(),
  projectAssetsImport: vi.fn(),
  discardAttachmentBlob: vi.fn().mockResolvedValue(undefined),
  permissionModeGet: vi.fn().mockResolvedValue({ permissionMode: "ask", configuredPermissionMode: "ask", locked: false }),
  desktopPermissionModeSet: vi.fn(async mode => ({ permissionMode: mode, configuredPermissionMode: mode, locked: false })),
}));

const baseProject: ProjectMeta = {
  id: "p1",
  name: "发布项目",
  cwd: "/workspace",
  createdAt: new Date().toISOString(),
  connectors: [],
  experts: [],
  skills: [],
  assets: [],
  members: [],
  conversations: [],
  plans: [],
  tasks: [],
};

const models = [
  { id: "model-a", label: "模型 A" },
  { id: "model-b", label: "模型 B" },
];

const picker = {
  options: { connectors: [], experts: [], skills: [] },
  loading: false,
  error: null,
};

function resetStores(project: ProjectMeta = baseProject) {
  localStorage.removeItem("echoagent.project-context-hidden");
  useProjectsStore.setState({ projects: [structuredClone(project)], draftPermissions: {} });
  useSessionsStore.setState({ independent: [], drafts: {} });
  usePermissionModeStore.setState(usePermissionModeStore.getInitialState());
}

function openTaskList() {
  fireEvent.click(screen.getByRole("button", { name: "项目更多操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "全部任务" }));
}

async function send() {
  const button = screen.getByRole("button", { name: "发送" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

it("reports the actual project tab for navigation and clears selection on unmount", () => {
  resetStores();
  resetOrgSessionMirror();
  const onViewChange = vi.fn();
  const props = { project: baseProject, onBack: vi.fn(), picker, onViewChange };
  const view = render(<ProjectDetailView {...props} initialTab="overview" navigationRequest={0} />);
  expect(onViewChange).toHaveBeenLastCalledWith({ projectId: "p1", tab: "overview" });

  openTaskList();
  expect(onViewChange).toHaveBeenLastCalledWith({ projectId: "p1", tab: "task" });
  fireEvent.click(screen.getByRole("button", { name: "项目更多操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "本机讨论" }));
  expect(onViewChange).toHaveBeenLastCalledWith({ projectId: "p1", tab: "conversation" });

  view.rerender(<ProjectDetailView {...props} initialTab="asset" navigationRequest={1} />);
  expect(screen.getByRole("button", { name: "资料与成果" })).toHaveAttribute("aria-expanded", "true");
  expect(onViewChange).toHaveBeenLastCalledWith({ projectId: "p1", tab: "asset" });
  expect(onViewChange.mock.calls.every(([selection]) => selection !== null)).toBe(true);

  view.unmount();
  expect(onViewChange).toHaveBeenLastCalledWith(null);
});

it("共享资料预览绑定打开时的组织账号，切换账号不会重新读取旧资料", () => {
  const project = { ...baseProject, sharedProjects: { alice: "team-project" } };
  resetStores(project);
  resetOrgSessionMirror();
  useOrgSessionStore.getState().setSession({ loggedIn: true, accountId: "alice", accountGeneration: 7 });
  const preview = vi.spyOn(organizationClient, "orgPreviewDocument").mockImplementation(() => new Promise(() => {}));
  const view = render(<ProjectDetailView project={project} initialTab="asset" onBack={vi.fn()} picker={picker} checkedSnapshot={{
    boundary: useOrgSessionStore.getState().boundaryRevision,
    snapshot: {
      id: "team-project", name: project.name, goal: "", scopeId: "team", ownerId: "alice", revision: 1, updatedAt: 0,
      role: "viewer", members: [], tasks: [], decisions: [], events: [],
      assets: [{ id: "old-document", familyId: "family", title: "共享资料.md", version: 1,
        status: "ready", ftsStatus: "ready", byteSize: 12, currentDocumentId: "old-document", updatedAt: 0 }],
    },
  }} />);
  try {
    fireEvent.click(screen.getByRole("button", { name: "共享资料.md" }));
    expect(screen.getByRole("dialog", { name: "预览：共享资料.md" })).toBeVisible();
    act(() => useOrgSessionStore.getState().setSession({ loggedIn: true, accountId: "bob", accountGeneration: 8 }));
    expect(screen.queryByRole("dialog", { name: "预览：共享资料.md" })).toBeNull();
    expect(preview).toHaveBeenCalledExactlyOnceWith("old-document", false, "txt", "共享资料.md", 7);
  } finally {
    view.unmount();
    preview.mockRestore();
    resetOrgSessionMirror();
  }
});

it("shows a task-start failure in the inline detail and lets the user choose a working directory before retrying",async()=>{
 const project:ProjectMeta={...baseProject,tasks:[{id:"task",title:"待执行的工作",status:"pending",scope:"personal",source:"manual"}]};resetStores(project);
 useSessionsStore.getState().setDraft("project:p1","保留独立草稿");
 const start=vi.fn().mockRejectedValueOnce(new Error("无法解析会话工作区：/workspace")).mockResolvedValueOnce("started");
 vi.mocked(filesystemPickDirectory).mockResolvedValueOnce("/available");
 render(<ProjectDetailView project={project} initialTab="task" onBack={vi.fn()} onStartConversation={start} models={models} defaultModelId="model-a" picker={picker}/>);
 openTaskList();
 fireEvent.click(screen.getByRole("button",{name:/待执行的工作/}));await waitFor(()=>expect(screen.getByRole("button",{name:"开始执行"})).toBeEnabled());
 fireEvent.click(screen.getByRole("button",{name:"开始执行"}));expect(await screen.findByRole("alert")).toHaveTextContent("工作目录不可用，请重新选择");
 expect(useProjectsStore.getState().projects[0].tasks[0].status).toBe("pending");
 fireEvent.click(screen.getByRole("button",{name:"选择执行目录"}));await screen.findByText(/执行目录：.*available/);
 fireEvent.click(screen.getByRole("button",{name:"开始执行"}));await waitFor(()=>expect(useProjectsStore.getState().projects[0].tasks.find(t=>t.id==="task")?.sessionId).toBe("started"));
 expect(start.mock.calls[1][3].cwd).toBe("/available");expect(useProjectsStore.getState().projects[0].cwd).toBe("/workspace");expect(useSessionsStore.getState().drafts["project:p1"]).toBe("保留独立草稿");
});

it("explains an unconfirmed local start instead of silently resetting the task",async()=>{
 const project:ProjectMeta={...baseProject,tasks:[{id:"task",title:"启动未确认",status:"pending",scope:"personal",source:"manual"}]};resetStores(project);
 render(<ProjectDetailView project={project} initialTab="task" onBack={vi.fn()} onStartConversation={vi.fn().mockResolvedValue(undefined)} models={models} defaultModelId="model-a" picker={picker}/>);
 openTaskList();
 fireEvent.click(screen.getByRole("button",{name:/启动未确认/}));await waitFor(()=>expect(screen.getByRole("button",{name:"开始执行"})).toBeEnabled());fireEvent.click(screen.getByRole("button",{name:"开始执行"}));
 expect(await screen.findByRole("alert")).toHaveTextContent("任务尚未启动");expect(useProjectsStore.getState().projects[0].tasks[0].status).toBe("pending");
});

it("只向讨论任务传入已确认的文件版本，保留独立草稿及其资料", async () => {
  const project: ProjectMeta = {
    ...baseProject, defaultModelId: "model-a",
    assets: [
      { id: "a", kind: "file", path: "/private-project/A.md", name: "A.md", fileRevision: "rev-a" },
      { id: "b", kind: "file", path: "/private-project/B.md", name: "B.md" },
    ],
    tasks: [{ id: "work", title: "整理讨论", source: "manual", sourceMessageId: "msg-1", status: "pending",
      scope: "personal", inputResources: [{ id: "a", title: "A.md" }], inputRevisions: { a: "rev-a" } }],
  };
  resetStores(project);
  vi.mocked(projectAssetsUse).mockClear();
  const store = useSessionsStore.getState();
  store.setDraft("project-assets:p1", '["b"]');
  store.setDraft("project:p1", "单独的草稿");
  const start = vi.fn<StartProjectConversation>().mockImplementation(async (_id, _message, _model, options) => {
    expect(await options?.prepareAttachments?.()).toEqual(["/private-project/A.md"]);
    return "msg-run";
  });
  render(<ProjectDetailView project={project} initialTab="task" onBack={vi.fn()} onStartConversation={start} models={models} picker={picker} />);
  openTaskList();
  fireEvent.click(screen.getByRole("button", { name: /整理讨论/ }));
  const run = screen.getByRole("button", { name: "开始执行" });
  await waitFor(() => expect(run).toBeEnabled());
  fireEvent.click(run);
  await waitFor(() => expect(useProjectsStore.getState().projects[0].tasks[0].sessionId).toBe("msg-run"));
  expect(useProjectsStore.getState().projects[0].tasks[0].executionInputs).toEqual([{ id: "a", title: "A.md", fileRevision: "rev-a" }]);
  expect(projectAssetsUse).toHaveBeenCalledExactlyOnceWith("p1", ["/private-project/A.md"], undefined, { "/private-project/A.md": "rev-a" });
  expect(useSessionsStore.getState().drafts).toMatchObject({ "project-assets:p1": '["b"]', "project:p1": "单独的草稿" });
});

it("本机提交材料的内容变化时不能验收旧版本", async () => {
  const project: ProjectMeta = { ...baseProject,
    assets: [{ id: "asset", name: "A.md", path: "/private-project/A.md", fileRevision: "rev-a", kind: "file" }],
    tasks: [{ id: "task", title: "手工交付", status: "pending", scope: "personal", source: "manual",
      submittedAt: "2026-01-01", delivery: { id: "asset", title: "A.md" } }],
  };
  resetStores(project);
  render(<ProjectDetailView project={project} initialTab="task" onBack={vi.fn()} picker={picker} />);
  openTaskList();
  fireEvent.click(screen.getByRole("button", { name: /手工交付/ }));
  fireEvent.click(screen.getByRole("button", { name: "确认验收" }));
  vi.mocked(projectAssetsUse).mockRejectedValueOnce(new Error("交付副本内容已变化"));
  fireEvent.click(within(await screen.findByRole("dialog", { name: "确认验收任务？" })).getByRole("button", { name: "确认验收" }));
  expect(await screen.findByText(/交付副本内容已变化/)).toBeVisible();
  expect(projectAssetsUse).toHaveBeenLastCalledWith("p1", ["/private-project/A.md"], undefined, { "/private-project/A.md": "rev-a" });
  expect(useProjectsStore.getState().projects[0].tasks[0].acceptedAt).toBeUndefined();
});

it("accepts a manual task again after returning it for rework", async () => {
  const project: ProjectMeta = { ...baseProject, tasks: [{ id: "task", title: "手工交付", status: "completed", scope: "personal", source: "manual" }] };
  resetStores(project);
  render(<ProjectDetailView project={project} initialTab="task" onBack={vi.fn()} picker={picker} />);
  openTaskList();
  fireEvent.click(screen.getByRole("button", { name: /手工交付/ }));
  fireEvent.click(screen.getByRole("button", { name: "退回修改" }));
  const rework = screen.getByRole("dialog", { name: "退回任务修改" });
  fireEvent.change(within(rework).getByRole("textbox", { name: /退回原因/ }), { target: { value: "补充验收来源" } });
  fireEvent.click(within(rework).getByRole("button", { name: "退回任务" }));
  await waitFor(() => expect(rework).not.toBeInTheDocument());
  const task = screen.getByRole("region", { name: "任务：手工交付" });
  expect(await within(task).findByText("有阻塞")).toBeVisible();
  fireEvent.change(within(task).getByRole("combobox", { name: "任务状态" }), { target: { value: "completed" } });
  fireEvent.click(within(await screen.findByRole("dialog", { name: "确认验收任务？" })).getByRole("button", { name: "确认验收" }));
  await waitFor(() => expect(within(task).queryByText("有阻塞")).toBeNull());
  expect(useProjectsStore.getState().projects[0].tasks[0]).toMatchObject({ status: "completed", returnedAt: undefined });
});

describe("ProjectDetailView 项目 composer 接入首页 Composer", () => {
  it("only explicitly selected project assets are granted and forwarded, then consumed", async () => {
    const project = { ...baseProject, assets: [
      { id: "a", name: "A.md", path: "/private-project/A.md", kind: "file" as const },
      { id: "b", name: "B.md", path: "/private-project/B.md", kind: "file" as const },
    ] };
    resetStores(project);
    vi.mocked(projectAssetsUse).mockResolvedValue(["/private-project/A.md"]);
    const start = vi.fn<StartProjectConversation>().mockImplementation(async (_id, _message, _modelId, options) => {
      expect(await options?.prepareAttachments?.()).toEqual(["/private-project/A.md"]);
      useProjectsStore.getState().addConversation("p1", { sessionId: "s-asset", title: "引用资料", createdAt: "2026-01-01" });
      return "s-asset";
    });
    render(<ProjectDetailView project={project} onBack={vi.fn()} onStartConversation={start} models={models} defaultModelId="model-a" picker={picker} />);
    fireEvent.click(screen.getByRole("button", { name: "资料与成果" }));
    const row = within(screen.getByRole("complementary", { name: "资料与成果" })).getByText("A.md", { exact: true }).closest("article")!;
    fireEvent.click(within(row).getByRole("button", { name: "用于任务" }));
    const composer = screen.getByRole("textbox", { name: "输入问题或任务" }).closest(".echo-composer") as HTMLElement;
    expect(within(composer).getByRole("button", { name: "移除本次资料 A.md" })).toBeInTheDocument();
    expect(within(composer).getByRole("textbox")).toHaveAttribute("placeholder", "如何处理此文件？");
    fireEvent.change(screen.getByRole("textbox", { name: "输入问题或任务" }), { target: { value: "use chosen evidence" } });
    await send();
    await waitFor(() => expect(start).toHaveBeenCalledWith("p1", "use chosen evidence", "model-a", expect.objectContaining({ cwd: "/workspace" })));
    await waitFor(() => expect(screen.queryByRole("button", { name: "移除本次资料 A.md" })).toBeNull());
    expect(projectAssetsUse).toHaveBeenLastCalledWith("p1", ["/private-project/A.md"]);
    expect(useProjectsStore.getState().projects[0].tasks.find(t => t.sessionId === "s-asset")?.executionInputs)
      .toEqual([{ id: "a", title: "A.md" }]);
  });

  it("allows stale and valid project selections to be removed with no model configured", () => {
    const project = { ...baseProject, assets: [{ id: "a", name: "A.md", path: "/private-project/A.md", kind: "file" as const }] };
    resetStores(project);
    useSessionsStore.getState().setDraft("project-assets:p1", '["a","deleted"]');
    const openModelSettings = vi.fn();
    render(<ProjectDetailView project={project} onBack={vi.fn()} onOpenModelSettings={openModelSettings} picker={picker} />);
    const controls = screen.getByRole("group", { name: "本次项目资料" });
    expect(within(controls).getByRole("alert")).toHaveTextContent("部分项目资料已失效");
    fireEvent.click(within(controls).getByRole("button", { name: "移除失效选择" }));
    expect(useSessionsStore.getState().drafts["project-assets:p1"]).toBe('["a"]');
    fireEvent.click(within(controls).getByRole("button", { name: "移除本次资料 A.md" }));
    expect(screen.queryByRole("group", { name: "本次项目资料" })).toBeNull();
    expect(useSessionsStore.getState().drafts["project-assets:p1"]).toBeUndefined();
    expect(openModelSettings).not.toHaveBeenCalled();
  });

  it("native project-asset rejection preserves both selection and task draft", async () => {
    const project = { ...baseProject, assets: [{ id: "a", name: "A.md", path: "/private-project/A.md", kind: "file" as const }] };
    resetStores(project); useSessionsStore.getState().setDraft("project-assets:p1", '["a"]');
    vi.mocked(projectAssetsUse).mockRejectedValueOnce(new Error("所选项目资料已更改"));
    const createSession = vi.fn();
    const start: StartProjectConversation = async (_id, _message, _modelId, options) => {
      await options?.prepareAttachments?.();
      return createSession();
    };
    render(<ProjectDetailView project={project} onBack={vi.fn()} onStartConversation={start} models={models} defaultModelId="model-a" picker={picker} />);
    const input = screen.getByRole("textbox", { name: "输入问题或任务" });
    fireEvent.change(input, { target: { value: "retry me" } });
    await send();
    expect(await screen.findByRole("alert")).toHaveTextContent("所选项目资料已更改");
    expect(createSession).not.toHaveBeenCalled(); expect(input).toHaveValue("retry me");
    expect(screen.getByRole("button", { name: "移除本次资料 A.md" })).toBeInTheDocument();
  });

  it("目录不可用时保留草稿和资料，重选后仅对本次任务生效", async () => {
    const project = { ...baseProject, assets: [{ id: "a", name: "A.md", path: "/private-project/A.md", kind: "file" as const }] };
    resetStores(project);
    useSessionsStore.getState().setDraft("project-assets:p1", '["a"]');
    useSessionsStore.getState().setDraft("project-workspace:p1", "/missing");
    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce("/available");
    const start = vi.fn()
      .mockRejectedValueOnce(new Error("无法解析会话工作区：/missing"))
      .mockResolvedValueOnce("session-1");
    render(<ProjectDetailView project={project} onBack={vi.fn()} onStartConversation={start} models={models} defaultModelId="model-a" picker={picker} />);
    const input = screen.getByRole("textbox", { name: "输入问题或任务" });
    fireEvent.change(input, { target: { value: "保留这条任务草稿" } });
    await send();
    expect(await screen.findByRole("alert")).toHaveTextContent("工作目录不可用");
    expect(input).toHaveValue("保留这条任务草稿");
    expect(screen.getByRole("button", { name: "移除本次资料 A.md" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重新选择工作目录" }));
    const recovery = screen.getByRole("dialog", { name: "我的工作目录" });
    expect(within(recovery).getByText("/missing")).toBeVisible();
    const chooseFolder = within(recovery).getByRole("button", { name: "选择文件夹" });
    expect(chooseFolder).toHaveFocus();
    fireEvent.click(chooseFolder);
    await within(recovery).findByText("/available");
    fireEvent.click(within(recovery).getByRole("button", { name: "关闭我的工作目录" }));
    await send();
    await waitFor(() => expect(start).toHaveBeenLastCalledWith("p1", "保留这条任务草稿", "model-a", expect.objectContaining({ cwd: "/available", expectedPermissionMode: "ask" })));
    await waitFor(() => expect(useSessionsStore.getState().drafts["project-workspace:p1"]).toBeUndefined());
    expect(screen.queryByRole("button", { name: "重新选择工作目录" })).toBeNull();
    expect(useProjectsStore.getState().projects[0].cwd).toBe("/workspace");
  });

  it("切换目录前确认恢复草稿中的相对引用，并保留原文", async () => {
    resetStores();
    useSessionsStore.getState().setDraft("project:p1", "请检查 @src/index.ts#start");
    vi.mocked(filesystemPickDirectory).mockResolvedValue("/other");
    const start = vi.fn().mockRejectedValueOnce(new Error("无法解析会话工作区：/workspace"));
    render(<ProjectDetailView project={baseProject} onBack={vi.fn()} onStartConversation={start} models={models} defaultModelId="model-a" picker={picker} />);
    await send();
    fireEvent.click(await screen.findByRole("button", { name: "重新选择工作目录" }));
    const directory = screen.getByRole("dialog", { name: "我的工作目录" });
    const choose = () => fireEvent.click(within(directory).getByRole("button", { name: "选择文件夹" }));
    choose();
    const confirmation = await screen.findByRole("dialog", { name: "更改草稿的工作目录？" });
    expect(confirmation).toHaveTextContent("/workspace");
    expect(confirmation).toHaveTextContent("/other");
    expect(confirmation).toHaveTextContent("相对 @ 引用");
    fireEvent.click(within(confirmation).getByRole("button", { name: "取消" }));
    expect(within(directory).getAllByText("/workspace")).toHaveLength(2);
    choose();
    fireEvent.click(await screen.findByRole("button", { name: "切换目录" }));
    await within(directory).findByText("/other");
    fireEvent.click(within(directory).getByRole("button", { name: "使用项目工作目录" }));
    expect(await screen.findByRole("dialog", { name: "更改草稿的工作目录？" })).toHaveTextContent("相对 @ 引用");
    fireEvent.click(screen.getByRole("button", { name: "切换目录" }));
    await waitFor(() => expect(within(directory).getAllByText("/workspace")).toHaveLength(2));
    expect(screen.getByRole("textbox", { name: "输入问题或任务" })).toHaveValue("请检查 @src/index.ts#start");
    fireEvent.click(within(directory).getByRole("button", { name: "修改默认目录" }));
    const settings = screen.getByRole("dialog", { name: "项目设置" });
    expect(within(settings).getByRole("button", { name: "选择文件夹" })).toHaveFocus();
  });

  it.each([true, false])("工作项使用当前所选目录和资料，独立草稿存在时保留设置 %s", async hasSeparateDraft => {
    const project: ProjectMeta = {
      ...baseProject,
      defaultModelId: "model-a",
      tasks: [{ id: "task", title: "核对发布", status: "pending", scope: "personal", source: "manual", modelId: "model-b" }],
      assets: [{ id: "a", name: "A.md", path: "/private-project/A.md", kind: "file" }],
    };
    resetStores(project);
    const drafts = useSessionsStore.getState();
    const text = hasSeparateDraft ? "待发送 @src/app.ts" : "";
    drafts.setDraft("project:p1", text);
    drafts.setDraft("project-workspace:p1", "/task");
    drafts.setDraft("project-assets:p1", '["a"]');
    const start = vi.fn<StartProjectConversation>().mockImplementation(async (_id, _message, _modelId, options) => {
      expect(await options?.prepareAttachments?.()).toEqual(["/private-project/A.md"]);
      return "work-session";
    });
    const detail = <ProjectDetailView project={project} onBack={vi.fn()} onStartConversation={start} models={models} picker={picker} />;
    const page = render(detail);
    fireEvent.click(await screen.findByRole("button", { name: "请求批准" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^完全访问/ }));
    fireEvent.click(screen.getByRole("button", { name: "开启完全访问" }));
    expect(await screen.findByRole("button", { name: "完全访问权限" })).toBeVisible();
    openTaskList();
    fireEvent.click(screen.getByRole("button", { name: /核对发布/ }));
    const run = screen.getByRole("button", { name: "开始执行" });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(useProjectsStore.getState().projects[0].tasks[0].sessionId).toBe("work-session"));
    expect(start).toHaveBeenCalledWith("p1", expect.stringContaining("核对发布"), "model-b", expect.objectContaining({
      cwd: "/task", expectedPermissionMode: "always-approve",
    }));
    fireEvent.click(screen.getByRole("button", { name: "返回任务列表" }));
    fireEvent.click(screen.getByRole("button", { name: "返回任务会话" }));
    expect(await screen.findByRole("button", { name: "完全访问权限" })).toBeInTheDocument();
    expect(useProjectsStore.getState().projects[0].defaultModelId).toBe("model-a");
    expect(useSessionsStore.getState().drafts["project-assets:p1"]).toBe(hasSeparateDraft ? '["a"]' : undefined);
    expect(useSessionsStore.getState().drafts["project-workspace:p1"]).toBe(hasSeparateDraft ? "/task" : undefined);
    expect(screen.getByRole("textbox", { name: "输入问题或任务" })).toHaveValue(text);
    if (hasSeparateDraft) {
      page.unmount();
      start.mockResolvedValueOnce("draft-session");
      render(detail);
      expect(await screen.findByRole("button", { name: "完全访问权限" })).toBeVisible();
      await send();
      await waitFor(() => expect(start).toHaveBeenLastCalledWith("p1", text, "model-a", expect.objectContaining({
        expectedPermissionMode: "always-approve",
      })));
      expect(await screen.findByRole("button", { name: "完全访问权限" })).toBeVisible();
    }
  });

  it.each([
    baseProject,
    { ...baseProject, instructions: "只在完成时保存", experts: [{ id: "a1", name: "需求分析师" }] },
  ])("shows collapsible project context and keeps explicit preferences in settings", project => {
    resetStores(project);
    render(
      <ProjectDetailView
        project={project}
        onBack={vi.fn()}
        onStartConversation={vi.fn()}
        models={models}
        defaultModelId="model-a"
        picker={picker}
      />,
    );
    expect(screen.queryByText("本次任务上下文")).toBeNull();
    expect(screen.queryByText("项目默认偏好：")).toBeNull();
    expect(screen.queryByRole("group", { name: "本次项目资料" })).toBeNull();
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "项目更多操作" }));
    expect(screen.queryByRole("menuitem", { name: "我的工作目录" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "项目设置" }));
    const advanced = screen.getByText("高级选项");
    expect(advanced.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(advanced);
    expect(screen.getByText("新任务执行偏好")).toBeVisible();
    expect(screen.getByRole("textbox", { name: /^项目指令/ })).toHaveValue(project.instructions ?? "");
  });

  it("项目主页使用任务会话输入框，不单独显示工作目录", async () => {
    resetStores({ ...baseProject, instructions: "只在完成时保存" });
    render(
      <ProjectDetailView
        project={{ ...baseProject, instructions: "只在完成时保存" }}
        onBack={vi.fn()}
        onStartConversation={vi.fn()}
        models={models}
        defaultModelId="model-a"
        picker={picker}
      />,
    );
    expect(screen.getByRole("heading", { name: baseProject.name })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "今天想完成什么？" })).toBeNull();
    const input = screen.getByRole("textbox", { name: "输入问题或任务" });
    expect(input).toHaveAttribute("placeholder", "让 Echo 在这个项目里做什么？");
    expect(document.querySelector(".project-home-composer .echo-composer__workspace-header")).toBeNull();
    const settings = screen.getByRole("group", { name: "任务执行设置" });
    const permissions = await within(settings).findByRole("button", { name: "请求批准" });
    expect(permissions).toHaveAttribute("aria-haspopup", "menu");
    const card = input.closest(".echo-composer");
    expect(card).toHaveClass("echo-composer--compact");
    expect(card).not.toHaveClass("echo-composer--home");
    expect(card).toContainElement(settings);
    expect(screen.getByText("AI 可能出错，请核实重要信息")).toBeVisible();
  });

  it("模型列表为空 + defaultModelId 不可用时显示外置 alert + 前往设置模型按钮", () => {
    useProjectsStore.setState({
      projects: [{ ...structuredClone(baseProject), defaultModelId: "organization/removed-model" }],
    });
    const onOpenModelSettings = vi.fn();
    render(
      <ProjectDetailView
        project={baseProject}
        onBack={vi.fn()}
        onStartConversation={vi.fn()}
        models={[]}
        picker={picker}
        onOpenModelSettings={onOpenModelSettings}
      />,
    );
    const alerts = screen.getAllByRole("alert");
    expect(alerts.map((node) => node.textContent).join(" ")).not.toContain("organization/");
    expect(
      alerts.some((node) => node.textContent?.includes("原项目模型")),
    ).toBe(true);
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "前往设置模型" }));
    expect(onOpenModelSettings).toHaveBeenCalledTimes(1);
  });

  it("Composer 模型列表为空时显示 setupHint 引导去设置模型", () => {
    resetStores();
    render(
      <ProjectDetailView
        project={baseProject}
        onBack={vi.fn()}
        onStartConversation={vi.fn()}
        models={[]}
        picker={picker}
        onOpenModelSettings={vi.fn()}
      />,
    );
    expect(screen.getByText("请先在「设置 → 模型」配置模型")).toBeInTheDocument();
  });

  it("切换任务会话和资料后恢复项目草稿，保留独立首页草稿", () => {
    resetStores();
    useSessionsStore.getState().setDraft(HOME_DRAFT_KEY, "保留首页草稿");
    render(
      <ProjectDetailView
        project={baseProject}
        onBack={vi.fn()}
        onStartConversation={vi.fn()}
        models={models}
        defaultModelId="model-a"
        picker={picker}
      />,
    );
    const composer = screen.getByRole("textbox", { name: "输入问题或任务" });
    expect(composer).toHaveValue("");
    fireEvent.change(composer, { target: { value: "草稿 A" } });
    expect(useSessionsStore.getState().drafts[HOME_DRAFT_KEY]).toBe("保留首页草稿");
    expect(useSessionsStore.getState().drafts["project:p1"]).toBe("草稿 A");
    expect(composer).toHaveValue("草稿 A");

    fireEvent.click(screen.getByRole("button", { name: "资料与成果" }));
    expect(screen.queryByPlaceholderText(/Shift\+Enter/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭资料与成果" }));
    expect(screen.getByRole("textbox", { name: "输入问题或任务" })).toHaveValue("草稿 A");
  });

  it("项目会话沿用首页模型选择器，发送本次指定的模型、目录、权限与附件准备", async () => {
    resetStores();
    const onStartConversation = vi.fn<StartProjectConversation>().mockResolvedValue("session-1");
    render(
      <ProjectDetailView
        project={baseProject}
        onBack={vi.fn()}
        onStartConversation={onStartConversation}
        models={models}
        defaultModelId="model-a"
        picker={picker}
      />,
    );
    const composer = screen.getByRole("textbox", { name: "输入问题或任务" });
    fireEvent.click(screen.getByRole("button", { name: "模型 A" }));
    fireEvent.click(screen.getByRole("option", { name: "模型 B" }));
    expect(useSessionsStore.getState().drafts["project-model:p1"]).toBe("model-b");
    fireEvent.change(composer, { target: { value: "请分析附件" } });
    await send();

    await waitFor(() => expect(onStartConversation).toHaveBeenCalled());
    const [id, message, model, options] = onStartConversation.mock.calls[0];
    expect([id, message, model]).toEqual(["p1", "请分析附件", "model-b"]);
    expect(useSessionsStore.getState().drafts["project-model:p1"]).toBeUndefined();
    expect(options).toMatchObject({ cwd: "/workspace", expectedPermissionMode: "ask" });
    expect(await options?.prepareAttachments?.()).toEqual([]);
  });

  it("onStartConversation 抛错时显示发送失败 alert 并保留输入", async () => {
    resetStores();
    const onStartConversation = vi.fn().mockRejectedValue(new Error("Network down"));
    render(
      <ProjectDetailView
        project={baseProject}
        onBack={vi.fn()}
        onStartConversation={onStartConversation}
        models={models}
        defaultModelId="model-a"
        picker={picker}
      />,
    );
    const composer = screen.getByRole("textbox", { name: "输入问题或任务" });
    fireEvent.change(composer, { target: { value: "测试抛错" } });
    await send();

    await waitFor(() => {
      const alerts = screen.getAllByRole("alert");
      expect(alerts.some((node) => node.textContent?.includes("Network down"))).toBe(true);
    });
    expect(composer).toHaveValue("测试抛错");
  });
});
