import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { GlobalTooltip } from "../GlobalTooltip";
import { ProjectsPanel } from "../ProjectsPanel";
import { ProjectCatalogNotice } from "../ProjectCatalogNotice";
import { Sidebar } from "../Sidebar";
import { hydrateProjectsFromBackend, useProjectsStore, type ProjectMeta, type ProjectTab } from "@/stores/projects-store";
import { filesystemPickDirectory, projectsLoad, projectsPrepareWorkspace, projectsSave } from "@/lib/agent-client";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { useSessionsStore } from "@/stores/sessions-store";
import { publicationKey, sharedProjectId, updateSharedProjectReadState, useSharedProjectCatalog } from "@/lib/project-sharing";
import { projectCollaborationCapabilities, teamProjectRequest, type ProjectConversationSettings, type TeamProjectSnapshot } from "@/lib/team-project-client";

vi.mock("@/lib/team-project-client", async original => ({
  ...await original<object>(), teamProjectRequest: vi.fn().mockResolvedValue([]),
  projectCollaborationCapabilities: vi.fn(),
}));

vi.mock("../project-picker", async () => {
  const actual = await vi.importActual<typeof import("../project-picker")>("../project-picker");
  return {
    ...actual,
    useProjectPickerOptions: () => ({
      options: { connectors: [], experts: [], skills: [] },
      loading: false,
      error: null,
    }),
  };
});

vi.mock("@/lib/agent-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/agent-client")>("@/lib/agent-client");
  return {
    ...actual,
    filesystemPickDirectory: vi.fn().mockResolvedValue(null),
    projectsPrepareWorkspace: vi.fn(async (id: string) => `/workspace/Projects/${id}`),
    projectsSave: vi.fn().mockResolvedValue(undefined),
    projectsLoad: vi.fn().mockResolvedValue([]),
    permissionModeGet: vi.fn().mockResolvedValue({
      permissionMode: "always-approve", configuredPermissionMode: "always-approve", locked: true,
    }),
  };
});

const project: ProjectMeta = {
  id: "project-1",
  name: "测试项目",
  createdAt: new Date().toISOString(),
  connectors: [],
  experts: [],
  skills: [],
  plans: [],
  tasks: [],
  assets: [],
  members: [],
  conversations: [],
};

const shared: TeamProjectSnapshot = {
  id: "shared-1", name: "共享交付", goal: "按期交付", scopeId: "org", ownerId: "owner",
  role: "admin", revision: 1, updatedAt: 1, members: [], tasks: [], assets: [], decisions: [], events: [],
};
const linked = { ...project, sharedProjects: { org: shared.id } };
const deletionCapabilities = { version: 5, projectDeletion: true, memberSearch: true, memberRoles: true, idempotentCreate: true };
const login = () => useOrgSessionStore.setState({
  session: { loggedIn: true, accountGeneration: 1, accountId: "org" }, boundaryRevision: 1,
});

async function openFromSidebar(id = project.id, focusDraft = false, tab: ProjectTab = "overview") {
  await act(async () => useProjectsStore.getState().setActiveProjectId(id, focusDraft, tab));
}

function SharedCatalogProbe() {
  const catalog = useSharedProjectCatalog();
  return <output data-testid="shared-catalog">{JSON.stringify(catalog.projects)}</output>;
}

function requestProjectCreation() {
  act(() => useProjectsStore.getState().setPanelRequest({ kind: "create" }));
}

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: width });
  Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: height });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

function rect(top: number, bottom: number): DOMRect {
  return {
    x: 820,
    y: top,
    top,
    bottom,
    left: 820,
    right: 860,
    width: 40,
    height: bottom - top,
    toJSON: () => ({}),
  };
}

