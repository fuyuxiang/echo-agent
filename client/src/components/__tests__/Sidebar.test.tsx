import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Sidebar } from "../Sidebar";
import { useWorkBackup } from "@/lib/work-backup";
import { useSessionsStore } from "@/stores/sessions-store";
import { useProjectsStore } from "@/stores/projects-store";
import { resetOrgSessionMirror, useOrgSessionStore } from "@/stores/org-session-store";
import { SidebarLayoutContext, useAppSidebarLayout } from "@/lib/sidebar-layout";
import { PageChromeProvider, PageToolbar } from "../PageToolbar";
import { loadSidebarMenuLayout, SIDEBAR_MENU_STORAGE_KEY } from "@/lib/sidebar-menu";
import type { SessionStatus } from "@/lib/types";
import { agentDeleteSession, agentSetSessionPinned, automationsSnapshot, notificationList } from "@/lib/agent-client";
import { persistSessionStatus } from "@/lib/session-status-persistence";
import type { TeamProject } from "@/lib/team-project-client";

const sharedCatalogReview = vi.hoisted(() => ({
  projects: [] as TeamProject[], account: "test-account", enabled: false,
  boundary: 0, deletedIds: new Set<string>(), error: "", loading: false,
  reload: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/project-sharing", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/project-sharing")>(),
  useSharedProjectCatalog: () => sharedCatalogReview,
}));

vi.mock("@/lib/session-status-persistence", () => ({ persistSessionStatus: vi.fn(), discardSessionStatus: vi.fn() }));

vi.mock("@/lib/agent-client", () => ({
  agentRenameSession: vi.fn().mockResolvedValue(undefined),
  agentDeleteSession: vi.fn().mockResolvedValue(undefined),
  agentSetSessionPinned: vi.fn((_id: string, pinned: boolean) => Promise.resolve(pinned)),
  agentSetSessionArchived: vi.fn((_id: string, archived: boolean) => Promise.resolve(archived)),
  automationsSnapshot: vi.fn().mockResolvedValue({ automations: [], records: [] }),
  notificationList: vi.fn().mockResolvedValue([]),
  projectsLoad: vi.fn().mockResolvedValue([]),
  projectsSave: vi.fn().mockResolvedValue(undefined),
}));

const base = {
  onNewSession: vi.fn(),
  onSelect: vi.fn(),
  onNavigate: vi.fn(),
  onOpenSettings: vi.fn(),
  onToggleCollapse: vi.fn(),
  onOpenSearch: vi.fn(),
  onPlaceholder: vi.fn(),
  activeNav: "新建任务",
};

/** Compact markers the sidebar shows for the states that wait on the user. */
const WAITING_MARKERS: Partial<Record<SessionStatus, string>> = {
  awaiting_permission: "待审批",
  awaiting_answer: "待回答",
  awaiting_approval: "待批准",
};

function WindowShell({ page, onNewTask = () => {} }: { page: string; onNewTask?: () => void }) {
  const layout = useAppSidebarLayout();
  return <SidebarLayoutContext.Provider value={layout.context}>
    <div ref={layout.bodyRef} className={`app__body${layout.collapsed ? " app__body--collapsed" : ""}`}>
      <Sidebar {...base} onToggleCollapse={undefined} onNewSession={onNewTask} />
      <main>
        <PageChromeProvider sidebarCollapsed={layout.collapsed} onToggleSidebar={layout.context.toggleSidebar} onNewTask={onNewTask}>
          <PageToolbar key={page}>{page}</PageToolbar>
        </PageChromeProvider>
        <button onClick={layout.context.toggleSidebar}>外部切换侧栏</button>
      </main>
    </div>
  </SidebarLayoutContext.Provider>;
}