describe("ProjectsPanel 项目操作菜单", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(teamProjectRequest).mockResolvedValue([]);
    vi.mocked(projectCollaborationCapabilities).mockResolvedValue(deletionCapabilities);
    useOrgSessionStore.setState({ session: null, hydrated: true, boundaryRevision: 0 });
    setViewport(1000, 600);
    useProjectsStore.setState({
      projects: [structuredClone(project)],
      activeProjectId: null,
      persisting: false,
      persistError: null,
    });
  });

  afterEach(() => vi.restoreAllMocks());

  async function conflictOnFile(deleted?: "local" | "disk", account?: string) {
    const file = { id: "asset-1", kind: "file" as const, name: "反馈明细.xlsx", path: "/private/internal", sizeBytes: 512,
      originShared: account ? { account, projectId: shared.id } : undefined };
    localStorage.setItem("echoagent.projects.pending-backend-sync", "1");
    localStorage.setItem("echoagent.projects.hydration-base", JSON.stringify([{ ...project, assets: [file] }]));
    useProjectsStore.setState({ projects: [{ ...project, assets: deleted === "local" ? [] : [{ ...file, sizeBytes: 1024 }] }] });
    const saved = [{ ...project, assets: deleted === "disk" ? [] : [{ ...file, sizeBytes: 2048 }] }];
    vi.mocked(projectsLoad).mockResolvedValueOnce(saved).mockResolvedValueOnce(saved);
    await expect(hydrateProjectsFromBackend()).rejects.toThrow("并发修改");
    render(<ProjectCatalogNotice />);
    expect(screen.getByRole("alert")).toHaveTextContent("反馈明细.xlsx");
  }

  it.each(["local", "disk"] as const)("资料在 %s 删除时明确区分保留和删除，取消确认不丢弃修改", async deleted => {
    await conflictOnFile(deleted);
    expect(screen.getByRole("alert")).not.toHaveTextContent("/private/internal");
    fireEvent.click(screen.getByRole("button", { name: "删除资料" }));
    const dialog = await screen.findByRole("alertdialog", { name: "确认删除资料？" });
    expect(dialog).toHaveTextContent("反馈明细.xlsx");
    expect(dialog).not.toHaveTextContent("asset-1");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(projectsSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "保留资料" }));
    await waitFor(() => expect(projectsSave).toHaveBeenCalledOnce());
    expect(useProjectsStore.getState().projects[0].assets[0].sizeBytes).toBe(deleted === "local" ? 2048 : 1024);
  });

  it("仅在确认删除资料后才应用删除", async () => {
    await conflictOnFile("local");
    fireEvent.click(screen.getByRole("button", { name: "删除资料" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(projectsSave).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "删除资料" }));
    await waitFor(() => expect(projectsSave).toHaveBeenCalledOnce());
    expect(useProjectsStore.getState().projects[0].assets).toEqual([]);
  });

  it("切换账号时收起资料删除确认，不显示跨账号的内容或操作", async () => {
    login();
    await conflictOnFile("local", "org");
    fireEvent.click(screen.getByRole("button", { name: "删除资料" }));
    await screen.findByRole("alertdialog");
    act(() => useOrgSessionStore.setState({ session: null, boundaryRevision: 2 }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("alert")).not.toHaveTextContent("反馈明细.xlsx");
    expect(projectsSave).not.toHaveBeenCalled();
    act(login);
    fireEvent.click(screen.getByRole("button", { name: "保留资料" }));
    await waitFor(() => expect(projectsSave).toHaveBeenCalledOnce());
  });

  it("同名资料只展示可读的版本摘要，明确选择并确认后才保存", async () => {
    await conflictOnFile();
    fireEvent.click(screen.getByRole("button", { name: "查看变更" }));
    const dialog = await screen.findByRole("dialog", { name: "选择要保留的版本" });
    const view = within(dialog);
    expect(dialog).not.toHaveTextContent(/asset-1|\/private\/internal|sizeBytes/);
    expect(view.getByRole("radio", { name: /本次修改.*1\.0 KB/s })).not.toBeChecked();
    const confirm = view.getByRole("button", { name: "保留所选版本" });
    fireEvent.click(confirm);
    expect(await view.findByRole("alert")).toHaveTextContent("请选择要保留的版本");
    expect(projectsSave).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole("radio", { name: /已保存的版本.*2\.0 KB/s }));
    fireEvent.click(confirm);
    await waitFor(() => expect(projectsSave).toHaveBeenCalledOnce());
    expect(useProjectsStore.getState().projects[0].assets[0].sizeBytes).toBe(2048);
  });

  it.each(["local","disk"])("多组织关联的本机项目可撤销并发删除，确认界面不显示其他账号的内容，删除端 %s", async side => {
    login();
    const disk = { ...project, sharedProjects: { org:"a", other:"b" },
      conversations: ["org","other"].map(account => ({
        sessionId: account, title: "另一组织的会话", createdAt: project.createdAt,
        originShared: { account, projectId: account === "org" ? "a" : "b" }
      })) };
    const rows = side === "local" ? [disk] : [];
    if (side === "disk") useProjectsStore.setState({projects:[disk]});
    vi.mocked(projectsLoad).mockResolvedValueOnce(rows).mockResolvedValueOnce(rows);
    const read = hydrateProjectsFromBackend();
    if (side === "local") await Promise.allSettled([read, useProjectsStore.getState().remove(project.id)]);
    else {
      useProjectsStore.getState().rename(project.id,"未保存的编辑");
      await expect(read).rejects.toThrow("并发修改");
    }
    expect(projectsSave).not.toHaveBeenCalled();
    render(<ProjectCatalogNotice />);
    expect(screen.getByRole("alert")).not.toHaveTextContent("另一组织的会话");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button",{ name: side === "local" ? "取消删除并保留项目" : "确认恢复本机项目" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(useProjectsStore.getState().projects[0].conversations).toHaveLength(2);
    expect(localStorage.getItem("echoagent.projects.pending-deletions")).toBeNull();
  });

  it("updates the sidebar catalog unread counts after a confirmed read", async () => {
    login();
    let receipt = { unreadCount: 4, lastReadSequence: 3, latestSequence: 7 };
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "list" ? [{ ...shared, ...receipt }] : undefined);
    render(<SharedCatalogProbe />);
    await waitFor(() => expect(JSON.parse(screen.getByTestId("shared-catalog").textContent!)).toMatchObject([{ id: shared.id, unreadCount: 4 }]));
    receipt = { ...receipt, unreadCount: 0, lastReadSequence: 7 };
    await act(async () => updateSharedProjectReadState(1, shared.id, receipt));
    expect(JSON.parse(screen.getByTestId("shared-catalog").textContent!)).toMatchObject([{ id: shared.id, unreadCount: 0 }]);
  });

  it.each([
    { id: project.id, action: "邀请同事" },
    { id: `shared:${shared.id}`, action: "项目群" },
  ])("项目页的「项目文件」和「$action」只显示图标，悬停显示名称", async ({ id, action }) => {
    login();
    const snapshot = { ...shared, unreadCount: 123 };
    vi.mocked(teamProjectRequest).mockImplementation(async request => request === "list" ? [snapshot] : snapshot);
    render(<><ProjectsPanel /><GlobalTooltip /></>);
    await openFromSidebar(id);

    for (const name of ["项目文件", action]) {
      const button = await screen.findByRole("button", { name });
      expect(button.querySelector("svg")).toBeVisible();
      expect(button).not.toHaveTextContent(name);
      fireEvent.pointerOver(button);
      expect(await screen.findByRole("tooltip")).toHaveTextContent(name);
      fireEvent.pointerOut(button);
      expect(screen.queryByRole("tooltip")).toBeNull();
    }
    if (action === "项目群") {
      const group = screen.getByRole("button", { name: action });
      expect(group).toHaveTextContent("99+");
      expect(group).toHaveAttribute("aria-description", "123 条未读消息");
    }
  });

  it("开启项目协作后用项目群图标替换邀请同事图标", async () => {
    login();
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "snapshot" ? shared : [shared]);
    render(<ProjectsPanel />);
    await openFromSidebar();
    expect(await screen.findByRole("button", { name: "邀请同事" })).toBeVisible();

    await act(async () => useProjectsStore.getState().linkSharedProject(project.id, "org", shared.id));
    expect(await screen.findByRole("button", { name: "项目群" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "邀请同事" })).toBeNull();
  });

  it("keeps local and organization discussion drafts separate when switching scope", async () => {
    login();
    useProjectsStore.setState({ projects: [linked] });
    const drafts = useSessionsStore.getState();
    drafts.setDraft(`project-chat:${linked.id}`, "留在本机的讨论");
    drafts.setDraft(`project-chat:org:${shared.id}`, "组织讨论草稿");
    vi.mocked(projectCollaborationCapabilities).mockResolvedValue({ ...deletionCapabilities, projectConversation: true });
    vi.mocked(teamProjectRequest).mockImplementation(async action => {
      if (action === "list") return [shared];
      if (action === "snapshot") return shared;
      return { messages: [], experts: [], pendingReplies: 0, hasOlder: false };
    });
    const view = render(<ProjectsPanel />);
    try {
      await openFromSidebar(`shared:${shared.id}`);
      fireEvent.click(screen.getByRole("button", { name: "项目群" }));
      expect(await screen.findByRole("textbox", { name: "项目消息" })).toHaveValue("组织讨论草稿");
      fireEvent.click(screen.getByRole("button", { name: /更多操作$/ }));
      fireEvent.click(screen.getByRole("menuitem", { name: "本机讨论" }));
      expect(await screen.findByRole("textbox", { name: "项目消息" })).toHaveValue("留在本机的讨论");
      fireEvent.click(screen.getByRole("button", { name: "项目群" }));
      expect(await screen.findByRole("textbox", { name: "项目消息" })).toHaveValue("组织讨论草稿");
    } finally {
      view.unmount();
      drafts.setDraft(`project-chat:${linked.id}`, "");
      drafts.setDraft(`project-chat:org:${shared.id}`, "");
    }
  });

  it.each(["切到任务后收到回执", "返回讨论后收到回执", "返回讨论后另写草稿"])("仅引用任务的消息发送后不会污染后续草稿 · %s", async scenario => {
    login();
    const task = { id: "budget", title: "复核报价", description: "", acceptance: "", status: "pending" as const,
      revision: 1, updatedAt: 1, assigneeId: null, assigneeName: null };
    const snapshot = { ...shared, tasks: [task] };
    const message = { id: "original", sequence: 1, createdAt: 1, text: "请先检查报价。", author: { id: "member", name: "周宁", kind: "human" } };
    const key = `project-chat:org:${shared.id}`;
    const drafts = useSessionsStore.getState();
    drafts.setDraft(`${key}:composition`, JSON.stringify({ text: "", mentions: [], taskIds: [task.id], replyTo: message.id }));
    useProjectsStore.setState({ projects: [linked] });
    let acknowledge!: () => void;
    const pending = new Promise<void>(resolve => { acknowledge = resolve; });
    vi.mocked(projectCollaborationCapabilities).mockResolvedValue({ ...deletionCapabilities, projectConversation: true });
    vi.mocked(teamProjectRequest).mockImplementation(async action => {
      if (action === "list") return [snapshot];
      if (action === "snapshot") return snapshot;
      if (action === "sendConversationMessage") {
        await pending;
        return { ...message, id: "sent", sequence: 2, text: "", replyTo: message.id };
      }
      return { messages: [message], experts: [], hasOlder: false };
    });
    const view = render(<ProjectsPanel />);
    try {
      await openFromSidebar(`shared:${shared.id}`);
      fireEvent.click(screen.getByRole("button", { name: "项目群" }));
      const remove = () => screen.queryByRole("button", { name: "移除引用任务 复核报价" });
      const cancel = () => screen.queryByRole("button", { name: "取消引用回复" });
      await waitFor(() => expect(remove()).toBeVisible());
      expect(cancel()).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "发送项目消息" }));
      await waitFor(() => expect(useSessionsStore.getState().drafts[`${key}:request`]).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "关闭项目群" }));
      expect(screen.queryByRole("textbox", { name: "项目消息" })).toBeNull();
      const reopen = () => fireEvent.click(screen.getByRole("button", { name: "项目群" }));
      if (scenario !== "切到任务后收到回执") {
        reopen();
        expect(remove()).toBeVisible();
      }
      const changed = scenario === "返回讨论后另写草稿";
      if (changed) {
        fireEvent.click(remove()!);
        fireEvent.change(screen.getByRole("textbox", { name: "项目消息" }), { target: { value: "新草稿" } });
      }
      await act(async () => acknowledge());
      await waitFor(() => expect(useSessionsStore.getState().drafts[`${key}:request`]).toBeUndefined());
      if (scenario === "切到任务后收到回执") reopen();
      expect(remove()).toBeNull();
      expect(screen.getByRole("textbox", { name: "项目消息" })).toHaveValue(changed ? "新草稿" : "");
      if (changed) {
        expect(cancel()).toBeVisible();
        expect(JSON.parse(useSessionsStore.getState().drafts[`${key}:composition`])).toEqual({ text: "新草稿", mentions: [], replyTo: message.id });
      } else {
        expect(cancel()).toBeNull();
        expect(useSessionsStore.getState().drafts[`${key}:composition`]).toBeUndefined();
      }
    } finally {
      acknowledge();
      view.unmount();
      for (const suffix of ["", ":composition", ":request"]) drafts.setDraft(key + suffix, "");
    }
  });

  it.each(["group", "workbench"])("saves the shared model and scope through the %s entry", async entry => {
    login();
    let projectSettings: ProjectConversationSettings = {
      inputServices: { analysis: true, chat: "chat.example", documents: true },
      modelId: null, activeModelId: "default", modelOptions: [{ id: "default", label: "组织默认模型" }, { id: "review", label: "核验模型" }],
      scopeIds: [], scopeOptions: [{ id: "standards", name: "组织验收标准" }], revision: 1, canManage: true,
    };
    vi.mocked(projectCollaborationCapabilities).mockResolvedValue({ ...deletionCapabilities, projectConversation: true, projectConversationSettings: true });
    vi.mocked(teamProjectRequest).mockImplementation(async action => {
      if (action === "list") return [shared];
      if (action === "snapshot") return shared;
      if (action === "conversation") return { messages: [], experts: [] };
      if (action === "conversationSettings") return projectSettings;
      if (action === "updateConversationSettings") {
        projectSettings = { ...projectSettings, activeModelId: "review", modelId: "review", scopeIds: ["standards"], revision: 2 };
        return projectSettings;
      }
      throw new Error(`Unexpected action ${action}`);
    });
    const user = userEvent.setup();
    render(<ProjectsPanel />);
    await openFromSidebar(`shared:${shared.id}`);
    await screen.findByRole("heading", { name: shared.name });
    if (entry === "workbench") {
      await user.click(await screen.findByRole("button", { name: /更多操作$/ }));
      const settings = await screen.findByRole("menuitem", { name: "项目设置" });
      await waitFor(() => expect(settings).toBeEnabled());
      await user.click(settings);
      await user.click(screen.getByText("高级选项"));
      await user.click(await screen.findByRole("button", { name: "共享对话设置" }));
    } else {
      await user.click(await screen.findByRole("button", { name: "项目群" }));
      await user.click(await screen.findByRole("button", { name: "群设置" }));
    }
    const dialog = await screen.findByRole("dialog", { name: entry === "workbench" ? "共享对话设置" : "群设置" });
    const model = await within(dialog).findByRole("combobox", { name: "共享对话模型" });
    expect(within(dialog).getByText(/chat.example.*升级组织服务/)).toBeVisible();
    expect(within(dialog).getByRole("checkbox", { name: /项目文档/ })).toBeChecked();
    await user.click(model);
    const menu = await screen.findByRole("listbox", { name: "共享对话模型" });
    await user.click(within(menu).getByRole("option", { name: "核验模型" }));
    await user.click(within(dialog).getByRole("checkbox", { name: "组织验收标准" }));
    if (entry === "group") {
      await user.click(within(dialog).getByRole("button", { name: /项目成员/ }));
      await user.click(await screen.findByRole("button", { name: "继续编辑" }));
      expect(model).toHaveValue("review");
    }
    await user.click(within(dialog).getByRole("button", { name: entry === "workbench" ? "保存共享设置" : "保存" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(teamProjectRequest).toHaveBeenCalledWith("updateConversationSettings", shared.id, { expectedRevision: 1, modelId: "review", scopeIds: ["standards"] }, undefined, expect.anything());
    if (entry === "workbench") {
      await user.click(screen.getByRole("button", { name: "关闭项目设置" }));
      await user.click(screen.getByRole("button", { name: "项目群" }));
    }
    expect(await screen.findByRole("textbox", { name: "项目消息" })).toBeVisible();
    await user.click(await screen.findByRole("button", { name: "群设置" }));
    const saved = await screen.findByRole("dialog", { name: "群设置" });
    expect(await within(saved).findByRole("combobox", { name: "共享对话模型" })).toHaveValue("review");
    expect(within(saved).getByRole("checkbox", { name: "组织验收标准" })).toBeChecked();
  });

  it("项目页头菜单通过 body portal 渲染，不受页面堆叠上下文限制", async () => {
    render(<ProjectsPanel />);
    await openFromSidebar();
    const trigger = screen.getByRole("button", { name: "测试项目 更多操作" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(rect(200, 228));

    fireEvent.click(trigger);

    const menu = screen.getByRole("menu", { name: "测试项目 操作菜单" });
    const layer = menu.parentElement!;
    expect(layer.parentElement?.parentElement).toBe(document.body);
    expect(layer).toHaveStyle({ position: "fixed", zIndex: "var(--echo-layer-popover)" });
    await waitFor(() => expect(layer).toHaveAttribute("data-side", "bottom"));
    expect(screen.getByRole("menuitem", { name: "删除" })).toBeVisible();
  });

  it("共享目录读取或掉线时仍可请求新建项目，并通过 notice 重试连接", async () => {
    let rejectRequest!: (reason: Error) => void;
    const reason = "refresh organization session: error sending request for url (https://org.example/api/v1/auth/refresh)";
    vi.mocked(teamProjectRequest).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject; }));
    useProjectsStore.setState({ projects: [] });
    login();
    render(<ProjectsPanel />);
    expect(screen.getByRole("heading", { name: "项目" })).toBeVisible();
    requestProjectCreation();
    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("正在读取共享项目")).not.toBeInTheDocument();
    await act(async () => rejectRequest(new Error(reason)));
    expect(screen.getByText("暂时无法连接组织服务")).toBeVisible();
    expect(screen.getByText(reason).closest("details")).not.toHaveAttribute("open");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByText("暂时无法连接组织服务")).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "项目" })).toBeVisible();
  });

  it("中途断网保留已知共享目录，侧栏打开重试成功后才关联本机记录", async () => {
    vi.mocked(teamProjectRequest).mockResolvedValueOnce([shared]);
    login();
    const first = render(<SharedCatalogProbe />);
    await waitFor(() => expect(screen.getByTestId("shared-catalog")).toHaveTextContent(shared.name));
    first.unmount();

    vi.mocked(teamProjectRequest).mockRejectedValue(new Error("network disconnected"));
    render(<ProjectsPanel />);
    expect(screen.getByRole("heading", { name: "项目" })).toBeVisible();
    await waitFor(() => expect(vi.mocked(teamProjectRequest).mock.calls.filter(([action]) => action === "list")).toHaveLength(2));
    expect(useProjectsStore.getState().projects).toEqual([project]);

    await openFromSidebar(`shared:${shared.id}`);
    expect(await screen.findByText("暂时无法连接组织服务")).toBeVisible();
    expect(useProjectsStore.getState().projects).toEqual([project]);
    vi.mocked(projectCollaborationCapabilities).mockResolvedValue({ ...deletionCapabilities, projectConversation: true });
    vi.mocked(teamProjectRequest).mockImplementation(async action => {
      if (action === "snapshot") return shared;
      if (action === "conversation") return { messages: [], experts: [] };
      return [shared];
    });
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: shared.name })).toBeVisible());
    expect(await screen.findByRole("textbox", { name: "输入问题或任务" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "项目群" }));
    expect(await screen.findByRole("textbox", { name: "项目消息" })).toBeVisible();
    expect(useProjectsStore.getState().projects.find(item => item.name === shared.name)?.sharedProjects).toEqual({ org: shared.id });
    expect(vi.mocked(teamProjectRequest).mock.calls.filter(([action]) => action === "snapshot")).toHaveLength(2);
  });

  it("已关联项目可读取本机资料，权限不足时共享操作保持锁定", async () => {
    const asset = { id: "private-file", name: "本机资料.md", kind: "file" as const, path: "/project/local.md" };
    login();
    useProjectsStore.setState({ projects: [{ ...linked, assets: [asset] }] });
    vi.mocked(teamProjectRequest).mockImplementation(async action => {
      if (action === "list") return [shared];
      throw new Error("HTTP 403 Forbidden");
    });
    render(<ProjectsPanel />);
    await openFromSidebar(linked.id);
    expect(await screen.findByText("当前无法访问此共享项目")).toBeVisible();
    expect(screen.getByText(/此设备上的任务和资料仍可查看/)).toBeVisible();
    expect(screen.queryByText(/位参与者/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /更多操作$/ }));
    expect(screen.getByRole("menuitem", { name: "问项目" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "项目文件" }));
    expect(within(screen.getByRole("dialog", { name: "项目文件" })).getByRole("button", { name: asset.name })).toBeVisible();
    expect(screen.getByRole("button", { name: "添加资料" })).toBeDisabled();
  });

  it("在同一项目中仍可通过导航分别打开项目对话和执行草稿", async () => {
    const onViewChange = vi.fn();
    render(<ProjectsPanel models={[{ id: "model-a", label: "模型" }]} defaultModelId="model-a" onViewChange={onViewChange} />);
    expect(onViewChange).toHaveBeenLastCalledWith(null);
    await openFromSidebar(project.id, false, "conversation");
    expect(screen.getByRole("textbox", { name: "项目消息" })).toBeVisible();
    expect(onViewChange).toHaveBeenLastCalledWith({ projectId: project.id, tab: "conversation" });
    act(() => useProjectsStore.getState().setActiveProjectId(project.id, true, "overview"));
    expect(await screen.findByRole("textbox", { name: "输入问题或任务" })).toBeVisible();
    expect(onViewChange).toHaveBeenLastCalledWith({ projectId: project.id, tab: "overview" });
    act(() => useProjectsStore.getState().setActiveProjectId(project.id, false, "conversation"));
    expect(await screen.findByRole("textbox", { name: "项目消息" })).toBeVisible();
    expect(onViewChange).toHaveBeenLastCalledWith({ projectId: project.id, tab: "conversation" });
    expect(useProjectsStore.getState().activeProjectId).toBeNull();
  });

  it("reports sidebar project switches, returning to templates and leaving project details", async () => {
    const second = { ...project, id: "project-2", name: "第二项目" };
    useProjectsStore.setState({ projects: [project, second] });
    const onViewChange = vi.fn();
    const view = render(<ProjectsPanel onViewChange={onViewChange} />);
    expect(screen.queryByRole("heading", { name: "我的工作空间" })).not.toBeInTheDocument();
    await openFromSidebar();
    expect(onViewChange).toHaveBeenLastCalledWith({ projectId: project.id, tab: "overview" });

    act(() => useProjectsStore.getState().setActiveProjectId(second.id, false, "overview"));
    expect(onViewChange).toHaveBeenLastCalledWith({ projectId: second.id, tab: "overview" });
    const projectHeading = screen.getByRole("heading", { name: second.name });
    const returnToProjects = within(projectHeading.closest("header")!).getByRole("button", { name: "返回项目列表" });
    expect(returnToProjects).toHaveTextContent("项目");
    fireEvent.click(returnToProjects);
    expect(screen.getByRole("heading", { name: "项目" })).toBeVisible();
    expect(onViewChange).toHaveBeenLastCalledWith(null);

    await openFromSidebar(second.id);
    expect(onViewChange).toHaveBeenLastCalledWith({ projectId: second.id, tab: "overview" });
    view.unmount();
    expect(onViewChange).toHaveBeenLastCalledWith(null);
  });

  it("共享目录加载失败时保留本机关联并在项目页提供重试", async () => {
    const remote = { ...shared, id: "another-shared", name: "新邀请的项目" };
    vi.mocked(teamProjectRequest).mockRejectedValueOnce(new Error("network disconnected")).mockResolvedValueOnce([shared, remote]);
    login();
    useProjectsStore.setState({ projects: [linked] });
    render(<><ProjectsPanel /><SharedCatalogProbe /></>);
    expect(await screen.findByText("暂时无法连接组织服务")).toBeVisible();
    expect(useProjectsStore.getState().projects).toEqual([linked]);
    expect(screen.getByRole("heading", { name: "项目" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByText("暂时无法连接组织服务")).not.toBeInTheDocument());
    expect(vi.mocked(teamProjectRequest).mock.calls.filter(([action]) => action === "list")).toHaveLength(2);
    expect(JSON.parse(screen.getByTestId("shared-catalog").textContent!)).toMatchObject([{ id: shared.id }, { id: remote.id }]);
    expect(useProjectsStore.getState().projects).toEqual([linked]);
  });

  it("成员收到已删除状态后保留本机资料并解除当前共享关联", async () => {
    const asset = { id: "private-file", name: "本机资料.md", kind: "file" as const, path: "/project/local.md" };
    vi.mocked(teamProjectRequest).mockImplementation(async action => {
      if (action === "list") return [{ ...shared, role: "viewer" }];
      throw new Error("共享项目已删除");
    });
    login();
    useProjectsStore.setState({ projects: [{ ...linked, assets: [asset] }] });
    render(<><ProjectsPanel /><SharedCatalogProbe /></>);
    await openFromSidebar(linked.id);
    expect(await screen.findByText("共享项目已删除")).toBeVisible();
    expect(screen.queryByRole("button", { name: "问项目" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "项目文件" }));
    expect(within(screen.getByRole("dialog", { name: "项目文件" })).getByRole("button", { name: asset.name })).toBeVisible();
    expect(screen.getByRole("button", { name: "添加资料" })).toBeEnabled();
    expect(useProjectsStore.getState().projects[0]).toMatchObject({ id: linked.id, assets: [asset], deletedSharedProjects: { org: shared.id } });
    expect(sharedProjectId(useProjectsStore.getState().projects[0], "org")).toBeUndefined();
    expect(JSON.parse(screen.getByTestId("shared-catalog").textContent!)).not.toContainEqual(expect.objectContaining({ id: shared.id }));
    expect(vi.mocked(projectsSave).mock.calls.some(([, , removals]) => removals?.length)).toBe(false);
  });

  it("账号切换后关闭组织项目，不能从本机项目入口重新打开其他账号的镜像", async () => {
    login();
    const mirror = { ...linked, originShared: { account: "org", projectId: shared.id } };
    useProjectsStore.setState({ projects: [mirror] });
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "snapshot" ? shared : [shared]);
    render(<ProjectsPanel />);
    await openFromSidebar(mirror.id);
    expect(await screen.findByRole("heading", { name: shared.name })).toBeVisible();
    act(() => useOrgSessionStore.setState({
      session: { loggedIn: true, accountGeneration: 2, accountId: "another" }, boundaryRevision: 2,
    }));
    await openFromSidebar(mirror.id);
    expect(screen.queryByRole("button", { name: "项目进展" })).toBeNull();
    expect(screen.queryByText(mirror.name)).toBeNull();
    expect(useProjectsStore.getState().projects).toHaveLength(1);
  });

  it("从助理定位同一组织边界的团队任务，仅打开当前有效记录", async () => {
    login();
    const task = { id:"remote", title:"团队待办", description:"", acceptance:"", assigneeId:null, assigneeName:null,
      status:"pending", revision:2, updatedAt:1 } as const;
    const saved = { ...linked, tasks:[{ id:"local", title:"本地关联", source:"manual", scope:"shared", status:"pending",
      sharedTasks:{org:{projectId:shared.id,taskId:task.id}} } as const] };
    useProjectsStore.setState({ projects:[saved] });
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "snapshot" ? {...shared,tasks:[task]} : [shared]);
    const run=vi.fn();
    render(<ProjectsPanel onStartTeamWork={run} />);
    const request={kind:"shared-task",sharedProjectId:shared.id,taskId:task.id,boundary:1} as const;
    await act(async()=>useProjectsStore.getState().setPanelRequest({...request,boundary:0}));
    expect(screen.queryByRole("region",{name:"任务：团队待办"})).toBeNull();
    await act(async()=>useProjectsStore.getState().setPanelRequest(request));
    expect(await screen.findByRole("region",{name:"任务：团队待办"})).toBeVisible();
    expect(run).not.toHaveBeenCalled();
  });

  it("从助理直接打开本项目设置与定时工作",async()=>{
    render(<ProjectsPanel />);
    await openFromSidebar(project.id,false,"settings");
    expect(await screen.findByRole("dialog",{name:"项目设置"})).toBeVisible();
    fireEvent.click(screen.getByRole("button",{name:"关闭项目设置"}));
    await openFromSidebar(project.id,false,"schedule");
    expect(await screen.findByRole("dialog",{name:/定时工作/})).toBeVisible();
    expect(screen.queryByRole("dialog",{name:"项目设置"})).toBeNull();
  });

  it("侧栏待办直接打开详情，支持切换任务、执行和从会话菜单重新查看详情", async () => {
    const pending = { id: "first", title: "准备材料", scope: "personal", status: "pending", source: "manual" } as const;
    useProjectsStore.setState({ projects: [{ ...project, tasks: [pending, { ...pending, id: "second", title: "核对材料" }] }] });
    useSessionsStore.setState({ projectsOpen: true, drafts: { [`project:${project.id}`]: "未发送草稿" } });
    const start = vi.fn(async () => {
      useProjectsStore.getState().addConversation(project.id, {
        sessionId: "execution", title: pending.title, createdAt: project.createdAt,
      });
      return "execution";
    });
    const select = vi.fn();
    const noop = () => {};
    render(<>
      <Sidebar activeNav="项目" onNewSession={noop} onSelect={select} onNavigate={noop}
        onOpenSettings={noop} onOpenSearch={noop} onPlaceholder={noop}
        onProjectAction={useProjectsStore.getState().setPanelRequest} />
      <ProjectsPanel onStartProjectConversation={start} models={[{ id: "model-a", label: "模型" }]} defaultModelId="model-a" />
    </>);
    const sidebar = within(screen.getByRole("region", { name: "项目列表" }));
    fireEvent.click(sidebar.getByRole("button", { name: "核对材料 · 待开始" }));
    expect(await screen.findByRole("region", { name: "任务：核对材料" })).toBeVisible();
    fireEvent.click(sidebar.getByRole("button", { name: "准备材料 · 待开始" }));
    expect(await screen.findByRole("region", { name: "任务：准备材料" })).toBeVisible();
    expect(start).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    const run = screen.getByRole("button", { name: "开始执行" });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(sidebar.queryByRole("button", { name: "准备材料 · 待开始" })).toBeNull());
    expect(sidebar.getAllByText("准备材料")).toHaveLength(1);
    expect(start).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "关闭任务详情" }));
    fireEvent.click(sidebar.getByRole("button", { name: "准备材料的会话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "任务详情" }));
    expect(await screen.findByRole("region", { name: "任务：准备材料" })).toBeVisible();
    expect(useSessionsStore.getState().drafts[`project:${project.id}`]).toBe("未发送草稿");
    fireEvent.click(sidebar.getByText("准备材料"));
    expect(select).toHaveBeenCalledWith("execution", expect.any(String));
  });

  it("个人项目隐藏进展和活动记录，开启协作后可查看两者并准备周报草稿", async () => {
    useOrgSessionStore.getState().setSession({ loggedIn: true, accountId: "org", accountGeneration: 1,
      user: { id: "owner", username: "owner", displayName: "项目负责人", role: "member", clearance: 1 } });
    const snapshot: TeamProjectSnapshot = { ...shared, tasks: [{
      id: "task1", title: "修复阻断问题", status: "pending", revision: 1, description: "", acceptance: "", updatedAt: 1,
      assigneeId: null, assigneeName: null,
    }] };
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "snapshot" ? snapshot : [shared]);
    const start = vi.fn();
    render(<ProjectsPanel onStartProjectConversation={start} models={[{ id: "model-a", label: "模型" }]} defaultModelId="model-a" />);
    await openFromSidebar();
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    expect(await screen.findByRole("menuitem", { name: "项目设置" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "项目进展" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "活动记录" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    await act(async () => useProjectsStore.getState().linkSharedProject(project.id, "org", shared.id));
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "活动记录" }));
    expect(await screen.findByRole("heading", { name: "活动记录" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "关闭活动记录" }));
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "项目进展" }));
    const progress = await screen.findByRole("dialog", { name: "项目进展" });
    fireEvent.click(await within(progress).findByRole("button", { name: "用 Echo 整理周报" }));
    expect(progress).not.toBeInTheDocument();
    const draft = screen.getByRole("textbox", { name: "输入问题或任务" }) as HTMLTextAreaElement;
    expect(draft.value).toContain("修复阻断问题");
    expect(start).not.toHaveBeenCalled();
  });

  it("从项目菜单进入本人提醒和项目设置，关闭后回到项目", async () => {
    login();
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "snapshot" ? shared : [shared]);
    useProjectsStore.setState({ projects: [linked] });
    render(<ProjectsPanel />);
    await openFromSidebar(linked.id, true);
    const menu = async (name: string) => {
      fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
      fireEvent.click(await screen.findByRole("menuitem", { name }));
    };
    await menu("我的提醒");
    const dialog = await screen.findByRole("dialog", { name: "我的提醒" });
    expect(within(dialog).getByRole("switch", { name: "微信提醒" })).not.toBeChecked();
    const close = within(dialog).getByRole("button", { name: "关闭我的提醒" });
    await waitFor(() => expect(close).toBeEnabled());
    fireEvent.click(close);
    await menu("项目设置");
    const settings = await screen.findByRole("dialog", { name: "项目设置" });
    const directory = within(settings).getByRole("group", { name: /工作目录/ });
    expect(within(directory).getByRole("button", { name: "更换本机文件夹" })).toBeEnabled();
    fireEvent.click(within(settings).getByRole("button", { name: "关闭项目设置" }));
    expect(screen.getByRole("button", { name: /更多操作$/ })).toBeVisible();
  });

  it("设置中可直接移除资源、更换文件夹或恢复项目默认目录，保存前只更新草稿", async () => {
    const cwd = "/work/clients/产品资料";
    const skills = [{ id: "doc", name: "文档检查" }];
    useProjectsStore.setState({ projects: [{ ...project, cwd, skills }] });
    render(<ProjectsPanel />);
    await openFromSidebar();
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "项目设置" }));
    const dialog = within(await screen.findByRole("dialog", { name: "项目设置" }));
    expect(dialog.getByRole("textbox", { name: "项目名称" })).toHaveFocus();
    expect(dialog.getByText("产品资料")).toHaveAttribute("title", cwd);
    fireEvent.click(dialog.getByRole("button", { name: "移除 文档检查" }));
    expect(dialog.queryByText("文档检查")).toBeNull();
    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce("/workspace/新目录");
    const choose = dialog.getByRole("button", { name: "更换本机文件夹" });
    fireEvent.click(choose);
    expect(await dialog.findByText("新目录")).toBeVisible();
    expect(choose).toHaveFocus();
    fireEvent.click(dialog.getByRole("button", { name: "恢复项目默认目录" }));
    expect(dialog.getByText("保存后将使用项目默认目录")).toBeVisible();
    expect(choose).toHaveFocus();
    expect(useProjectsStore.getState().projects[0]).toMatchObject({ cwd, skills });
    fireEvent.click(dialog.getByRole("button", { name: "保存设置" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "项目设置" })).toBeNull());
    expect(useProjectsStore.getState().projects[0]).toMatchObject({ cwd: `/workspace/Projects/${project.id}`, skills: [] });
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "项目设置" }));
    const reopened = within(await screen.findByRole("dialog", { name: "项目设置" }));
    expect(reopened.getByText("当前使用项目默认目录")).toHaveAttribute("title", `/workspace/Projects/${project.id}`);
    expect(reopened.getByRole("button", { name: "更换本机文件夹" })).toBeEnabled();
    expect(reopened.queryByRole("button", { name: "恢复项目默认目录" })).toBeNull();
  });

  it("共享项目页头保留管理入口，直接使用底部输入框发起任务", async () => {
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "list" ? [shared] : shared);
    login();
    useProjectsStore.setState({ projects: [linked] });
    const startTeamWork = vi.fn();
    render(<ProjectsPanel onStartTeamWork={startTeamWork} models={[{ id: "model-a", label: "模型" }]} defaultModelId="model-a" />);
    await openFromSidebar(linked.id);
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    const menu = screen.getByRole("menu", { name: "共享交付 操作菜单" });
    await waitFor(() => expect(menu).toBeVisible());
    expect(within(menu).getByRole("menuitem", { name: "重命名" })).toBeVisible();
    expect(within(menu).getByRole("menuitem", { name: "删除共享项目" })).toBeVisible();
    expect(within(menu).getByRole("menuitem", { name: "移除本机记录" })).toBeVisible();
    expect(within(menu).queryByRole("menuitem", { name: "发起项目任务" })).not.toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(await screen.findByRole("textbox", { name: "输入问题或任务" })).toBeVisible();
    expect(screen.queryByText(/执行报告对项目成员可见/)).toBeNull();
    expect(startTeamWork).not.toHaveBeenCalled();
  });

  it("共享项目的查看者不会获得重命名、执行或删除入口", async () => {
    const viewer = { ...shared, role: "viewer" as const };
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "list" ? [viewer] : viewer);
    login();
    useProjectsStore.setState({ projects: [linked] });
    render(<ProjectsPanel onStartTeamWork={vi.fn()} />);
    await openFromSidebar(linked.id);
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    const menu = screen.getByRole("menu", { name: "共享交付 操作菜单" });
    await waitFor(() => expect(menu).toBeVisible());
    expect(within(menu).queryByRole("menuitem", { name: "重命名" })).not.toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "发起项目任务" })).not.toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "删除共享项目" })).not.toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "移除本机记录" })).toBeVisible();
  });

  it.each([
    { source: "有本机记录", localProjects: [linked], sidebarName: linked.name },
    { source: "仅组织端", localProjects: [], sidebarName: shared.name },
  ])("管理员从侧栏删除共享项目（$source）时沿用确认流程", async ({ localProjects, sidebarName }) => {
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "delete" ? { id: shared.id } : [shared]);
    login();
    useProjectsStore.setState({ projects: localProjects });
    const noop = () => {};
    render(<>
      <Sidebar activeNav="项目" onNewSession={noop} onSelect={noop} onNavigate={noop}
        onOpenSettings={noop} onOpenSearch={noop} onPlaceholder={noop}
        onProjectAction={useProjectsStore.getState().setPanelRequest} />
      <ProjectsPanel />
    </>);
    const sidebar = screen.getByRole("complementary");
    const trigger = await within(sidebar).findByRole("button", { name: `${sidebarName} 项目操作` });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: `${sidebarName} 项目菜单` });
    expect(within(menu).queryAllByRole("menuitem", { name: "移除本机记录" })).toHaveLength(localProjects.length);
    fireEvent.click(await within(menu).findByRole("menuitem", { name: "删除共享项目" }));
    const dialog = screen.getByRole("alertdialog", { name: "删除共享项目「共享交付」？" });
    expect(dialog).toHaveTextContent("所有成员将失去项目、共享任务和资料的访问权限。操作将记入组织审计。");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(trigger).toHaveFocus();
    expect(vi.mocked(teamProjectRequest).mock.calls.some(([action]) => action === "delete")).toBe(false);

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除共享项目" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(teamProjectRequest).toHaveBeenCalledWith("delete", shared.id, { expectedRevision: shared.revision }, undefined,
      expect.objectContaining({ expectedGeneration: 1 }));
    const remaining = useProjectsStore.getState().projects;
    expect(remaining.map(project => project.id)).toEqual(localProjects.map(project => project.id));
    expect(remaining.every(project => !sharedProjectId(project, "org"))).toBe(true);
  });

  it("只有组织服务确认后才移除共享项目，并忽略之前在途的列表响应", async () => {
    let resolveOldList!: (projects: TeamProjectSnapshot[]) => void;
    let resolveDelete!: (result: { id: string }) => void;
    let lists = 0;
    vi.mocked(teamProjectRequest).mockImplementation(async action => {
      if (action === "list") {
        lists += 1;
        return lists === 1 ? [shared] : lists === 2 ? new Promise<TeamProjectSnapshot[]>(resolve => { resolveOldList = resolve; }) : [];
      }
      if (action === "snapshot") return shared;
      if (action === "delete") return new Promise<{ id: string }>(resolve => { resolveDelete = resolve; });
      return [];
    });
    login();
    useProjectsStore.setState({ projects: [linked] });
    render(<><ProjectsPanel /><SharedCatalogProbe /></>);
    await openFromSidebar(linked.id);
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除共享项目" }));
    const dialog = screen.getByRole("alertdialog", { name: "删除共享项目「共享交付」？" });
    expect(vi.mocked(teamProjectRequest).mock.calls.some(([action]) => action === "delete")).toBe(false);
    fireEvent.focus(window);
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(teamProjectRequest).toHaveBeenCalledWith("delete", shared.id, { expectedRevision: shared.revision }, undefined,
      expect.objectContaining({ expectedGeneration: 1 })));
    expect(sharedProjectId(useProjectsStore.getState().projects[0], "org")).toBe(shared.id);
    expect(JSON.parse(screen.getByTestId("shared-catalog").textContent!)).toContainEqual(expect.objectContaining({ id: shared.id }));
    await act(async () => resolveDelete({ id: shared.id }));
    await act(async () => resolveOldList([shared]));
    expect(sharedProjectId(useProjectsStore.getState().projects[0], "org")).toBeUndefined();
    expect(useProjectsStore.getState().projects).toMatchObject([{ id: linked.id, deletedSharedProjects: { org: shared.id } }]);
    expect(JSON.parse(screen.getByTestId("shared-catalog").textContent!)).not.toContainEqual(expect.objectContaining({ id: shared.id }));
    expect(screen.getByRole("heading", { name: project.name })).toBeVisible();
    expect(vi.mocked(projectsSave).mock.calls.some(([, , removals]) => removals?.length)).toBe(false);
  });

  it("旧服务明确提示无法删除共享项目，本机记录和共享卡片都保留", async () => {
    vi.mocked(projectCollaborationCapabilities).mockResolvedValue({ ...deletionCapabilities, projectDeletion: false });
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "list" ? [shared] : shared);
    login();
    useProjectsStore.setState({ projects: [linked] });
    render(<><ProjectsPanel /><SharedCatalogProbe /></>);
    await openFromSidebar(linked.id);
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除共享项目" }));
    const dialog = screen.getByRole("alertdialog", { name: "删除共享项目「共享交付」？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("当前组织服务版本尚不支持删除共享项目");
    expect(vi.mocked(teamProjectRequest).mock.calls.some(([action]) => action === "delete")).toBe(false);
    expect(useProjectsStore.getState().projects).toEqual([linked]);
    expect(JSON.parse(screen.getByTestId("shared-catalog").textContent!)).toContainEqual(expect.objectContaining({ id: shared.id }));
    expect(vi.mocked(projectsSave).mock.calls.some(([, , removals]) => removals?.length)).toBe(false);
  });

  it("删除组织端只解除当前关联，保留本机数据和其他组织的旧版关联", async () => {
    const asset = { id: "private-file", name: "本机资料.md", kind: "file" as const, path: "/project/local.md", sharedAssets: { org: { projectId: shared.id, documentId: "doc" } } };
    const task = { id: "task", title: "本机任务", source: "manual", scope: "personal" as const, status: "pending" as const };
    const kept = { ...linked, assets: [asset], tasks: [task] };
    const legacy = { ...project, id: "legacy-local", name: "旧版关联项目" };
    localStorage.setItem(publicationKey(kept.id, "other"), JSON.stringify({ projectId: "other-shared" }));
    localStorage.setItem(publicationKey(legacy.id, "org"), JSON.stringify({ projectId: shared.id }));
    // A stale browser record can survive a failed cache eviction.
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {});
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "list" ? [shared] : action === "delete" ? { id: shared.id } : shared);
    login();
    useProjectsStore.setState({ projects: [kept, legacy] });
    render(<ProjectsPanel />);
    await openFromSidebar(kept.id);
    const [trigger] = await screen.findAllByRole("button", { name: "共享交付 更多操作" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除共享项目" }));
    const dialog = screen.getByRole("alertdialog", { name: "删除共享项目「共享交付」？" });
    expect(dialog).toHaveTextContent("本机项目记录和资料副本会保留");
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    const [saved, savedLegacy] = useProjectsStore.getState().projects;
    expect(saved).toMatchObject({ id: kept.id, tasks: [task], assets: [asset], deletedSharedProjects: { org: shared.id } });
    expect(sharedProjectId(saved, "org")).toBeUndefined();
    expect(sharedProjectId(saved, "other")).toBe("other-shared");
    expect(sharedProjectId(savedLegacy, "org")).toBeUndefined();
    await openFromSidebar(legacy.id);
    expect(await screen.findByRole("heading", { name: legacy.name })).toBeVisible();
    expect(vi.mocked(projectsSave).mock.calls.some(([, , removals]) => removals?.length)).toBe(false);
  });

  it("解除共享的本机保存失败后可单独重试", async () => {
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "list" ? [shared] : action === "delete" ? { id: shared.id } : shared);
    vi.mocked(projectsSave).mockRejectedValueOnce(new Error("磁盘空间不足"));
    login();
    useProjectsStore.setState({ projects: [linked] });
    const toast = vi.fn();
    render(<ProjectsPanel onToast={toast} />);
    await openFromSidebar(linked.id);
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除共享项目" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining("本机关联保存失败")));
    fireEvent.click(screen.getByRole("button", { name: "返回项目列表" }));
    const retry = await screen.findByRole("button", { name: "重试保存" });
    expect(useProjectsStore.getState().projects[0].id).toBe(linked.id);
    fireEvent.click(retry);
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(projectsSave).toHaveBeenLastCalledWith([expect.objectContaining({ deletedSharedProjects: { org: shared.id } })]);
    expect(vi.mocked(teamProjectRequest).mock.calls.filter(([action]) => action === "delete")).toHaveLength(1);
    expect(vi.mocked(projectsSave).mock.calls.some(([, , removals]) => removals?.length)).toBe(false);
  });

  it("移除本机记录后解释组织项目仍可访问，并可从侧栏重新打开", async () => {
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "list" ? [shared] : shared);
    login();
    useProjectsStore.setState({ projects: [linked] });
    const onToast = vi.fn();
    render(<><ProjectsPanel onToast={onToast} /><SharedCatalogProbe /></>);
    await openFromSidebar(linked.id);
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "移除本机记录" }));
    const dialog = screen.getByRole("alertdialog", { name: "移除「共享交付」的本机记录？" });
    expect(dialog).toHaveTextContent("组织端的共享项目仍可访问");
    fireEvent.click(within(dialog).getByRole("button", { name: "移除" }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("已移除本机记录。组织端的共享项目仍可访问。"));
    expect(screen.getByRole("heading", { name: "项目" })).toBeVisible();
    expect(useProjectsStore.getState().projects).toEqual([]);
    expect(JSON.parse(screen.getByTestId("shared-catalog").textContent!)).toContainEqual(expect.objectContaining({ id: shared.id }));
    await openFromSidebar(`shared:${shared.id}`);
    expect(await screen.findByRole("heading", { name: shared.name })).toBeVisible();
    expect(useProjectsStore.getState().projects).toMatchObject([{ sharedProjects: { org: shared.id } }]);
  });

  it("管理员通过页头重命名组织端项目，使用当前版本且不另建本机记录", async () => {
    vi.mocked(teamProjectRequest).mockImplementation(async action => action === "list" ? [shared] : shared);
    login();
    useProjectsStore.setState({ projects: [linked] });
    render(<ProjectsPanel />);
    await openFromSidebar(linked.id);
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const dialog = screen.getByRole("dialog", { name: "重命名项目“共享交付”" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "项目名称" }), { target: { value: "新版交付" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(teamProjectRequest).toHaveBeenCalledWith("update", shared.id,
      { name: "新版交付", goal: shared.goal, expectedRevision: shared.revision }, undefined,
      expect.objectContaining({ expectedGeneration: 1 })));
    await waitFor(() => expect(useProjectsStore.getState().projects).toMatchObject([{ id: linked.id, name: "新版交付", sharedProjects: { org: shared.id } }]));
  });

  it("发现其他管理员已更名时保留输入并要求重新核对", async () => {
    const renamed = { ...shared, name: "其他管理员的名称", revision: shared.revision + 1 };
    let snapshots = 0;
    vi.mocked(teamProjectRequest).mockImplementation(async action => {
      if (action === "list") return [snapshots > 1 ? renamed : shared];
      if (action === "snapshot") return ++snapshots === 1 ? shared : renamed;
      return renamed;
    });
    login();
    useProjectsStore.setState({ projects: [linked] });
    render(<ProjectsPanel />);
    await openFromSidebar(linked.id);
    fireEvent.click(await screen.findByRole("button", { name: /更多操作$/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const dialog = screen.getByRole("dialog", { name: "重命名项目“共享交付”" });
    const input = within(dialog).getByRole("textbox", { name: "项目名称" });
    fireEvent.change(input, { target: { value: "我填写的名称" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(renamed.name);
    expect(input).toHaveValue("我填写的名称");
    expect(vi.mocked(teamProjectRequest).mock.calls.some(([action]) => action === "update")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(teamProjectRequest).toHaveBeenCalledWith("update", shared.id,
      { name: "我填写的名称", goal: renamed.goal, expectedRevision: renamed.revision }, undefined, expect.anything()));
  });

  it("切换组织身份后，迟到的共享项目快照无法创建本机记录", async () => {
    let resolveSnapshot!: (value: TeamProjectSnapshot) => void;
    vi.mocked(teamProjectRequest).mockResolvedValueOnce([shared]).mockImplementationOnce(() =>
      new Promise(resolve => { resolveSnapshot = resolve; }));
    login();
    render(<ProjectsPanel />);
    await openFromSidebar(`shared:${shared.id}`);
    expect(screen.getByRole("status")).toHaveTextContent("正在连接共享项目");
    act(() => useOrgSessionStore.getState().clearSession());
    await act(async () => resolveSnapshot(shared));
    expect(screen.queryByText(shared.name)).not.toBeInTheDocument();
    expect(useProjectsStore.getState().projects).toEqual([project]);
  });

  it("本地项目菜单不再提供发起任务入口，底部输入框按项目目录和权限发送原文", async () => {
    const item = { ...project, cwd: "/project" };
    useProjectsStore.setState({ projects: [item] });
    const onStartProjectConversation = vi.fn().mockResolvedValue("session-1");
    render(<ProjectsPanel onStartProjectConversation={onStartProjectConversation}
      models={[{ id: "model-a", label: "模型" }]} defaultModelId="model-a" />);
    await openFromSidebar(item.id);
    fireEvent.click(screen.getByRole("button", { name: "测试项目 更多操作" }));
    const menu = screen.getByRole("menu", { name: "测试项目 操作菜单" });
    expect(within(menu).queryByRole("menuitem", { name: "发起项目任务" })).not.toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.change(screen.getByRole("textbox", { name: "输入问题或任务" }), { target: { value: "整理项目资料" } });
    const send = screen.getByRole("button", { name: "发送" });
    await waitFor(() => expect(send).toBeEnabled());
    expect(onStartProjectConversation).not.toHaveBeenCalled();
    fireEvent.click(send);
    await waitFor(() => expect(onStartProjectConversation).toHaveBeenCalledExactlyOnceWith(
      item.id, "整理项目资料", "model-a", expect.objectContaining({ cwd: item.cwd, expectedPermissionMode: "always-approve" }),
    ));
  });

  it("页头菜单在底部空间不足时向上展开", async () => {
    render(<ProjectsPanel />);
    await openFromSidebar();
    const trigger = screen.getByRole("button", { name: "测试项目 更多操作" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(rect(540, 568));

    fireEvent.click(trigger);

    const menu = screen.getByRole("menu");
    const layer = menu.parentElement!;
    Object.defineProperties(layer, { offsetHeight: { value: 180 }, offsetWidth: { value: 224 } });
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(layer).toHaveAttribute("data-side", "top"));
    const offset = layer.style.transform.match(/^translate\(([-.\d]+)px, ([-.\d]+)px\)$/);
    expect(offset).not.toBeNull();
    expect(Number(offset![2]) + layer.offsetHeight).toBeLessThan(540);
  });

  it("页面滚动后跟随触发按钮重新定位", async () => {
    render(<ProjectsPanel />);
    await openFromSidebar();
    const trigger = screen.getByRole("button", { name: "测试项目 更多操作" });
    let triggerRect = rect(200, 228);
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => triggerRect);

    fireEvent.click(trigger);
    const layer = screen.getByRole("menu").parentElement!;
    Object.defineProperties(layer, { offsetHeight: { value: 180 }, offsetWidth: { value: 224 } });
    await waitFor(() => expect(layer).toHaveAttribute("data-side", "bottom"));

    triggerRect = rect(540, 568);
    fireEvent.scroll(window);
    await waitFor(() => expect(layer).toHaveAttribute("data-side", "top"));
  });

  it("Portal 中的删除项可点击并执行原有删除流程", async () => {
    render(<ProjectsPanel />);
    await openFromSidebar();
    const trigger = screen.getByRole("button", { name: "测试项目 更多操作" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(rect(200, 228));

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    const dialog = screen.getByRole("alertdialog", { name: "删除项目「测试项目」？" });
    expect(dialog).toHaveTextContent("将删除本机的项目任务、设置、讨论和专家工作记忆");
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));

    await waitFor(() => expect(projectsSave).toHaveBeenCalledWith([], undefined, ["project-1"]));
    await waitFor(() => expect(useProjectsStore.getState().projects).toEqual([]));
    await waitFor(() => expect(screen.getByText("从侧边栏打开或新建项目。")).toHaveFocus());
  });

  it("保留本机项目和讨论草稿直到宿主确认删除", async () => {
    vi.mocked(projectsSave).mockImplementation(async (_projects, _name, removals) => {
      if (removals?.includes(project.id)) throw new Error("磁盘空间不足");
    });
    const drafts = useSessionsStore.getState();
    drafts.setDraft("project-chat:project-1", "仍要保留的本机讨论草稿");
    const view = render(<ProjectsPanel />);
    await openFromSidebar();
    try {
      fireEvent.click(screen.getByRole("button", { name: "测试项目 更多操作" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
      const dialog = screen.getByRole("alertdialog", { name: "删除项目「测试项目」？" });
      fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
      await waitFor(() => expect(projectsSave).toHaveBeenCalledWith([], undefined, [project.id]));
      expect(await within(dialog).findByText("磁盘空间不足")).toBeVisible();
      expect(useProjectsStore.getState().projects).toEqual([project]);
      expect(useSessionsStore.getState().drafts["project-chat:project-1"]).toBe("仍要保留的本机讨论草稿");
    } finally {
      view.unmount();
      drafts.setDraft("project-chat:project-1", "");
      vi.mocked(projectsSave).mockResolvedValue(undefined);
    }
  });

  it("删除确认默认聚焦取消，圈定 Tab 并在 Escape 后恢复菜单触发器", async () => {
    render(<ProjectsPanel />);
    await openFromSidebar();
    const trigger = screen.getByRole("button", { name: "测试项目 更多操作" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(rect(200, 228));
    trigger.focus();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    const dialog = screen.getByRole("alertdialog", { name: "删除项目「测试项目」？" });
    const cancel = within(dialog).getByRole("button", { name: "取消" });
    const remove = within(dialog).getByRole("button", { name: "删除" });
    await waitFor(() => expect(cancel).toHaveFocus());

    remove.focus();
    const user = userEvent.setup();
    await user.tab();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "关闭对话框" })).toHaveFocus());

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog", { name: /删除项目/ })).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("点击外部或按 Escape 都会关闭菜单", async () => {
    render(<ProjectsPanel />);
    await openFromSidebar();
    const trigger = screen.getByRole("button", { name: "测试项目 更多操作" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(rect(200, 228));

    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(trigger);
    fireEvent.mouseDown(screen.getByRole("heading", { name: project.name }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("项目指令直接可编辑，关闭草稿可以继续编辑并保存", async () => {
    render(<ProjectsPanel />);
    requestProjectCreation();
    const dialog = screen.getByRole("dialog", { name: "新建项目" });
    const input = within(dialog).getByPlaceholderText("请输入项目名称");
    fireEvent.change(input, { target: { value: "项目草稿" } });
    const instructions = within(dialog).getByRole("textbox", { name: /项目指令/ });
    fireEvent.change(instructions, { target: { value: "保留自定义规范" } });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("alertdialog", { name: "舍弃未保存的修改？" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    expect(input).toHaveValue("项目草稿");
    expect(instructions).toHaveValue("保留自定义规范");
    fireEvent.click(within(dialog).getByRole("button", { name: "创建项目" }));
    await waitFor(() => expect(useProjectsStore.getState().projects[0]).toMatchObject({
      name: "项目草稿", instructions: "保留自定义规范",
    }));
  });

  it("保存失败后保留同一项目身份，重试成功后才进入项目", async () => {
    vi.mocked(projectsSave).mockRejectedValueOnce(new Error("磁盘暂不可用"));
    render(<ProjectsPanel />);
    requestProjectCreation();
    const dialog = screen.getByRole("dialog", { name: "新建项目" });
    fireEvent.change(within(dialog).getByPlaceholderText("请输入项目名称"), { target: { value: "重试项目" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建项目" }));
    await screen.findByText(/保存项目失败/);
    const id = useProjectsStore.getState().projects.find(p => p.name === "重试项目")!.id;
    expect(projectsPrepareWorkspace).toHaveBeenCalledExactlyOnceWith(id);
    expect(dialog).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "重试保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建项目" })).toBeNull());
    expect(useProjectsStore.getState().projects.filter(p => p.name === "重试项目")).toMatchObject([{ id, cwd: `/workspace/Projects/${id}` }]);
    expect(vi.mocked(projectsPrepareWorkspace).mock.calls).toEqual([[id], [id]]);
  });

  it("新项目独立分配工作目录，只有明确选择文件夹才使用该位置", async () => {
    render(<ProjectsPanel cwd="/current-task-folder" />);
    requestProjectCreation();
    let dialog = within(screen.getByRole("dialog", { name: "新建项目" }));
    expect(dialog.getByText("留空时自动创建项目目录")).toBeVisible();
    expect(dialog.queryByText("/current-task-folder")).toBeNull();
    fireEvent.change(dialog.getByPlaceholderText("请输入项目名称"), { target: { value: "自动目录项目" } });
    fireEvent.click(dialog.getByRole("button", { name: "创建项目" }));
    const title = await screen.findByRole("heading", { name: "自动目录项目" });
    const created = useProjectsStore.getState().projects.find(p => p.name === "自动目录项目")!;
    expect(created.cwd).toBe(`/workspace/Projects/${created.id}`);
    expect(projectsPrepareWorkspace).toHaveBeenCalledExactlyOnceWith(created.id);
    fireEvent.click(within(title.closest("header")!).getByRole("button", { name: "返回项目列表" }));
    await waitFor(() => expect(screen.getByText("从侧边栏打开或新建项目。")).toHaveFocus());

    requestProjectCreation();
    dialog = within(screen.getByRole("dialog", { name: "新建项目" }));
    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce("/initial-project");
    fireEvent.click(dialog.getByRole("button", { name: "选择本机文件夹" }));
    expect(await dialog.findByText("initial-project", { exact: true })).toBeVisible();
    expect(dialog.queryByText("/initial-project")).toBeNull();
    const changeDirectory = dialog.getByRole("button", { name: "更换本机文件夹" });
    expect(changeDirectory).toHaveFocus();
    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce(null);
    fireEvent.click(changeDirectory);
    await waitFor(() => expect(changeDirectory).toBeEnabled());
    expect(dialog.getByText("initial-project")).toHaveAttribute("title", "/initial-project");
    fireEvent.click(dialog.getByRole("button", { name: "清除选择" }));
    const pickDirectory = dialog.getByRole("button", { name: "选择本机文件夹" });
    expect(pickDirectory).toHaveFocus();
    expect(dialog.getByText("留空时自动创建项目目录")).toBeVisible();
    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce(null);
    fireEvent.click(pickDirectory);
    await waitFor(() => expect(pickDirectory).toBeEnabled());
    expect(pickDirectory).toHaveFocus();
    expect(filesystemPickDirectory).toHaveBeenLastCalledWith("/current-task-folder");
    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce("/first-project");
    fireEvent.click(pickDirectory);
    await dialog.findByText("first-project", { exact: true });
    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce("/chosen-project");
    fireEvent.click(dialog.getByRole("button", { name: "更换本机文件夹" }));
    await dialog.findByText("chosen-project", { exact: true });
    expect(dialog.queryByText("first-project")).toBeNull();
    fireEvent.change(dialog.getByPlaceholderText("请输入项目名称"), { target: { value: "现有目录项目" } });
    fireEvent.click(dialog.getByRole("button", { name: "创建项目" }));
    await screen.findByRole("heading", { name: "现有目录项目" });
    expect(useProjectsStore.getState().projects[0].cwd).toBe("/chosen-project");
    expect(projectsPrepareWorkspace).toHaveBeenCalledTimes(1);
  });

  it("新建项目与内层资源拾取器按层级圈定焦点并逐层 Escape 恢复", async () => {
    render(<><button type="button" onClick={() => useProjectsStore.getState().setPanelRequest({ kind: "create" })}>新建项目</button><ProjectsPanel /></>);
    const create = screen.getByRole("button", { name: "新建项目" });
    create.focus();
    fireEvent.click(create);

    const projectDialog = screen.getByRole("dialog", { name: "新建项目" });
    expect(within(projectDialog).getByPlaceholderText("请输入项目名称")).toHaveFocus();
    const addConnector = within(projectDialog).getByRole("button", { name: "添加连接器" });
    addConnector.focus();
    fireEvent.click(addConnector);

    const pickerDialog = screen.getByRole("dialog", { name: "添加连接器" });
    expect(within(pickerDialog).getByRole("button", { name: "关闭" })).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "添加连接器" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeInTheDocument();
    await waitFor(() => expect(addConnector).toHaveFocus());

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "新建项目" })).toBeNull();
    await waitFor(() => expect(create).toHaveFocus());
  });

  it("仅填写名称即可创建项目，项目没有本机说明或固定模型", async () => {
    render(
      <ProjectsPanel
        models={[
          { id: "model-a", label: "模型 A" },
          { id: "model-b", label: "模型 B" },
        ]}
        defaultModelId="model-a"
      />,
    );
    requestProjectCreation();
    const dialog = screen.getByRole("dialog", { name: "新建项目" });
    expect(within(dialog).queryByRole("textbox", { name: /项目说明/ })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("combobox")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "创建项目" })).toBeDisabled();
    fireEvent.change(within(dialog).getByPlaceholderText("请输入项目名称"), {
      target: { value: "产品迭代" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建项目" }));

    await waitFor(() => expect(useProjectsStore.getState().projects[0]).toMatchObject({
      name: "产品迭代",
      defaultModelId: undefined,
      description: undefined,
    }));
  });
});