describe("Sidebar", () => {
  afterEach(() => vi.useRealTimers());

  beforeEach(() => {
    useWorkBackup.setState({ request: null });
    sharedCatalogReview.projects = [];
    sharedCatalogReview.enabled = false;
    sharedCatalogReview.error = "";
    sharedCatalogReview.loading = false;
    sharedCatalogReview.reload.mockClear();
    localStorage.removeItem(SIDEBAR_MENU_STORAGE_KEY);
    resetOrgSessionMirror();
    useSessionsStore.setState({ deletedSessionIds: [], deletingSessionIds: new Set(), sideChats: {},
      independent: [],
      workspaces: [],
      tasksOpen: true,
      projectsOpen: true,
      homeCwd: "/home",
      currentSessionId: null,
      loading: false,
      error: null,
      query: "",
      filterStatus: null,
      filterDate: null,
      pendingSessionPatches: {},
      drafts: {},
    });
    useProjectsStore.setState({
      projects: [],
      activeProjectId: null,
      persisting: false,
      persistError: null,
    });
  });

  it("空任务区显示引导，有任务后恢复列表标题", () => {
    render(<Sidebar {...base} />);
    expect(screen.getByText("暂无任务")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "新建任务" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "任务列表" })).not.toBeInTheDocument();
    act(() => useSessionsStore.getState().setIndependent([{ sessionId: "first-task", title: "第一件任务", cwd: "/home" }]));
    expect(screen.queryByText("暂无任务")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "任务列表" })).toHaveTextContent(/^任务 \(1\)$/);
    expect(screen.getByText("第一件任务")).toBeInTheDocument();
  });

  it("打开已缺失的任务文件夹时只提示目录可能已被重命名或删除", async () => {
    const cwd = "/Users/review/Documents/EchoAgent/Tasks/82d0b7e8-a58c-4ec7-aa4a-ffe8f29d5b86";
    vi.stubGlobal("__TAURI_INTERNALS__", {
      invoke: async (command: string, args: { path?: string }) => {
        if (command === "open_path" && args.path === cwd) throw `路径不存在：${cwd}`;
      },
    });
    const onToast = vi.fn();
    useSessionsStore.getState().setIndependent([{ sessionId: "old-task", title: "旧任务", cwd }]);
    try {
      render(<Sidebar {...base} onToast={onToast} />);
      fireEvent.click(screen.getByRole("button", { name: "旧任务的会话操作" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "打开工作文件夹" }));
      await waitFor(() => expect(onToast).toHaveBeenCalledExactlyOnceWith("该对话的工作目录可能已被重命名或删除"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  function enterBatchFromTask(title: string) {
    fireEvent.click(screen.getByRole("button", { name: `${title}的会话操作` }));
    fireEvent.click(within(screen.getByRole("menu", { name: `${title} 会话操作` }))
      .getByRole("menuitem", { name: "批量操作" }));
    return within(screen.getByRole("group", { name: "批量任务操作" }));
  }

  it("项目、讨论和项目内任务右键分别预选对应备份范围", () => {
    useProjectsStore.setState({ projects: [{
      id: "p", name: "官网改版", createdAt: "2026-09-05T00:00:00Z",
      connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [],
      conversations: [{ sessionId: "one", title: "首页文案", createdAt: "2026-09-05T00:00:00Z" }],
    }] });
    render(<Sidebar {...base} onProjectAction={vi.fn()} />);
    fireEvent.contextMenu(screen.getByText("官网改版"));
    fireEvent.click(screen.getByRole("menuitem", { name: "备份项目…" }));
    expect(useWorkBackup.getState().request).toEqual({ mode: "export", projectId: "p" });
    useWorkBackup.setState({ request: null });
    fireEvent.contextMenu(screen.getByText("官网改版"));
    fireEvent.click(screen.getByRole("menuitem", { name: "备份本机讨论…" }));
    expect(useWorkBackup.getState().request).toEqual({ mode: "export", discussionId: "p" });
    useWorkBackup.setState({ request: null });
    fireEvent.contextMenu(screen.getByText("首页文案"));
    fireEvent.click(screen.getByRole("menuitem", { name: "备份此对话…" }));
    expect(useWorkBackup.getState().request).toEqual({ mode: "export", sessionIds: ["one"] });
  });

  it("批量备份预选已勾选的任务，跳过未选任务", () => {
    useSessionsStore.getState().setIndependent(["一", "二", "三"].map(n => ({
      sessionId: n, title: "任务" + n, cwd: "/tmp",
    })));
    render(<Sidebar {...base} />);
    const bar = enterBatchFromTask("任务一");
    fireEvent.click(screen.getByRole("checkbox", { name: "选择任务 任务三" }));
    fireEvent.click(bar.getByRole("button", { name: "备份" }));
    expect(useWorkBackup.getState().request).toEqual({ mode: "export", sessionIds: ["一", "三"] });
  });

  it("从任务菜单进入多选，当前任务已选中，全选覆盖当前筛选中可操作的任务", async () => {
    const now = new Date().toISOString();
    const onSelect = vi.fn();
    useSessionsStore.getState().setIndependent([
      { sessionId: "first", title: "本周已完成", cwd: "/home", status: "completed", updatedAt: now },
      { sessionId: "second", title: "本周待整理", cwd: "/home", updatedAt: now },
      { sessionId: "running", title: "正在运行", cwd: "/home", status: "working", updatedAt: now },
      { sessionId: "asking", title: "等待用户回复", cwd: "/home", status: "awaiting_answer", updatedAt: now },
      { sessionId: "old", title: "更早的任务", cwd: "/home", updatedAt: "2024-01-01T00:00:00.000Z" },
      { sessionId: "archived", title: "已归档的任务", cwd: "/home", status: "completed", updatedAt: now, archived: true },
    ]);
    useSessionsStore.getState().setFilterDate("last7days");
    render(<Sidebar {...base} onSelect={onSelect} />);

    const heading = screen.getByRole("button", { name: "任务列表" });
    expect(heading).toHaveTextContent(/^任务 \(4\/5\)$/);
    expect(heading).toHaveAccessibleDescription("已加载 5 项任务，匹配 4 项");
    expect(screen.queryByRole("button", { name: "批量管理" })).not.toBeInTheDocument();
    const bar = enterBatchFromTask("本周已完成");
    expect(screen.getByText("任务 (4/5)", { exact: true })).toBeVisible();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    const first = screen.getByRole("checkbox", { name: "选择任务 本周已完成" });
    const second = screen.getByRole("checkbox", { name: "选择任务 本周待整理" });
    const running = screen.getByRole("checkbox", { name: "选择任务 正在运行" });
    const asking = screen.getByRole("checkbox", { name: "选择任务 等待用户回复" });
    expect(first).toBeChecked();
    expect(second).not.toBeChecked();
    expect(running).toBeDisabled();
    expect(asking).toBeDisabled();
    expect(screen.queryByText("更早的任务")).not.toBeInTheDocument();
    expect(bar.getByRole("status")).toHaveTextContent("已选 1 项");
    expect(bar.getByRole("checkbox", { name: "全选可管理项" })).toBePartiallyChecked();

    fireEvent.click(bar.getByRole("checkbox", { name: "全选可管理项" }));
    expect(first).toBeChecked();
    expect(second).toBeChecked();
    expect(running).not.toBeChecked();
    expect(asking).not.toBeChecked();
    expect(bar.getByRole("status")).toHaveTextContent("已选 2 项");
    fireEvent.click(bar.getByRole("checkbox", { name: "取消全选" }));
    expect(bar.getByRole("status")).toHaveTextContent("已选 0 项");
    expect(bar.getByRole("button", { name: "归档" })).toBeDisabled();
    expect(bar.getByRole("button", { name: "永久删除" })).toBeDisabled();
    expect(bar.getByRole("button", { name: "移入项目" })).toBeDisabled();

    await userEvent.click(second.closest("label")!.querySelector(".sidebar__conv-title")!);
    expect(second).toBeChecked();
    await userEvent.click(screen.getByText("待回答", { exact: true }));
    expect(asking).not.toBeChecked();
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(bar.getByRole("button", { name: "退出批量操作" }));
    expect(screen.queryByRole("group", { name: "批量任务操作" })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "本周已完成的会话操作" })).toHaveFocus());

    const reopenedBar = enterBatchFromTask("本周已完成");
    expect(screen.getByRole("checkbox", { name: "选择任务 本周已完成" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "选择任务 本周待整理" })).not.toBeChecked();
    fireEvent.keyDown(reopenedBar.getByRole("button", { name: "退出批量操作" }), { key: "Escape" });
    expect(screen.queryByRole("group", { name: "批量任务操作" })).not.toBeInTheDocument();
  });

  it("有旧的目录分组偏好时仍平铺任务，批量归档只处理选中的闲置任务", async () => {
    useSessionsStore.getState().setIndependent([
      { sessionId: "done", title: "已结束的任务", cwd: "/projects/design", status: "completed" },
      { sessionId: "working", title: "运行中的任务", cwd: "/projects/design", status: "working" },
      { sessionId: "chat", title: "独立任务", cwd: "/home/Tasks/isolated" },
    ]);
    const onArchiveSession = vi.fn().mockResolvedValue(undefined);
    localStorage.setItem("echoAgent.groupTasksByWorkspace", "1");
    try {
      render(<Sidebar {...base} onArchiveSession={onArchiveSession} />);
      const tasks = within(screen.getByRole("region", { name: "任务列表" }));
      expect(tasks.queryByRole("group")).not.toBeInTheDocument();
      expect(tasks.getByText("已结束的任务")).toBeVisible();
      expect(tasks.getByText("独立任务")).toBeVisible();
    } finally {
      localStorage.removeItem("echoAgent.groupTasksByWorkspace");
    }
    const bar = enterBatchFromTask("已结束的任务");
    expect(screen.getByRole("checkbox", { name: "选择任务 运行中的任务" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "选择任务 已结束的任务" })).toBeChecked();
    fireEvent.click(bar.getByRole("button", { name: "归档" }));
    expect(onArchiveSession).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog", { name: "归档 1 项任务？" })).getByRole("button", { name: "归档" }));
    await waitFor(() => expect(onArchiveSession).toHaveBeenCalledExactlyOnceWith("done", true, "/projects/design", true));
  });

  it("定时任务导航提示未读结果，已读后清除并提示后续结果", async () => {
    const records: Awaited<ReturnType<typeof automationsSnapshot>>["records"] = [
      { id: "later", automationId: "a", automationName: "计划", status: "running", startedAt: "2026-11-02T00:00:00Z", archived: false },
      { id: "failed", automationId: "a", automationName: "计划", status: "failed", startedAt: "2026-11-01T00:00:00Z", archived: false },
    ];
    const failed = { id: 1, kind: "error", at: "2026-11-01T00:00:00Z", title: "失败", severity: "error",
      automationId: "a", dedupeKey: "automation-terminal:failed", read: false };
    vi.mocked(automationsSnapshot).mockResolvedValueOnce({ automations: [], records });
    vi.mocked(notificationList).mockResolvedValueOnce([failed]);
    const view = render(<Sidebar {...base} automationRefreshSignal={1} />);
    await userEvent.hover(screen.getByRole("button", { name: /更多/ }));
    const schedule = await screen.findByRole("menuitem", { name: "定时任务" });
    await waitFor(() => expect(schedule).toHaveAttribute("aria-description", "有未读的定时任务失败结果"));
    vi.mocked(automationsSnapshot).mockResolvedValueOnce({ automations: [], records });
    vi.mocked(notificationList).mockResolvedValueOnce([{ ...failed, read: true }]);
    window.dispatchEvent(new Event("echo:notification-read-state-changed"));
    await waitFor(() => expect(schedule).not.toHaveAttribute("aria-description"));
    vi.mocked(automationsSnapshot).mockResolvedValueOnce({ automations: [], records: [{ ...records[0], status: "success" }, records[1]] });
    vi.mocked(notificationList).mockResolvedValueOnce([{ ...failed, id: 2, dedupeKey: "automation-terminal:later" }]);
    view.rerender(<Sidebar {...base} automationRefreshSignal={2} />);
    await waitFor(() => expect(schedule).toHaveAttribute("aria-description", "有未读的定时任务完成结果"));
  });

  it("重试部分失败的批量删除时跳过已经完成的任务", async () => {
    useSessionsStore.getState().setIndependent([
      { sessionId: "first", title: "第一项", cwd: "/home" },
      { sessionId: "second", title: "第二项", cwd: "/home" },
    ]);
    render(<Sidebar {...base} />);
    const bar = enterBatchFromTask("第一项");
    fireEvent.click(bar.getByRole("checkbox", { name: "全选可管理项" }));
    fireEvent.click(bar.getByRole("button", { name: "永久删除" }));
    const confirmation = screen.getByRole("alertdialog", { name: "永久删除 2 项任务？" });
    expect(confirmation).toHaveAccessibleDescription("删除后，对话、摘要、侧边聊天和草稿均无法恢复。项目资料和原文件保留。");
    const modal = within(confirmation);
    vi.mocked(agentDeleteSession).mockClear()
      .mockResolvedValueOnce({ memorySummariesDeleted: 0 }).mockRejectedValueOnce(new Error("暂时不可写"));
    fireEvent.click(modal.getByRole("button", { name: "删除" }));
    expect(await modal.findByRole("alert")).toHaveTextContent("已永久删除 1 项，1 项未完成");
    fireEvent.click(modal.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(vi.mocked(agentDeleteSession).mock.calls.map(([id]) => id)).toEqual(["first", "second", "second"]);
  });

  it("批量移入项目只关联所选任务并保留各自工作目录", async () => {
    useSessionsStore.getState().setIndependent([
      { sessionId: "first", title: "设计任务", cwd: "/design" },
      { sessionId: "second", title: "测试任务", cwd: "/testing" },
      { sessionId: "remaining", title: "暂不移入的任务", cwd: "/home" },
    ]);
    useProjectsStore.setState({
      projects: [{
        id: "project-1", name: "客户项目", cwd: "/project", createdAt: "2026-09-05T00:00:00.000Z",
        connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [], conversations: [],
      }],
    });
    render(<Sidebar {...base} />);
    const bar = enterBatchFromTask("设计任务");
    fireEvent.click(screen.getByRole("checkbox", { name: "选择任务 测试任务" }));
    fireEvent.click(bar.getByRole("button", { name: "移入项目" }));
    const dialog = within(screen.getByRole("dialog", { name: "移入项目" }));
    expect(dialog.getByText(/选择这 2 项任务/)).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("radio", { name: "客户项目" }));
    fireEvent.click(dialog.getByRole("button", { name: "移入项目" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "移入项目" })).not.toBeInTheDocument());
    expect(screen.queryByRole("group", { name: "批量任务操作" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "任务列表" })).getByText("暂不移入的任务")).toBeVisible();
    expect(useProjectsStore.getState().projects[0].conversations.map(item => item.sessionId).sort()).toEqual(["first", "second"]);
    expect(useSessionsStore.getState().independent).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: "first", cwd: "/design" }),
      expect.objectContaining({ sessionId: "second", cwd: "/testing" }),
    ]));
  });

  it("按工作流顺序渲染导航项", () => {
    const onOpenAssistant = vi.fn();
    const { container } = render(<Sidebar {...base} activeNav="我的助理" onOpenAssistant={onOpenAssistant} />);
    const nav = container.querySelector(".sidebar__nav");
    expect(nav).not.toBeNull();
    expect(within(nav as HTMLElement).getAllByRole("button").map((button) => button.textContent?.trim())).toEqual([
      "新建任务", "Echo", "专家·技能·连接器", "会议纪要", "更多",
    ]);
    const assistant = screen.getByRole("button", { name: "Echo" });
    expect(assistant).toHaveAttribute("aria-current", "page");
    fireEvent.click(assistant);
    expect(onOpenAssistant).toHaveBeenCalledOnce();
  });

  it("任务列表隐藏 Echo 会话，保留同名任务和历史会话", () => {
    useSessionsStore.setState({
      currentSessionId: "echo",
      independent: [
        { sessionId: "echo", title: "我的助理", cwd: "/workspace/Assistant/current", assistantConversation: true },
        { sessionId: "normal", title: "我的助理", cwd: "/workspace/project" },
        { sessionId: "history", title: "历史助理", cwd: "/workspace/Assistant/previous" },
      ],
    });
    render(<Sidebar {...base} activeNav="我的助理" onOpenAssistant={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Echo" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "任务列表" })).toHaveTextContent(/^任务 \(2\)$/);
    const tasks = within(screen.getByRole("region", { name: "任务列表" }));
    expect(tasks.getAllByRole("button", { name: "我的助理" })).toHaveLength(1);
    expect(tasks.getByRole("button", { name: "历史助理" })).toBeVisible();
    fireEvent.click(tasks.getByRole("button", { name: "我的助理" }));
    expect(base.onSelect).toHaveBeenLastCalledWith("normal", "/workspace/project");
  });

  it.each(["collapsed", "resizing"] as const)("侧栏 %s 时关闭更多浮层并阻止重新展开", async (state) => {
    const layout = { collapsed: false, resizing: false, panelMaxWidth: 600, registerPanel: vi.fn(), expandSidebar: vi.fn(), toggleSidebar: vi.fn() };
    const { rerender } = render(<SidebarLayoutContext.Provider value={layout}><Sidebar {...base} /></SidebarLayoutContext.Provider>);
    const more = screen.getByRole("button", { name: /更多/ });
    await userEvent.hover(more);
    expect(screen.getByRole("menu", { name: "更多功能" })).toBeInTheDocument();
    rerender(<SidebarLayoutContext.Provider value={{ ...layout, [state]: true }}><Sidebar {...base} /></SidebarLayoutContext.Provider>);
    expect(screen.queryByRole("menu", { name: "更多功能" })).not.toBeInTheDocument();
    // Ignore late events from the old trigger after it leaves the accessibility tree.
    fireEvent.mouseEnter(more);
    fireEvent.keyDown(more, { key: "ArrowDown" });
    expect(screen.queryByRole("menu", { name: "更多功能" })).not.toBeInTheDocument();
  });

  it("项目分组的新建按钮直接请求创建，主导航不再列出项目", () => {
    const onProjectAction = vi.fn();
    render(<Sidebar {...base} onProjectAction={onProjectAction} />);
    expect(within(screen.getByRole("navigation", { name: "主导航" })).queryByRole("button", { name: "项目" })).toBeNull();
    expect(screen.getByRole("button", { name: "项目列表" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    expect(onProjectAction).toHaveBeenCalledExactlyOnceWith({ kind: "create" });
  });

  it("组织可从更多进入并显示选中状态", () => {
    const onNavigate = vi.fn();
    const { rerender } = render(<Sidebar {...base} onNavigate={onNavigate} />);
    expect(screen.queryByRole("button", { name: "组织" })).toBeNull();
    const more = screen.getByRole("button", { name: "更多" });
    expect(more).not.toHaveClass("sidebar__nav-item--active");
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "组织" }));
    expect(onNavigate).toHaveBeenCalledWith("组织");
    rerender(<Sidebar {...base} activeNav="组织" onNavigate={onNavigate} />);
    expect(more).toHaveClass("sidebar__nav-item--active");
    fireEvent.click(more);
    expect(screen.getByRole("menuitem", { name: "组织" })).toHaveAttribute("aria-current", "page");
  });

  it("会议纪要沿用录音转写入口并显示实际页面选中状态", () => {
    const onNavigate = vi.fn();
    render(<Sidebar {...base} activeNav="录音转写" onNavigate={onNavigate} />);
    const entry = screen.getByRole("button", { name: "会议纪要" });
    expect(entry).toHaveClass("sidebar__nav-item--active");
    expect(entry).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: /更多/ })).not.toHaveClass("sidebar__nav-item--active");
    fireEvent.click(entry);
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("录音转写");
  });

  it.each(["新建任务", "专家·技能·连接器", "项目", "自动化"])("新建任务在 %s 保持操作语义并可正常触发", activeNav => {
    const onNewSession = vi.fn();
    render(<Sidebar {...base} activeNav={activeNav} onNewSession={onNewSession} />);
    const create = screen.getByRole("button", { name: "新建任务" });
    expect(create).not.toHaveAttribute("aria-current");
    expect(create).not.toHaveClass("sidebar__nav-item--active");
    fireEvent.click(create);
    expect(onNewSession).toHaveBeenCalledOnce();
  });

  it("展开更多不会改变当前位置，进入更多中的模块后才转移选中态", () => {
    const onNavigate = vi.fn();
    const { container, rerender } = render(<Sidebar {...base} activeNav="专家·技能·连接器" onNavigate={onNavigate} />);
    const more = screen.getByRole("button", { name: /更多/ });
    fireEvent.keyDown(more, { key: "ArrowDown" });
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(more).not.toHaveClass("sidebar__nav-item--active");
    expect(container.querySelectorAll(".sidebar__nav-item--active")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "专家·技能·连接器" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("menuitem", { name: "知识库" }));
    expect(onNavigate).toHaveBeenCalledWith("知识库");
    rerender(<Sidebar {...base} activeNav="知识库" onNavigate={onNavigate} />);
    expect(more).toHaveClass("sidebar__nav-item--active");
    expect(container.querySelectorAll(".sidebar__nav-item--active")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "专家·技能·连接器" })).not.toHaveAttribute("aria-current");
  });

  const openMenuCustomizer = () => {
    fireEvent.click(screen.getByRole("button", { name: /更多/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "自定义菜单栏" }));
    return screen.getByRole("dialog", { name: "自定义菜单栏" });
  };

  const moveMenuEntry = (dialog: HTMLElement, label: string, key: string) => {
    fireEvent.keyDown(within(dialog).getByRole("button", { name: `拖动${label}` }), { key });
  };

  const measureMenu = (dialog: HTMLElement) => {
    const rect = (top: number, height: number) => ({ left: 0, right: 500, top, bottom: top + height, width: 500, height, x: 0, y: top, toJSON: () => ({}) });
    vi.spyOn(dialog.querySelector(".sidebar-menu-customizer__body")!, "getBoundingClientRect").mockImplementation(() => rect(0, 800));
    for (const section of dialog.querySelectorAll<HTMLElement>("[data-menu-group]")) {
      const top = section.dataset.menuGroup === "primary" ? 0 : 440;
      vi.spyOn(section, "getBoundingClientRect").mockImplementation(() => rect(top, 360));
      for (const row of section.querySelectorAll<HTMLElement>("[data-menu-id]")) {
        vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => rect(top + 80 + [...section.querySelectorAll("[data-menu-id]")].indexOf(row) * 60, 50));
      }
    }
  };
  const menuPointer = (target: Element | Window, type: string, y: number, x = 460, id = 1, buttons = type === "pointerup" ? 0 : 1) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons });
    Object.defineProperties(event, { pointerId: { value: id }, pointerType: { value: "mouse" } });
    fireEvent(target, event);
  };
  const dragMenuEntry = async (dialog: HTMLElement, label: string, y: number) => {
    measureMenu(dialog);
    const handle = within(dialog).getByRole("button", { name: `拖动${label}` });
    const source = handle.closest("[data-menu-id]")!.getBoundingClientRect();
    menuPointer(handle, "pointerdown", source.top + 25);
    menuPointer(window, "pointermove", y);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
    menuPointer(window, "pointerup", y);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  };

  it("自定义菜单支持跨组移动、排序、保存和重新挂载后恢复", () => {
    const onNavigate = vi.fn();
    const { container, unmount } = render(<Sidebar {...base} onNavigate={onNavigate} />);
    const dialog = openMenuCustomizer();
    expect(screen.queryByRole("menu", { name: "更多功能" })).not.toBeInTheDocument();
    expect(within(dialog).getByText("新建任务").closest("div")).not.toHaveAttribute("draggable");
    expect(within(dialog).queryByRole("button", { name: /^(上移|下移|将)/ })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "拖动组织" })).toHaveAttribute("draggable", "false");
    moveMenuEntry(dialog, "知识库", "ArrowLeft");
    moveMenuEntry(dialog, "知识库", "ArrowUp");
    moveMenuEntry(dialog, "会议纪要", "ArrowRight");
    expect(within(dialog).getByRole("button", { name: "拖动会议纪要" })).toHaveFocus();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(container.querySelector(".sidebar__nav") as HTMLElement).getAllByRole("button").map(el => el.textContent)).toEqual([
      "新建任务", "专家·技能·连接器", "知识库", "更多",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "知识库" }));
    expect(onNavigate).toHaveBeenCalledWith("知识库");
    unmount();
    render(<Sidebar {...base} activeNav="组织" onNavigate={onNavigate} />);
    expect(screen.getByRole("button", { name: "知识库" })).toBeInTheDocument();
    const more = screen.getByRole("button", { name: "更多" });
    expect(more).toHaveClass("sidebar__nav-item--active");
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "组织" }));
    expect(onNavigate).toHaveBeenCalledWith("组织");
  });

  it("不依赖 HTML5 拖放事件，指针拖动支持跨组移动并调整同组顺序", async () => {
    render(<Sidebar {...base} />);
    const dialog = openMenuCustomizer();
    const primary = within(dialog).getByRole("list", { name: "一级菜单入口" });
    await dragMenuEntry(dialog, "知识库", 82);
    expect(Array.from(primary.querySelectorAll("[data-menu-id]")).map(el => el.getAttribute("data-menu-id"))).toEqual([
      "knowledge", "capabilities", "meetings",
    ]);
    await dragMenuEntry(dialog, "知识库", 187);
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(JSON.parse(localStorage.getItem(SIDEBAR_MENU_STORAGE_KEY)!).primary).toEqual([
      "capabilities", "knowledge", "meetings",
    ]);
  });

  it.each(["pointercancel", "blur", "Escape", "lostpointercapture", "outside"])("指针拖动在 %s 时取消且不误关弹窗", async reason => {
    render(<Sidebar {...base} />);
    const dialog = openMenuCustomizer();
    measureMenu(dialog);
    const handle = within(dialog).getByRole("button", { name: "拖动专家·技能·连接器" });
    menuPointer(handle, "pointerdown", 105);
    menuPointer(window, "pointermove", 300);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
    expect(document.querySelector(".sidebar-menu-customizer__preview")).toBeInTheDocument();
    if (reason === "Escape") fireEvent.keyDown(window, { key: "Escape" });
    else if (reason === "blur") fireEvent(window, new Event("blur"));
    else if (reason === "outside") menuPointer(window, "pointerup", 300, 900);
    else menuPointer(reason === "lostpointercapture" ? handle : window, reason, 300);
    expect(document.querySelector(".sidebar-menu-customizer__preview")).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "自定义菜单栏" })).toBeInTheDocument();
    expect(within(dialog).getByRole("list", { name: "一级菜单入口" }).querySelector("[data-menu-id]")).toHaveAttribute("data-menu-id", "capabilities");
    expect(localStorage.getItem(SIDEBAR_MENU_STORAGE_KEY)).toBeNull();
  });

  it("原生事件未提供全局 buttons 状态时仍按捕获的按下和松开完成拖动", async () => {
    render(<Sidebar {...base} />);
    const dialog = openMenuCustomizer();
    measureMenu(dialog);
    menuPointer(within(dialog).getByRole("button", { name: "拖动专家·技能·连接器" }), "pointerdown", 105, 460, 1, 0);
    menuPointer(window, "pointermove", 204, 460, 1, 0);
    menuPointer(window, "pointerup", 204, 460, 1, 0);
    expect([...within(dialog).getByRole("list", { name: "一级菜单入口" }).querySelectorAll<HTMLElement>("[data-menu-id]")].map(row => row.dataset.menuId)).toEqual([
      "meetings", "capabilities",
    ]);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  });

  it("取消或 Escape 放弃草稿并将焦点还给更多按钮", async () => {
    render(<Sidebar {...base} />);
    let dialog = openMenuCustomizer();
    moveMenuEntry(dialog, "会议纪要", "ArrowRight");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.getByRole("button", { name: "会议纪要" })).toBeInTheDocument();
    dialog = openMenuCustomizer();
    moveMenuEntry(dialog, "会议纪要", "ArrowRight");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /更多/ })).toHaveFocus();
    expect(localStorage.getItem(SIDEBAR_MENU_STORAGE_KEY)).toBeNull();
  });

  it("所有入口放进一级菜单后仍能自定义、正确导航并恢复默认", () => {
    const onNavigate = vi.fn();
    const { rerender } = render(<Sidebar {...base} onNavigate={onNavigate} />);
    let dialog = openMenuCustomizer();
    for (const label of ["组织", "知识库", "定时任务"]) moveMenuEntry(dialog, label, "ArrowLeft");
    expect(within(dialog).getByText("将入口拖到这里")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    fireEvent.click(screen.getByRole("button", { name: "定时任务" }));
    expect(onNavigate).toHaveBeenCalledWith("自动化");
    rerender(<Sidebar {...base} activeNav="自动化" onNavigate={onNavigate} />);
    expect(screen.getByRole("button", { name: "定时任务" })).toHaveClass("sidebar__nav-item--active");
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    expect(screen.getAllByRole("menuitem")).toHaveLength(1);
    fireEvent.click(screen.getByRole("menuitem", { name: "自定义菜单栏" }));
    dialog = screen.getByRole("dialog", { name: "自定义菜单栏" });
    fireEvent.click(within(dialog).getByRole("button", { name: "恢复默认" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(screen.queryByRole("button", { name: "定时任务" })).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(SIDEBAR_MENU_STORAGE_KEY)!).more).toEqual(["organization", "knowledge", "automation"]);
  });

  it("保存失败时保留草稿并提示重试，不应用未保存的菜单", () => {
    render(<Sidebar {...base} />);
    const dialog = openMenuCustomizer();
    moveMenuEntry(dialog, "会议纪要", "ArrowRight");
    const failSave = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
      expect(within(dialog).getByRole("alert")).toHaveTextContent("菜单设置保存失败");
      expect(screen.getByRole("button", { name: "会议纪要" })).toBeInTheDocument();
      expect(within(within(dialog).getByRole("list", { name: "更多入口" })).getByRole("button", { name: "拖动会议纪要" })).toBeInTheDocument();
    } finally { failSave.mockRestore(); }
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "会议纪要" })).not.toBeInTheDocument();
  });

  it("渲染会话列表并可选中", () => {
    const onSelect = vi.fn();
    // cwd-less session ⇒ 任务 group (independent). onSelect now also receives cwd.
    useSessionsStore.getState().setIndependent([{ sessionId: "s1", title: "测试会话", cwd: "" } as any]);
    render(<Sidebar {...base} onSelect={onSelect} />);
    fireEvent.click(screen.getByText("测试会话"));
    expect(onSelect).toHaveBeenCalledWith("s1", "");
  });

  it("会话选中状态跟随实际页面，普通与接续会话不占用图标位", () => {
    const onSelect = vi.fn();
    useSessionsStore.getState().setIndependent([
      { sessionId: "parent", title: "原任务", cwd: "/workspace" },
      { sessionId: "fork", title: "接续任务", cwd: "/workspace", sessionKind: "fork" },
    ]);
    useSessionsStore.getState().setCurrent("fork");
    const { rerender } = render(<Sidebar {...base} activeNav="" onSelect={onSelect} />);
    const parent = screen.getByRole("button", { name: "原任务" });
    const continuation = screen.getByRole("button", { name: "接续任务 · 接续对话" });
    expect(parent.querySelector("svg")).toBeNull();
    expect(continuation.querySelector("svg")).toBeNull();
    expect(continuation).toHaveAttribute("title", "接续任务 · 接续对话");
    expect(continuation).toHaveAttribute("aria-current", "page");
    expect(continuation.closest(".sidebar__conv")).toHaveClass("sidebar__conv--active");
    fireEvent.click(continuation);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("fork", "/workspace");
    rerender(<Sidebar {...base} activeNav="组织" onSelect={onSelect} />);
    expect(continuation).not.toHaveAttribute("aria-current");
    expect(continuation.closest(".sidebar__conv")).not.toHaveClass("sidebar__conv--active");
    expect(screen.getByRole("button", { name: "更多" })).toHaveClass("sidebar__nav-item--active");
  });

  it("不把隐藏子代理会话当作顶层任务", () => {
    useSessionsStore.getState().setIndependent([
      { sessionId: "parent", title: "主任务", cwd: "/workspace", hidden: false },
      { sessionId: "child", title: "子代理内部会话", cwd: "/workspace", hidden: true, sessionKind: "subagent" },
    ]);

    render(<Sidebar {...base} />);
    expect(screen.getByText("主任务")).toBeInTheDocument();
    expect(screen.queryByText("子代理内部会话")).toBeNull();
  });

  it("列表不常驻时间，右侧悬浮卡的相对时间按分钟刷新并在聚焦后追上实际时间", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-18T10:05:00Z"));
    useSessionsStore.getState().setIndependent([
      { sessionId: "recent", title: "数字会话标识", cwd: "", updatedAt: "2026-10-18T10:00:00Z" },
    ]);
    const { container } = render(<Sidebar {...base} />);
    const button = screen.getByRole("button", { name: "数字会话标识 · 5分钟前" });
    expect(container.querySelector("time")).toBeNull();
    expect(button).not.toHaveTextContent("5分钟前");
    expect(button).toHaveAttribute("data-tip", "数字会话标识");
    expect(button).toHaveAttribute("data-tip-meta", "5分钟前");
    expect(button).toHaveAttribute("data-tip-placement", "right");
    act(() => vi.advanceTimersByTime(60_000));
    expect(button).toHaveAttribute("data-tip-meta", "6分钟前");
    vi.setSystemTime(new Date("2026-10-18T11:05:00Z"));
    fireEvent.focus(window);
    expect(button).toHaveAttribute("data-tip-meta", "1小时前");
  });

  it("不为缺失或损坏的日期伪造时间，未来日期显示刚刚", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-18T10:05:00Z"));
    useSessionsStore.getState().setIndependent([
      { sessionId: "missing", title: "没有日期", cwd: "" },
      { sessionId: "invalid", title: "损坏日期", cwd: "", updatedAt: "invalid" },
      { sessionId: "future", title: "设备时钟偏差", cwd: "", updatedAt: "2026-10-18T10:06:00Z" },
    ]);
    const { container } = render(<Sidebar {...base} />);
    expect(container.querySelectorAll("[data-tip-meta]")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "设备时钟偏差 · 刚刚" })).toHaveAttribute("data-tip-meta", "刚刚");
    expect(screen.getByRole("button", { name: "损坏日期" })).toHaveAttribute("data-tip", "损坏日期");
  });

  it("等待用户的状态显示紧凑标记，其他活动状态保持简洁圆点", () => {
    const statuses: [SessionStatus, string][] = [
      ["working", "运行中"], ["planning", "规划中"], ["pending", "未开始"],
      ["awaiting_permission", "等待审批"], ["awaiting_answer", "等待回答"],
      ["awaiting_approval", "方案待批准"], ["pausing", "正在暂停"],
      ["paused", "已暂停"], ["stopping", "正在停止"], ["stopped", "已停止"], ["failed", "失败"],
    ];
    useSessionsStore.getState().setIndependent([
      ...statuses.map(([status]) => ({ sessionId: status, title: `会话 ${status}`, cwd: "", status })),
      { sessionId: "done", title: "普通历史", cwd: "", status: "completed" },
      { sessionId: "unknown", title: "状态未知", cwd: "" },
    ]);

    render(<Sidebar {...base} />);

    for (const [status, label] of statuses) {
      const button = screen.getByRole("button", { name: `会话 ${status} · ${label}` });
      const indicator = within(button).getByRole("img", { name: label });
      expect(indicator.textContent).toBe(WAITING_MARKERS[status] ?? "");
      expect(button).toHaveTextContent(`会话 ${status}`);
      expect(button).not.toHaveTextContent(label);
      expect(button).toHaveAttribute("title", `会话 ${status} · ${label}`);
      expect(button).toHaveAttribute("data-tip", `会话 ${status}\n${label}`);
    }
    for (const title of ["普通历史", "状态未知"]) {
      expect(within(screen.getByRole("button", { name: title })).queryByRole("img")).toBeNull();
    }
  });

  it("状态更新保留必要标记、悬浮时间、选中与点击行为，列表始终不显示时间", () => {
    const onSelect = vi.fn();
    const session = { sessionId: "live", title: "后台分析", cwd: "/workspace", updatedAt: "2026-10-18T10:00:00Z" };
    useSessionsStore.getState().setIndependent([{ ...session, status: "working" }]);
    useSessionsStore.getState().setCurrent("live");
    render(<Sidebar {...base} activeNav="" onSelect={onSelect} />);
    const button = screen.getByRole("button", { name: /后台分析 · 运行中/ });
    fireEvent.click(within(button).getByRole("img", { name: "运行中" }));
    expect(onSelect).toHaveBeenCalledWith("live", "/workspace");

    for (const [status, label] of [["awaiting_permission", "等待审批"], ["failed", "失败"], ["completed", ""]] as const) {
      act(() => useSessionsStore.getState().upsert({ ...session, status }));
      expect(button).toHaveAttribute("aria-current", "page");
      expect(button.querySelector("time")).toBeNull();
      expect(button).toHaveAttribute("data-tip-meta");
      if (status === "awaiting_permission") {
        onSelect.mockClear();
        fireEvent.click(within(button).getByRole("img", { name: "等待审批" }));
        expect(onSelect).toHaveBeenCalledExactlyOnceWith("live", "/workspace");
      }
      expect(button).toHaveAttribute("title", [session.title, label].filter(Boolean).join(" · "));
      if (label) expect(within(button).getByRole("img", { name: label })).toBeInTheDocument();
      else expect(within(button).queryByRole("img")).toBeNull();
      expect(button).not.toHaveTextContent("运行中");
    }
  });

  it("将收起、全局搜索和筛选集中在顶部，品牌行和任务标题保持简洁", () => {
    const { container } = render(<Sidebar {...base} />);
    const tools = screen.getByRole("group", { name: "侧边栏工具" });
    expect(within(tools).getAllByRole("button").map(button => button.getAttribute("aria-label")))
      .toEqual(["收起侧边栏", "搜索全部任务", "筛选任务"]);
    expect(container.querySelector(".sidebar__logo-row button")).toBeNull();
    expect(container.querySelector(".sidebar__section-head .task-filter-trigger")).toBeNull();
  });

  it("未传折叠回调时使用应用侧栏上下文", () => {
    const toggleSidebar = vi.fn();
    const layout = { collapsed: false, resizing: false, panelMaxWidth: 600, registerPanel: vi.fn(), expandSidebar: vi.fn(), toggleSidebar };
    render(<SidebarLayoutContext.Provider value={layout}><Sidebar {...base} onToggleCollapse={undefined} /></SidebarLayoutContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name: "收起侧边栏" }));
    expect(toggleSidebar).toHaveBeenCalledOnce();
  });

  it("窗口开关在收起、页面切换和连续键盘操作后保留同一按钮与焦点", async () => {
    const user = userEvent.setup();
    const { container, rerender } = render(<WindowShell page="项目" />);
    const toggle = screen.getByRole("button", { name: "收起侧边栏" });
    const search = screen.getByRole("button", { name: "搜索全部任务" });
    const filter = screen.getByRole("button", { name: "筛选任务" });
    const brand = container.querySelector(".window-sidebar-brand");
    expect(brand).toHaveTextContent("EchoPilot");
    expect(brand?.parentElement).toBe(toggle.parentElement);
    expect(search).toHaveClass("sidebar__task-search");
    expect(filter.closest(".sidebar__list-section--tasks .sidebar__section-head")).not.toBeNull();
    expect(container.querySelector(".sidebar__logo-row")).toBeNull();
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "展开侧边栏" })).toBe(toggle);
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const collapsedSearch = screen.getByRole("button", { name: "搜索全部任务" });
    expect(collapsedSearch).toBe(search);
    expect(search.closest("aside")).not.toHaveAttribute("aria-hidden");
    expect(container.querySelector(".sidebar__content")).toHaveAttribute("hidden");
    expect(screen.queryByRole("button", { name: "筛选任务" })).toBeNull();
    const more = screen.getByRole("button", { name: "更多" });
    more.focus();
    await user.keyboard("{ArrowDown}");
    expect(within(screen.getByRole("menu", { name: "更多功能" })).getByRole("menuitem", { name: "知识库" })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(more).toHaveFocus();
    toggle.focus();
    expect(brand).toHaveAttribute("hidden");
    expect(container.querySelector(".window-sidebar-brand")).toBe(brand);
    expect(container.querySelectorAll(".sidebar__logo")).toHaveLength(1);
    expect(container.querySelector(".page-toolbar__navigation")).toBeNull();
    rerender(<WindowShell page="知识库" />);
    expect(screen.getByRole("button", { name: "展开侧边栏" })).toBe(toggle);
    expect(toggle).toHaveFocus();
    await user.keyboard("{Enter}{Enter}{Enter}");
    expect(screen.getByRole("button", { name: "收起侧边栏" })).toBe(toggle);
    expect(toggle).toHaveFocus();
    expect(container.querySelectorAll(".window-sidebar-toggle")).toHaveLength(1);
    expect(container.querySelector(".window-sidebar-brand")).toBe(brand);
    expect(screen.getByRole("button", { name: "搜索全部任务" })).toBe(search);
    expect(screen.getByRole("button", { name: "筛选任务" })).toBe(filter);
  });

  it("从侧栏内部收起时将焦点交给窗口开关，并保留新建任务入口", () => {
    const onNewTask = vi.fn();
    render(<WindowShell page="项目" onNewTask={onNewTask} />);
    const newTask = screen.getByRole("button", { name: "新建任务" });
    newTask.focus();
    fireEvent.click(screen.getByRole("button", { name: "外部切换侧栏" }));
    expect(newTask).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "展开侧边栏" }));

    screen.getByRole("button", { name: "筛选任务" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "外部切换侧栏" }));
    expect(screen.getByRole("button", { name: "展开侧边栏" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "展开侧边栏" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "筛选任务" }), { key: "ArrowDown" });
    expect(screen.getByRole("menuitemradio", { name: "全部状态" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "外部切换侧栏" }));
    expect(screen.queryByRole("menu", { name: "任务筛选" })).toBeNull();
    expect(screen.getByRole("button", { name: "展开侧边栏" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "展开侧边栏" }));
    fireEvent.click(screen.getByRole("button", { name: "收起侧边栏" }));
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    expect(onNewTask).toHaveBeenCalledOnce();
  });

  it("搜索按钮触发 onOpenSearch,设置按钮触发 onOpenSettings", () => {
    const onOpenSearch = vi.fn();
    const onOpenSettings = vi.fn();
    render(
      <Sidebar {...base} onOpenSearch={onOpenSearch} onOpenSettings={onOpenSettings} />
    );
    fireEvent.click(screen.getByRole("button", { name: "搜索全部任务" }));
    expect(onOpenSearch).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    expect(onOpenSettings).toHaveBeenCalled();
  });

  it("通知与用户入口走各自的真实路由", () => {
    const onPlaceholder = vi.fn();
    const onNavigate = vi.fn();
    const onOpenSettings = vi.fn();
    render(<Sidebar {...base} onNavigate={onNavigate} onPlaceholder={onPlaceholder} onOpenSettings={onOpenSettings} />);
    fireEvent.click(screen.getByRole("button", { name: "通知" }));
    fireEvent.click(screen.getByRole("button", { name: "连接组织" }));
    expect(onPlaceholder).toHaveBeenCalledExactlyOnceWith("通知");
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("组织");
    expect(onOpenSettings).not.toHaveBeenCalled();
  });

  it("左下角组织入口与操作按钮保持同一行", () => {
    render(<Sidebar {...base} />);
    const user = screen.getByRole("button", { name: "连接组织" });
    const footer = user.closest(".sidebar__footer");

    expect(user.querySelector(".sidebar__user-label")).toHaveTextContent("连接组织");
    expect(footer?.querySelector(".sidebar__logo-spacer")).toBeNull();
    expect(footer?.children).toHaveLength(3);
  });

  it("登录组织后从左下角打开账户菜单并恢复键盘焦点", async () => {
    useOrgSessionStore.getState().setSession({
      loggedIn: true,
      organizationMemoryEnabled: true,
      serverUrl: "https://memory.example.com",
      user: {
        id: "u1",
        username: "alice",
        displayName: "Alice Zhang",
        role: "member",
        clearance: 1,
      },
    });

    render(<Sidebar {...base} />);

    const user = screen.getByRole("button", { name: "组织账号：Alice Zhang" });
    expect(user).toHaveTextContent("Alice Zhang");
    expect(within(user).getByRole("img", { name: "组织知识已启用" })).toBeInTheDocument();
    const keyboard = userEvent.setup();
    user.focus();
    await keyboard.keyboard("{ArrowDown}");
    const menu = await screen.findByRole("menu", { name: "组织账号" });
    expect(within(menu).getByText("https://memory.example.com")).toBeVisible();
    expect(within(menu).getByText("组织角色 · 成员")).toBeVisible();
    expect(within(menu).getByRole("menuitem", { name: "打开组织" })).toHaveFocus();
    await keyboard.keyboard("{Escape}");
    expect(menu).not.toBeInTheDocument();
    expect(user).toHaveFocus();
  });

  it("收起侧边栏按钮触发 onToggleCollapse", () => {
    const onToggleCollapse = vi.fn();
    render(<Sidebar {...base} onToggleCollapse={onToggleCollapse} />);
    fireEvent.click(screen.getByRole("button", { name: "收起侧边栏" }));
    expect(onToggleCollapse).toHaveBeenCalled();
  });

  it("任务与非空项目折叠按钮暴露 aria-expanded 状态", () => {
    useProjectsStore.setState({projects:[{id:"fold",name:"客户项目",cwd:"/project",createdAt:"2026-10-25",connectors:[],experts:[],skills:[],plans:[],tasks:[],assets:[],members:[],conversations:[]} ]});
    render(<Sidebar {...base} />);
    const tasks = screen.getByRole("button", { name: "任务列表" });
    const projects = screen.getByRole("button", { name: "项目列表" });

    expect(tasks).toHaveAttribute("aria-expanded", "true");
    expect(projects).toHaveAttribute("aria-expanded", "true");
    expect(tasks).toHaveTextContent(/^任务 \(0\)$/);
    expect(projects).toHaveTextContent(/^项目 \(1\)$/);
    fireEvent.click(tasks);
    fireEvent.click(projects);
    expect(tasks).toHaveAttribute("aria-expanded", "false");
    expect(projects).toHaveAttribute("aria-expanded", "false");
  });

  it("升级后旧默认目录会话仍显示为任务且不生成用户名空间", () => {
    useSessionsStore.setState({ deletedSessionIds: [],
      independent: [{ sessionId: "legacy", title: "升级前任务", cwd: "/Users/demo" }],
      workspaces: [{ cwd: "/Users/demo", sessionCount: 1 }],
      homeCwd: "/Users/demo/Documents/EchoAgent",
    });

    render(<Sidebar {...base} />);

    expect(screen.getByText("升级前任务")).toBeInTheDocument();
    expect(screen.queryByText("demo")).toBeNull();
    expect(screen.queryByRole("button", { name: "项目列表" })).toBeNull();
    expect(screen.queryByRole("button", { name: "项目" })).not.toBeInTheDocument();
  });

  it("个人项目没有会话时也能展开待办、依赖任务和已验收任务，保留会话可见性限制", () => {
    const task = { title: "整理草稿", id: "todo", status: "pending", scope: "personal", source: "manual" } as const;
    useSessionsStore.setState({ independent: [
      { sessionId: "legacy", title: "原会话", cwd: "/project", status: "working" },
      { sessionId: "hidden", title: "隐藏会话", cwd: "/project", hidden: true },
      { sessionId: "foreign", title: "其他账号会话", cwd: "/project", projectAccount: "other" },
    ] });
    useProjectsStore.setState({ projects: [{
      id: "local", name: "个人计划", createdAt: "2026-12-20",
      connectors: [], experts: [], skills: [], plans: [], assets: [], members: [], conversations: [],
      tasks: [
        task,
        { ...task, id: "dependent", title: "审核草稿", dependencyIds: ["todo"] },
        { ...task, id: "done", title: "收集材料", status: "completed" },
        { ...task, id: "linked", title: "核对历史数据", sessionId: "legacy" },
        { ...task, id: "archived", title: "归档任务", sessionId: "archive", sessionArchived: true },
        { ...task, id: "hidden", title: "隐藏任务", sessionId: "hidden" },
        { ...task, id: "foreign", title: "不可见任务", sessionId: "foreign" },
        { ...task, id: "org", title: "组织待办", originShared: { account: "other", projectId: "shared" } },
      ],
    }] });
    const open = vi.fn();
    render(<Sidebar {...base} activeNav="项目" onProjectAction={open}
      projectView={{ projectId: "local", tab: "overview", taskId: "todo" }} />);
    const todo = screen.getByRole("button", { name: "整理草稿 · 待开始" });
    expect(todo).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "个人计划" })).not.toHaveAttribute("aria-current");
    fireEvent.click(todo);
    expect(open).toHaveBeenCalledExactlyOnceWith({ kind: "task", projectId: "local", taskId: "todo" });
    expect(screen.getByRole("button", { name: "审核草稿 · 等待前置任务" })).toBeVisible();
    expect(screen.getByRole("button", { name: "收集材料 · 已验收" })).toBeVisible();
    expect(screen.getByRole("button", { name: "核对历史数据 · 进行中" })).toBeVisible();
    expect(screen.queryByText(/归档任务|隐藏任务|不可见任务|组织待办|原会话/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "收起个人计划的任务列表" }));
    expect(screen.queryByText("整理草稿")).toBeNull();
    expect(screen.getByRole("button", { name: "个人计划" })).toHaveAttribute("aria-current", "page");
  });

  it("项目会话只在其真实项目下展示", () => {
    useSessionsStore.setState({ deletedSessionIds: [],
      independent: [{ sessionId: "project-session", title: "未命名会话", cwd: "/workspace", status: "awaiting_answer" }],
    });
    useProjectsStore.setState({
      projects: [{
        id: "project-1",
        name: "客户项目",
        cwd: "/workspace",
        createdAt: "2026-09-05T00:00:00.000Z",
        connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [],
        conversations: [{
          sessionId: "project-session",
          title: "项目对话",
          createdAt: "2026-09-05T00:00:00.000Z",
        }],
      }],
    });

    render(<Sidebar {...base} />);

    expect(screen.getByRole("button", { name: "收起客户项目的任务列表" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("项目对话")).toBeInTheDocument();
    const session = screen.getByRole("button", { name: /项目对话 · 等待回答/ });
    expect(session.querySelector("time")).toBeNull();
    expect(within(session).getByRole("img", { name: "等待回答" })).toHaveTextContent("待回答");
    expect(within(screen.getByRole("region", { name: "任务列表" })).getByText("暂无任务")).toBeVisible();
    act(() => useSessionsStore.getState().upsert({ sessionId: "project-session", title: "已重命名的项目对话" }));
    expect(screen.getByText("已重命名的项目对话", { exact: true })).toBeVisible();
    expect(screen.queryByText("项目对话", { exact: true })).toBeNull();
  });

  it("共享项目没有本机记录时单击名称即可进入，建立本机关联后只显示一行", async () => {
    sharedCatalogReview.enabled = true;
    sharedCatalogReview.projects = [{ id: "remote-1", name: "组织协作项目", goal: "协作", scopeId: "scope", ownerId: "owner", revision: 1, updatedAt: 1, role: "viewer", unreadCount: 3 }];
    const onOpenProject = vi.fn();
    render(<Sidebar {...base} onOpenProject={onOpenProject} onProjectAction={vi.fn()} />);
    const sharedProject = screen.getByRole("button", { name: "组织协作项目" });
    expect(screen.queryByRole("button", { name: /组织协作项目的任务列表/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "组织协作项目 项目操作" })).not.toBeInTheDocument();
    fireEvent.click(sharedProject);
    expect(onOpenProject).toHaveBeenCalledExactlyOnceWith("shared:remote-1");
    const heading = screen.getByRole("button", { name: "项目列表" });
    expect(within(heading).getByText("项目 (1)", { exact: true })).toBeVisible();
    expect(heading).toHaveAccessibleDescription("1 个项目，3 条项目未读消息");
    act(() => useProjectsStore.setState({ projects: [{
      id: "local-1", name: "组织协作项目", createdAt: "2026-12-04T00:00:00.000Z",
      connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [], conversations: [],
      sharedProjects: { "test-account": "remote-1" },
    }] }));
    expect(screen.getAllByRole("button", { name: "组织协作项目" })).toHaveLength(1);
    expect(within(heading).getByText("项目 (1)", { exact: true })).toBeVisible();
    expect(within(heading).getByText("3", { exact: true })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "组织协作项目 项目操作" }));
    const menu = screen.getByRole("menu", { name: "组织协作项目 项目菜单" });
    await waitFor(() => expect(within(menu).getByRole("menuitem", { name: "移除本机记录" })).toBeVisible());
    expect(within(menu).queryByRole("menuitem", { name: "删除共享项目" })).not.toBeInTheDocument();
  });

  it("进入新项目时打开项目栏目并高亮项目名称", () => {
    useSessionsStore.setState({ projectsOpen: false });
    useProjectsStore.setState({ projects: [{
      id: "new-project", name: "新建项目", createdAt: "2026-12-04T00:00:00.000Z",
      connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [], conversations: [],
    }] });
    render(<Sidebar {...base} activeNav="项目" projectView={{ projectId: "new-project", tab: "conversation" }} />);
    const project = screen.getByRole("button", { name: "新建项目" });
    expect(project).toHaveAttribute("aria-current", "page");
    expect(project.closest(".sidebar__node")).toHaveClass("sidebar__node--active");
    expect(screen.queryByRole("button", { name: "项目主页" })).toBeNull();
    expect(screen.getByRole("button", { name: "项目列表" })).toHaveAttribute("aria-expanded", "true");
  });

  it("项目名单击进入，双击和文件夹按钮独立控制任务列表", async () => {
    const user = userEvent.setup();
    const onOpenProject = vi.fn();
    const onOpenProjectDraft = vi.fn();
    const onSelect = vi.fn();
    useSessionsStore.getState().setIndependent([
      { sessionId: "project-session", title: "项目任务", cwd: "/workspace" },
    ]);
    useSessionsStore.getState().setCurrent("project-session");
    useProjectsStore.setState({ projects: [
      { id: "project-1", name: "客户项目", cwd: "/workspace", createdAt: "2026-09-05T00:00:00.000Z",
        connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [],
        conversations: [{ sessionId: "project-session", title: "项目任务", createdAt: "2026-09-05T00:00:00.000Z" }] },
      { id: "project-2", name: "其他项目", cwd: "/other", createdAt: "2026-09-05T00:00:00.000Z",
        connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [], conversations: [] },
    ] });
    const props = { ...base, activeNav: "项目", onOpenProject, onOpenProjectDraft, onSelect };
    const { rerender } = render(<Sidebar {...props} />);
    const project = screen.getByRole("button", { name: "客户项目" });
    const disclosure = () => screen.getByRole("button", { name: /客户项目的任务列表/ });
    expect(disclosure()).toHaveAttribute("aria-expanded", "true");
    expect(disclosure().querySelector(".lucide-folder-open")).toBeInTheDocument();
    fireEvent.click(disclosure());
    expect(disclosure()).toHaveAttribute("aria-expanded", "false");
    expect(disclosure().querySelector(".lucide-folder-closed")).toBeInTheDocument();
    expect(onOpenProject).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /^项目任务(?: ·|$)/ })).toBeNull();
    await user.dblClick(project);
    expect(disclosure()).toHaveAttribute("aria-expanded", "true");
    await user.dblClick(project);
    expect(disclosure()).toHaveAttribute("aria-expanded", "false");
    expect(onOpenProject).not.toHaveBeenCalled();
    await user.click(project);
    await waitFor(() => expect(onOpenProject).toHaveBeenCalledExactlyOnceWith("project-1"));
    expect(disclosure()).toHaveAttribute("aria-expanded", "false");

    rerender(<Sidebar {...props} projectView={{ projectId: "project-1", tab: "overview" }} />);
    expect(project.closest(".sidebar__node")).toHaveClass("sidebar__node--active");
    expect(project).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "其他项目" })).not.toHaveAttribute("aria-current");
    expect(screen.queryByRole("button", { name: "项目主页" })).toBeNull();
    fireEvent.click(disclosure());
    expect(disclosure()).toHaveAttribute("aria-expanded", "true");
    const children = document.getElementById("sidebar-project-conversations-project-1")!;
    const conversation = within(children).getByRole("button", { name: /^项目任务(?: ·|$)/ });
    expect(within(children).getAllByRole("button")[0]).toBe(conversation);
    expect(conversation).not.toHaveAttribute("aria-current");
    expect(project).toHaveAttribute("aria-current", "page");

    rerender(<Sidebar {...props} activeNav="" projectView={{ projectId: "project-1", tab: "conversation" }} />);
    expect(project.closest(".sidebar__node")).not.toHaveClass("sidebar__node--active");
    expect(project).not.toHaveAttribute("aria-current");
    expect(conversation).toHaveAttribute("aria-current", "page");
    fireEvent.click(conversation);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("project-session", "/workspace");
    fireEvent.click(screen.getByRole("button", { name: "在客户项目中新建任务" }));
    expect(onOpenProjectDraft).toHaveBeenCalledExactlyOnceWith("project-1");
    fireEvent.click(disclosure());
    expect(disclosure()).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById("sidebar-project-conversations-project-1")).toBeNull();
    expect(screen.queryByRole("button", { name: /其他项目的任务列表/ })).toBeNull();
    const projectSection = screen.getByRole("button", { name: "项目列表" });
    fireEvent.click(projectSection);
    fireEvent.click(projectSection);
    expect(disclosure()).toHaveAttribute("aria-expanded", "false");
    expect(onOpenProject).toHaveBeenCalledTimes(1);
  });

  it("等待确认单击时，改点会话或切换页面会取消项目跳转，键盘可直接进入", () => {
    vi.useFakeTimers();
    try {
      useProjectsStore.setState({ projects: [{
        id: "project-1", name: "客户项目", cwd: "/workspace", createdAt: "2026-09-05T00:00:00.000Z",
        connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [],
        conversations: [{ sessionId: "project-session", title: "项目任务", createdAt: "2026-09-05T00:00:00.000Z" }],
      }] });
      const onOpenProject = vi.fn();
      const onSelect = vi.fn();
      const props = { ...base, onOpenProject, onSelect };
      const { rerender } = render(<Sidebar {...props} />);
      const name = screen.getByRole("button", { name: "客户项目" });
      const task = screen.getByRole("button", { name: /^项目任务(?: ·|$)/ });

      fireEvent.click(name, { detail: 1 });
      fireEvent.pointerDown(task, { button: 0 });
      fireEvent.click(task);
      act(() => vi.advanceTimersByTime(500));
      expect(onOpenProject).not.toHaveBeenCalled();
      expect(onSelect).toHaveBeenCalledExactlyOnceWith("project-session", "/workspace");

      fireEvent.click(name, { detail: 1 });
      rerender(<Sidebar {...props} activeNav="Echo" />);
      act(() => vi.advanceTimersByTime(500));
      expect(onOpenProject).not.toHaveBeenCalled();
      fireEvent.click(name, { detail: 0 });
      expect(onOpenProject).toHaveBeenCalledExactlyOnceWith("project-1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("任务会话可选择项目移入，保留原工作目录和会话记录", async () => {
    useSessionsStore.getState().setIndependent([
      { sessionId: "task-session", title: "需求探索", cwd: "/original", currentModelId: "model-a" },
    ]);
    useProjectsStore.setState({
      projects: [{
        id: "project-1", name: "客户项目", cwd: "/project", createdAt: "2026-09-05T00:00:00.000Z",
        connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [], conversations: [],
      }],
    });
    render(<Sidebar {...base} />);
    fireEvent.click(screen.getByRole("button", { name: "需求探索的会话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "移入项目…" }));

    const dialog = screen.getByRole("dialog", { name: "移入项目" });
    fireEvent.click(within(dialog).getByRole("radio", { name: "客户项目" }));
    expect(dialog).toHaveTextContent("仍在原工作目录运行");
    fireEvent.click(within(dialog).getByRole("button", { name: "移入项目" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "移入项目" })).toBeNull());
    expect(within(screen.getByRole("region", { name: "任务列表" })).getByText("暂无任务")).toBeVisible();
    expect(screen.getByText("需求探索")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("需求探索").closest(".sidebar__conv")?.querySelector("button")).toHaveFocus());
    expect(useSessionsStore.getState().independent[0].cwd).toBe("/original");
    expect(useProjectsStore.getState().projects[0].conversations[0]).toMatchObject({
      sessionId: "task-session", modelId: "model-a", pendingProjectContext: true,
    });
  });

  it("没有项目时从移入弹窗直接新建项目", () => {
    useSessionsStore.getState().setIndependent([{ sessionId: "s1", title: "待整理", cwd: "/workspace" }]);
    const onProjectAction = vi.fn();
    render(<Sidebar {...base} onProjectAction={onProjectAction} />);
    fireEvent.click(screen.getByRole("button", { name: "待整理的会话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "移入项目…" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "移入项目" })).getByRole("button", { name: "新建项目" }));
    expect(onProjectAction).toHaveBeenCalledExactlyOnceWith({ kind: "create" });
    expect(screen.queryByRole("dialog", { name: "移入项目" })).toBeNull();
  });

  it.each([true, false])("等待置顶更新时保留最新任务状态和摘要字段 (%s)", async (pinned) => {
    let confirm!: (value: boolean) => void;
    vi.mocked(agentSetSessionPinned).mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    vi.mocked(persistSessionStatus).mockClear();
    const store = useSessionsStore.getState();
    store.setIndependent([{
      sessionId: "pin-race", cwd: "/workspace", title: "旧标题",
      status: "working", currentModelId: "m1", pinned: !pinned,
    }]);
    render(<Sidebar {...base} />);
    fireEvent.click(screen.getByRole("button", { name: "旧标题的会话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: pinned ? "置顶" : "取消置顶" }));
    expect(agentSetSessionPinned).toHaveBeenLastCalledWith("pin-race", pinned);
    act(() => store.upsert({ sessionId: "pin-race", status: "completed", title: "新标题", currentModelId: "m2" }));
    await act(async () => confirm(pinned));
    expect(useSessionsStore.getState().independent[0]).toMatchObject({
      pinned, status: "completed", title: "新标题", currentModelId: "m2",
    });
    expect(persistSessionStatus).toHaveBeenCalledTimes(1);
    expect(persistSessionStatus).toHaveBeenCalledWith("pin-race", "completed", expect.any(String));
  });

  it("侧栏项目对话提供移出、归档和经确认的永久删除", async () => {
    useSessionsStore.setState({ deletedSessionIds: [],
      independent: [{ sessionId: "project-session", title: "过期对话", cwd: "/workspace" }],
    });
    useProjectsStore.setState({
      projects: [{
        id: "project-1",
        name: "客户项目",
        cwd: "/workspace",
        createdAt: "2026-09-05T00:00:00.000Z",
        connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [],
        conversations: [{
          sessionId: "project-session",
          title: "过期对话",
          createdAt: "2026-09-05T00:00:00.000Z",
        }],
      }],
    });
    const onDeleteSession = vi.fn().mockResolvedValue(undefined);
    render(<Sidebar {...base} onDeleteSession={onDeleteSession} />);
    fireEvent.click(screen.getByRole("button", { name: "过期对话的会话操作" }));

    const menu = screen.getByRole("menu", { name: "过期对话 会话操作" });
    expect(within(menu).getByRole("menuitem", { name: "归档" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "移出项目" })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "批量操作" })).not.toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "永久删除" }));

    expect(onDeleteSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(onDeleteSession).toHaveBeenCalledWith("project-session", "/workspace"));
  });

  it.each([false, true])("删除成功后由列表变化反馈，部分清理失败=%s 时才提醒", async (partial) => {
    vi.mocked(agentDeleteSession).mockResolvedValueOnce({ memorySummariesDeleted: 1, memoryCleanupWarning: partial ? "memory store busy" : undefined });
    useSessionsStore.getState().setIndependent([{ sessionId: "delete-feedback", title: "待删除任务", cwd: "/workspace" }]);
    const onToast = vi.fn();
    render(<Sidebar {...base} onToast={onToast} />);
    fireEvent.click(screen.getByRole("button", { name: "待删除任务的会话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "永久删除" }));
    expect(agentDeleteSession).not.toHaveBeenCalledWith("delete-feedback", "/workspace");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(screen.queryByText("待删除任务")).not.toBeInTheDocument());
    expect(useSessionsStore.getState().independent.some(s => s.sessionId === "delete-feedback")).toBe(false);
    if (partial) expect(onToast).toHaveBeenCalledWith(expect.stringContaining("对话已删除，部分记忆未能清理"));
    else expect(onToast).not.toHaveBeenCalled();
    vi.mocked(agentDeleteSession).mockClear();
  });

  it("单条任务使用简短的删除确认，确认后先删除关联侧聊再删除主会话", async () => {
    const store = useSessionsStore.getState();
    store.setIndependent([
      { sessionId: "parent", title: "有侧聊的任务", cwd: "/workspace" },
      { sessionId: "child", title: "侧聊记录", cwd: "/child-workspace" },
    ]);
    store.createSideChatThread("parent", { childId: "child" });
    vi.mocked(agentDeleteSession).mockClear().mockResolvedValue({ memorySummariesDeleted: 0 });
    render(<Sidebar {...base} />);

    fireEvent.click(screen.getByRole("button", { name: "有侧聊的任务的会话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "永久删除" }));
    const dialog = screen.getByRole("alertdialog", { name: "永久删除该任务？" });
    expect(dialog).toHaveAccessibleDescription("删除后，对话、摘要、侧边聊天和草稿均无法恢复。项目资料和原文件保留。");
    expect(within(dialog).getByRole("button", { name: "取消" })).toBeInTheDocument();
    expect(agentDeleteSession).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(vi.mocked(agentDeleteSession).mock.calls).toEqual([["child", "/child-workspace"], ["parent", "/workspace"]]);
    expect(useSessionsStore.getState().independent).toEqual([]);
  });

  it("删除失败保留任务并在确认框内说明，支持原位重试而不重复 Toast", async () => {
    vi.mocked(agentDeleteSession).mockRejectedValueOnce(new Error("EACCES: permission denied"));
    useSessionsStore.getState().setIndependent([{ sessionId: "delete-retry", title: "删除重试任务", cwd: "/workspace" }]);
    const onToast = vi.fn();
    render(<Sidebar {...base} onToast={onToast} />);
    fireEvent.click(screen.getByRole("button", { name: "删除重试任务的会话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "永久删除" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("没有访问权限，请检查授权");
    expect(screen.getByText("删除重试任务")).toBeInTheDocument();
    expect(onToast).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "删除" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(screen.queryByText("删除重试任务")).not.toBeInTheDocument());
  });

  it("悬停「更多」自动展开，展示次级功能且不抢走焦点", async () => {
    const onNavigate = vi.fn();
    const user = userEvent.setup();
    render(<Sidebar {...base} onNavigate={onNavigate} />);
    const settings = screen.getByRole("button", { name: "设置" });
    settings.focus();
    await user.hover(screen.getByRole("button", { name: /更多/ }));
    const menu = screen.getByRole("menu");
    expect(menu).toBeInTheDocument();
    expect(settings).toHaveFocus();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(within(menu).getByText("知识库")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "定时任务" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "自定义菜单栏" })).toBeInTheDocument();
    expect(within(menu).getAllByRole("menuitem").map(item => item.textContent)).toEqual([
      "组织", "知识库", "定时任务", "自定义菜单栏",
    ]);
    for (const settingsEntry of ["我的文件", "个人记忆", "用量统计", "通知渠道", "已归档"]) {
      expect(within(menu).queryByText(settingsEntry)).not.toBeInTheDocument();
    }
    for (const removed of ["灵感", "网页预览", "策略设置", "发现"]) {
      expect(within(menu).queryByText(removed)).not.toBeInTheDocument();
    }
  });

  it("悬停后再点击「更多」保持菜单展开", async () => {
    const user = userEvent.setup();
    render(<Sidebar {...base} />);
    const trigger = screen.getByRole("button", { name: /更多/ });

    await user.hover(trigger);
    await user.click(trigger);

    expect(screen.getByRole("menu", { name: "更多功能" })).toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  it("鼠标跨过按钮与弹层间隙时保持展开，离开菜单后延迟关闭", () => {
    vi.useFakeTimers();
    render(<Sidebar {...base} />);
    const trigger = screen.getByRole("button", { name: /更多/ });
    fireEvent.mouseEnter(trigger);
    const menu = screen.getByRole("menu", { name: "更多功能" });

    fireEvent.mouseLeave(trigger, { relatedTarget: document.body });
    act(() => vi.advanceTimersByTime(60));
    expect(menu).toBeInTheDocument();
    fireEvent.mouseEnter(menu, { relatedTarget: document.body });
    act(() => vi.advanceTimersByTime(120));
    expect(menu).toBeInTheDocument();

    fireEvent.mouseLeave(menu, { relatedTarget: document.body });
    act(() => vi.advanceTimersByTime(119));
    expect(menu).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole("menu", { name: "更多功能" })).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("鼠标离开不会关闭正在用键盘操作的菜单，焦点离开后关闭", () => {
    vi.useFakeTimers();
    render(<Sidebar {...base} />);
    const trigger = screen.getByRole("button", { name: /更多/ });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    const menu = screen.getByRole("menu", { name: "更多功能" });
    const lastItem = within(menu).getByRole("menuitem", { name: "自定义菜单栏" });
    expect(lastItem).toHaveFocus();

    fireEvent.mouseLeave(menu, { relatedTarget: document.body });
    act(() => vi.advanceTimersByTime(120));
    expect(menu).toBeInTheDocument();
    expect(lastItem).toHaveFocus();

    act(() => screen.getByRole("button", { name: "设置" }).focus());
    expect(screen.queryByRole("menu", { name: "更多功能" })).toBeNull();
  });

  it("悬停展开后可用 Escape 或点击外部关闭", async () => {
    const user = userEvent.setup();
    render(<Sidebar {...base} />);
    const trigger = screen.getByRole("button", { name: /更多/ });

    await user.hover(trigger);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu", { name: "更多功能" })).toBeNull();
    expect(trigger).toHaveFocus();

    await user.unhover(trigger);
    await user.hover(trigger);
    expect(screen.getByRole("menu", { name: "更多功能" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "设置" }));
    expect(screen.queryByRole("menu", { name: "更多功能" })).toBeNull();
  });

  it("无悬停操作时仍可点击打开菜单", async () => {
    const user = userEvent.setup({ skipHover: true });
    render(<Sidebar {...base} />);

    await user.click(screen.getByRole("button", { name: /更多/ }));
    expect(screen.getByRole("menu", { name: "更多功能" })).toBeInTheDocument();
    await user.click(screen.getByRole("menuitem", { name: "知识库" }));
    expect(screen.queryByRole("menu", { name: "更多功能" })).toBeNull();
  });

  it.each(["专家·技能·连接器", "技能", "连接器", "插件"])("扩展子页 %s 始终选中同一个侧栏入口", activeNav => {
    const onNavigate = vi.fn();
    render(<Sidebar {...base} activeNav={activeNav} onNavigate={onNavigate} />);
    expect(screen.getByRole("button", { name: "专家·技能·连接器" })).toHaveClass("sidebar__nav-item--active");
    expect(screen.getByText("更多").closest("button")).not.toHaveClass("sidebar__nav-item--active");
    fireEvent.click(screen.getByRole("button", { name: "专家·技能·连接器" }));
    expect(onNavigate).toHaveBeenCalledWith("专家·技能·连接器");
  });

  it("「更多」菜单可进入知识库", async () => {
    const onNavigate = vi.fn();
    const user = userEvent.setup();
    render(<Sidebar {...base} onNavigate={onNavigate} onToast={vi.fn()} />);
    await user.hover(screen.getByRole("button", { name: /更多/ }));
    const menu = await screen.findByRole("menu");
    expect(menu).toBeInTheDocument();
    fireEvent.click(screen.getByText("知识库"));
    expect(onNavigate).toHaveBeenCalledWith("知识库");
  });

  it("「更多」中的定时任务进入自动化页面并显示选中状态", () => {
    const onNavigate = vi.fn();
    const { rerender } = render(<Sidebar {...base} onNavigate={onNavigate} />);
    const trigger = screen.getByRole("button", { name: /更多/ });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "定时任务" }));
    expect(onNavigate).toHaveBeenCalledWith("自动化");
    expect(screen.queryByRole("menu", { name: "更多功能" })).toBeNull();

    rerender(<Sidebar {...base} activeNav="自动化" onNavigate={onNavigate} />);
    expect(trigger).toHaveClass("sidebar__nav-item--active");
    expect(within(trigger).getByText("定时任务")).toBeVisible();
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitem", { name: "定时任务" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("menuitem", { name: "知识库" }));
    expect(onNavigate).toHaveBeenLastCalledWith("知识库");
    rerender(<Sidebar {...base} activeNav="知识库" onNavigate={onNavigate} />);
    expect(within(trigger).getByText("知识库")).toBeVisible();
  });

  it("旧菜单配置移除退役入口并保留其它排序", () => {
    localStorage.setItem(SIDEBAR_MENU_STORAGE_KEY, JSON.stringify({
      primary: ["organization", "coding", "projects", "capabilities"],
      more: ["automation", "knowledge"],
    }));
    expect(loadSidebarMenuLayout()).toEqual({
      primary: ["organization", "capabilities", "meetings"],
      more: ["automation", "knowledge"],
    });
  });

  it("「更多」菜单支持方向键、Home/End 和 Escape 焦点回退", async () => {
    const user = userEvent.setup();
    render(<Sidebar {...base} />);
    const trigger = screen.getByRole("button", { name: /更多/ });
    trigger.focus();

    await user.keyboard("{ArrowDown}");
    const menu = screen.getByRole("menu", { name: "更多功能" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items[0]).toHaveFocus();

    await user.keyboard("{ArrowDown}");
    expect(items[1]).toHaveFocus();
    await user.keyboard("{End}");
    expect(items[items.length - 1]).toHaveFocus();
    await user.keyboard("{Home}");
    expect(items[0]).toHaveFocus();
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("menu", { name: "更多功能" })).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("任务筛选菜单可用方向键打开、循环导航并用 Escape 关闭", async () => {
    const user = userEvent.setup();
    render(<Sidebar {...base} />);
    const trigger = screen.getByRole("button", { name: "筛选任务" });
    trigger.focus();

    await user.keyboard("{ArrowUp}");
    const menu = within(screen.getByRole("menu", { name: "任务筛选" }));
    expect(menu.getByRole("menuitemradio", { name: "最近 30 天" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(menu.getByRole("menuitemradio", { name: "全部状态" })).toHaveFocus();
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("menu", { name: "任务筛选" })).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("按状态和时间筛选任务，并可同时重置条件", () => {
    const states: [SessionStatus | undefined, string][] = [
      ["working", "执行中的任务"],
      ["planning", "制定计划的任务"],
      ["pausing", "申请暂停的任务"],
      ["stopping", "申请停止的任务"],
      ["completed", "本周结束的任务"],
      ["completed", "上月结束的任务"],
      ["failed", "执行失败的任务"],
      ["pending", "尚未开始的任务"],
      ["awaiting_permission", "等待授权的任务"],
      ["awaiting_answer", "等待回答的任务"],
      ["awaiting_approval", "等待计划确认的任务"],
      ["paused", "等待继续的任务"],
      ["stopped", "已被停止的任务"],
      [undefined, "缺少状态的历史任务"],
    ];
    useSessionsStore.getState().setIndependent(states.map(([status, title], index) => ({
      sessionId: `filter-task-${index}`,
      title,
      status,
      cwd: "/home",
      updatedAt: new Date(Date.now() - (title === "上月结束的任务" ? 31 : 0) * 86_400_000).toISOString(),
    })));
    render(<Sidebar {...base} />);
    fireEvent.click(screen.getByRole("button", { name: "筛选任务" }));

    const menu = within(screen.getByRole("menu", { name: "任务筛选" }));
    const statuses = within(menu.getByRole("group", { name: "筛选状态" }));
    const dates = within(menu.getByRole("group", { name: "筛选时间" }));
    const reset = menu.getByRole("menuitem", { name: "重置筛选条件" });
    expect(menu.queryByText("按工作目录分组")).not.toBeInTheDocument();
    expect(statuses.getAllByRole("menuitemradio").map(item => item.textContent)).toEqual(
      ["全部状态", "进行中", "已完成", "失败", "待处理", "规划中"],
    );
    expect(dates.getAllByRole("menuitemradio").map(item => item.textContent)).toEqual(
      ["全部时间", "今天", "最近 7 天", "最近 30 天"],
    );
    expect(reset).toBeDisabled();

    const visibleTasks = () => states.map(([, title]) => title)
      .filter(title => screen.queryByText(title, { exact: true }));
    for (const [name, titles] of [
      ["进行中", ["执行中的任务", "制定计划的任务", "申请暂停的任务", "申请停止的任务"]],
      ["已完成", ["本周结束的任务", "上月结束的任务"]],
      ["失败", ["执行失败的任务"]],
      ["待处理", ["尚未开始的任务", "等待授权的任务", "等待回答的任务", "等待计划确认的任务", "等待继续的任务"]],
      ["规划中", ["制定计划的任务"]],
    ] as const) {
      const option = statuses.getByRole("menuitemradio", { name });
      fireEvent.click(option);
      expect(option).toHaveAttribute("aria-checked", "true");
      expect(visibleTasks()).toEqual(titles);
    }

    fireEvent.click(statuses.getByRole("menuitemradio", { name: "已完成" }));
    fireEvent.click(dates.getByRole("menuitemradio", { name: "最近 7 天" }));
    expect(visibleTasks()).toEqual(["本周结束的任务"]);
    expect(reset).toBeEnabled();
    fireEvent.click(reset);
    expect(visibleTasks()).toEqual(states.map(([, title]) => title));
    expect(menu.getAllByRole("menuitemradio", { checked: true }).map(item => item.textContent)).toEqual(["全部状态", "全部时间"]);
    expect(reset).toBeDisabled();
  });

  it("归档会话始终从侧边栏收起且不再提供归档范围筛选", () => {
    useSessionsStore.getState().setIndependent([
      { sessionId: "active", title: "活动会话", cwd: "/home", archived: false },
      { sessionId: "archived", title: "归档会话", cwd: "/home", archived: true },
    ]);
    render(<Sidebar {...base} />);
    expect(screen.getByText("活动会话")).toBeInTheDocument();
    expect(screen.queryByText("归档会话")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "筛选任务" }));
    expect(screen.queryByRole("menuitemradio", { name: "已归档会话" })).toBeNull();
    expect(screen.getByText("活动会话")).toBeInTheDocument();
    expect(screen.queryByText("归档会话")).toBeNull();
  });

  it("项目会话的主记录已归档时也不在侧边栏残留", () => {
    useSessionsStore.getState().setIndependent([
      { sessionId: "project-archived", title: "已收起项目对话", cwd: "/workspace", archived: true },
    ]);
    useProjectsStore.setState({
      projects: [{
        id: "project-1",
        name: "客户项目",
        cwd: "/workspace",
        createdAt: "2026-09-05T00:00:00.000Z",
        connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [],
        // Simulate legacy/stale project metadata: the authoritative session
        // record is archived even though the duplicated relation flag is not.
        conversations: [{
          sessionId: "project-archived",
          title: "已收起项目对话",
          createdAt: "2026-09-05T00:00:00.000Z",
          archived: false,
        }],
      }],
    });

    render(<Sidebar {...base} />);
    expect(screen.queryByText("已收起项目对话")).toBeNull();
    expect(screen.getByRole("button", { name: "客户项目" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /客户项目的任务列表/ })).toBeNull();
  });

  it("项目归档镜像陈旧时以主会话的恢复状态为准", () => {
    useSessionsStore.getState().setIndependent([
      { sessionId: "project-restored", title: "已恢复项目对话", cwd: "/workspace", archived: false },
    ]);
    useProjectsStore.setState({
      projects: [{
        id: "project-1",
        name: "客户项目",
        cwd: "/workspace",
        createdAt: "2026-09-05T00:00:00.000Z",
        connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [],
        conversations: [{
          sessionId: "project-restored",
          title: "已恢复项目对话",
          createdAt: "2026-09-05T00:00:00.000Z",
          archived: true,
        }],
      }],
    });

    render(<Sidebar {...base} />);
    expect(screen.getByText("已恢复项目对话")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "已恢复项目对话的会话操作" }));
    expect(screen.getByRole("menuitem", { name: "归档" })).toBeInTheDocument();
  });
});
