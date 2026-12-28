import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ProjectDetailView } from "../ProjectDetailView";
import { flushProjectPersistence, hydrateProjectsFromBackend, useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { useSessionsStore } from "@/stores/sessions-store";
import { agentFindSessionSummaries, filesystemPickFiles, projectAssetsImport, projectsLoad, projectsSave } from "@/lib/agent-client";

vi.mock("@/lib/agent-client", () => ({
  projectsLoad: vi.fn(),
  projectsSave: vi.fn().mockResolvedValue(undefined),
  filesystemPickFiles: vi.fn().mockResolvedValue([]),
  openLocalPath: vi.fn(),
  projectAssetRemove: vi.fn(),
  projectAssetsImport: vi.fn(),
  agentFindSessionSummaries: vi.fn().mockResolvedValue([]),
  permissionModeGet: vi.fn().mockResolvedValue({ permissionMode: "ask", configuredPermissionMode: "ask", locked: false }),
}));

const project: ProjectMeta = {
  id: "p1",
  name: "发布项目",
  cwd: "/workspace",
  createdAt: new Date().toISOString(),
  connectors: [], experts: [], skills: [], assets: [], members: [],
  conversations: [{ sessionId: "existing", title: "历史会话", createdAt: new Date().toISOString() }],
  plans: [],
  tasks: [{ id: "task1", title: "修复阻断问题", scope: "personal", source: "manual", status: "pending" }],
};
const models = [
  { id: "model-a", label: "模型 A" },
  { id: "model-b", label: "模型 B" },
];

describe("项目工作台的任务与资料", () => {
  beforeEach(async () => {
    await flushProjectPersistence().catch(() => {});
    localStorage.clear();
    vi.mocked(projectsSave).mockReset().mockResolvedValue(undefined);
    useProjectsStore.setState({ projects: [structuredClone(project)], persistError: null });
    useSessionsStore.setState({
      independent: [{ sessionId: "existing", title: "历史会话", cwd: "/workspace" }],
      drafts: {},
    });
  });

  it("加载旧计划并迁移后，归档和删除会话同步当前项目引用", async () => {
    const legacyPlan = { id: "plan1", title: "完成发布检查", status: "pending", sessionId: "existing" } as const;
    vi.mocked(projectsLoad).mockResolvedValueOnce([{
      ...structuredClone(project),
      plans: [legacyPlan],
      tasks: [{ ...project.tasks[0], sessionId: "existing" }],
    }]);
    await hydrateProjectsFromBackend();
    const taskById = (id: string) => useProjectsStore.getState().projects[0].tasks.find(task => task.id === id);
    const migratedId = "legacy-plan:plan1";
    expect(taskById(migratedId)).toMatchObject({ title: legacyPlan.title, sessionId: "existing", source: "legacy-plan" });

    useProjectsStore.getState().setSessionArchived("existing", true);
    let updated = useProjectsStore.getState().projects[0];
    expect(updated.conversations[0].archived).toBe(true);
    for (const id of [migratedId, "task1"]) expect(taskById(id)?.sessionArchived).toBe(true);

    useProjectsStore.getState().reconcileSessionArchiveStates([{
      sessionId: "existing",
      archived: false,
    }]);
    updated = useProjectsStore.getState().projects[0];
    expect(updated.conversations[0].archived).toBe(false);
    for (const id of [migratedId, "task1"]) expect(taskById(id)?.sessionArchived).toBe(false);

    useProjectsStore.getState().removeSessionReferences("existing");
    await flushProjectPersistence();
    updated = useProjectsStore.getState().projects[0];
    expect(updated.conversations).toHaveLength(0);
    expect(updated.plans).toEqual([]);
    expect(updated.legacyPlans).toEqual([legacyPlan]);
    for (const id of [migratedId, "task1"]) {
      expect(taskById(id)).toBeDefined();
      expect(taskById(id)?.sessionId).toBeUndefined();
    }
    expect(projectsSave).toHaveBeenLastCalledWith([updated], "existing");
  });

  it("旧任务链接打开项目会话，读取状态失败后可以直接重试", async () => {
    vi.mocked(agentFindSessionSummaries).mockRejectedValueOnce(new Error("读取中断")).mockResolvedValueOnce([
      { sessionId: "existing", title: "历史会话", cwd: "/workspace", status: "completed" },
    ]);
    render(<ProjectDetailView project={project} initialTab="task" onBack={vi.fn()} models={models}
      picker={{ options: { connectors: [], experts: [], skills: [] }, loading: false, error: null }} />);
    expect(screen.getByRole("textbox", { name: "输入问题或任务" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "添加待办" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "重试读取状态" }));
    await waitFor(() => expect(useSessionsStore.getState().independent[0].status).toBe("completed"));
    expect(screen.queryByRole("button", { name: "重试读取状态" })).toBeNull();
  });

  it("没有会话和活动记录的旧待办仍可打开详情，不写入虚构的活动或时间", () => {
    render(<ProjectDetailView project={project} initialTab="activity" onBack={vi.fn()} models={models}
      picker={{ options: { connectors: [], experts: [], skills: [] }, loading: false, error: null }} />);
    const entry = screen.getByText("任务「修复阻断问题」").closest("article")!;
    expect(entry.querySelector("time")).toBeNull();
    fireEvent.click(within(entry).getByRole("button", { name: "查看任务" }));
    expect(screen.getByRole("region", { name: "任务：修复阻断问题" })).toBeVisible();
    expect(useProjectsStore.getState().projects[0].activity).toBeUndefined();
  });

  it("从活动记录打开任务详情只派发一次，回执后将执行会话绑定到原任务", async () => {
    let started!: (sessionId: string) => void;
    const start = vi.fn(() => new Promise<string>(resolve => { started = resolve; }));
    render(<ProjectDetailView project={project} initialTab="task" onBack={vi.fn()}
      models={models} defaultModelId="model-a" onStartConversation={start}
      picker={{ options: { connectors: [], experts: [], skills: [] }, loading: false, error: null }} />);

    fireEvent.click(screen.getByRole("button", { name: "项目更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "活动记录" }));
    fireEvent.click(screen.getByRole("button", { name: "查看任务" }));
    const task = screen.getByRole("region", { name: "任务：修复阻断问题" });
    const run = within(task).getByRole("button", { name: "开始执行" });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(start).toHaveBeenCalledWith(
      "p1", expect.stringContaining("修复阻断问题"), "model-a",
      expect.objectContaining({ cwd: "/workspace" }),
    ));
    expect(run).toBeDisabled();
    fireEvent.click(run);
    expect(start).toHaveBeenCalledTimes(1);
    await act(async () => started("execution-session"));
    await waitFor(() => expect(useProjectsStore.getState().projects[0].tasks[0]).toMatchObject({
      id: "task1", sessionId: "execution-session", status: "in_progress", modelId: "model-a",
    }));
  });

  it("在进展中选择周报只准备会话草稿，留给用户核对后再发送", () => {
    const start = vi.fn();
    render(<ProjectDetailView project={project} initialTab="asset" onBack={vi.fn()} onStartConversation={start}
      models={models} defaultModelId="model-a"
      picker={{ options: { connectors: [], experts: [], skills: [] }, loading: false, error: null }} />);
    fireEvent.click(screen.getByRole("button", { name: "项目更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "项目进展" }));
    fireEvent.click(screen.getByRole("button", { name: "用 Echo 整理周报" }));
    expect(screen.queryByRole("dialog", { name: "项目进展" })).not.toBeInTheDocument();
    const draft = screen.getByRole("textbox", { name: "输入问题或任务" }) as HTMLTextAreaElement;
    expect(draft.value).toContain("修复阻断问题");
    expect(start).not.toHaveBeenCalled();
  });

  it("批量导入资产时防止重复提交并一次更新项目", async () => {
    vi.mocked(filesystemPickFiles).mockResolvedValueOnce(["/tmp/report.pdf"]);
    let finishImport!: (assets: Awaited<ReturnType<typeof projectAssetsImport>>) => void;
    vi.mocked(projectAssetsImport).mockReturnValueOnce(new Promise((resolve) => {
      finishImport = resolve;
    }));

    render(<ProjectDetailView project={project} initialTab="asset" onBack={vi.fn()}
      picker={{ options: { connectors: [], experts: [], skills: [] }, loading: false, error: null }} />);
    fireEvent.click(screen.getByRole("button", { name: "添加资料" }));

    await waitFor(() => expect(projectAssetsImport).toHaveBeenCalledWith("p1", ["/tmp/report.pdf"]));
    const add = screen.getByRole("button", { name: "添加资料" });
    expect(add).toBeDisabled();
    fireEvent.click(add);
    expect(projectAssetsImport).toHaveBeenCalledTimes(1);

    await act(async () => finishImport([{
      name: "report.pdf",
      path: "/private/project/report.pdf",
      kind: "file",
      ext: "PDF",
      sizeBytes: 12,
      updatedAt: new Date().toISOString(),
    }]));
    await waitFor(() => expect(within(screen.getByRole("complementary", { name: "资料与成果" })).getByRole("button", { name: "report.pdf" })).toBeInTheDocument());
    expect(useProjectsStore.getState().projects[0].assets).toHaveLength(1);
    await waitFor(() => expect(add).toBeEnabled());
  });

  it("项目消息未启动时保留草稿并给出可操作提示", async () => {
    const onStartConversation = vi.fn().mockResolvedValue(undefined);
    render(
      <ProjectDetailView
        project={project}
        onBack={vi.fn()}
        onStartConversation={onStartConversation}
        models={models}
        defaultModelId="model-a"
        picker={{ options: { connectors: [], experts: [], skills: [] }, loading: false, error: null }}
      />,
    );
    const composer = screen.getByRole("textbox", { name: "输入问题或任务" });
    fireEvent.change(composer, { target: { value: "请生成发布清单" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => {
      const alerts = screen.getAllByRole("alert");
      expect(alerts.some((node) => node.textContent?.includes("消息尚未发送"))).toBe(true);
    });
    expect(onStartConversation).toHaveBeenCalledWith("p1", "请生成发布清单", "model-a", expect.objectContaining({ cwd: "/workspace" }));
    expect(composer).toHaveValue("请生成发布清单");
  });

  it("切换模型只用于当前任务，发送后恢复应用默认", async () => {
    const onStartConversation = vi.fn().mockResolvedValue("session-chat");
    render(
      <ProjectDetailView
        project={project}
        onBack={vi.fn()}
        onStartConversation={onStartConversation}
        models={models}
        defaultModelId="model-a"
        picker={{ options: { connectors: [], experts: [], skills: [] }, loading: false, error: null }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /模型 A/ }));
    fireEvent.click(screen.getByRole("option", { name: /模型 B/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "输入问题或任务" }), { target: { value: "执行发布" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(onStartConversation).toHaveBeenCalledWith(
      "p1",
      "执行发布",
      "model-b",
      expect.objectContaining({ cwd: "/workspace", expectedPermissionMode: "ask" }),
    ));
    expect(useProjectsStore.getState().projects[0].defaultModelId).toBeUndefined();
    await waitFor(() => expect(screen.getByRole("button", { name: /模型 A/ })).toBeVisible());
  });

  it("项目默认模型被删除后不静默回退到其他模型", () => {
    useProjectsStore.setState({
      projects: [{ ...structuredClone(project), defaultModelId: "removed-model" }],
    });
    render(
      <ProjectDetailView
        project={project}
        onBack={vi.fn()}
        onStartConversation={vi.fn()}
        models={models}
        defaultModelId="model-a"
        picker={{ options: { connectors: [], experts: [], skills: [] }, loading: false, error: null }}
      />,
    );

    expect(
      screen
        .getAllByRole("alert")
        .some((node) => node.textContent?.includes("原项目模型")),
    ).toBe(true);
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  });

  it("项目设置保存名称和指令，保留失败草稿并等待重试写入完成", async () => {
    vi.mocked(projectsSave).mockRejectedValue(new Error("项目目录暂不可写"));
    render(
      <ProjectDetailView
        project={project}
        onBack={vi.fn()}
        picker={{ options: { connectors: [], experts: [], skills: [] }, loading: false, error: null }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "项目更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "项目设置" }));
    const dialog = within(screen.getByRole("dialog", { name: "项目设置" }));
    expect(dialog.queryByRole("textbox", { name: "项目说明" })).not.toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: /选择项目默认模型/ })).not.toBeInTheDocument();
    const input = dialog.getByRole("textbox", { name: /^项目指令/ });
    fireEvent.change(dialog.getByRole("textbox", { name: "项目名称" }), { target: { value: "发布验收项目" } });
    fireEvent.change(input, { target: { value: "只在完成时保存" } });
    expect(useProjectsStore.getState().projects[0].name).toBe(project.name);
    expect(useProjectsStore.getState().projects[0].instructions).toBeUndefined();
    expect(projectsSave).not.toHaveBeenCalled();

    fireEvent.click(dialog.getByRole("button", { name: "保存设置" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("项目目录暂不可写");
    expect(dialog.getByRole("textbox", { name: "项目名称" })).toHaveValue("发布验收项目");
    expect(input).toHaveValue("只在完成时保存");

    let finishSave!: () => void;
    const retry = new Promise<void>(resolve => { finishSave = resolve; });
    vi.mocked(projectsSave).mockClear().mockReturnValue(retry);
    fireEvent.click(dialog.getByRole("button", { name: "保存设置" }));
    await waitFor(() => expect(projectsSave).toHaveBeenCalledWith([
      expect.objectContaining({ name: "发布验收项目", instructions: "只在完成时保存", cwd: "/workspace" }),
    ]));
    expect(dialog.getByRole("button", { name: "保存中…" })).toBeDisabled();
    await act(async () => finishSave());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "项目设置" })).not.toBeInTheDocument());
    const saved = vi.mocked(projectsSave).mock.lastCall?.[0];
    if (!saved) throw new Error("项目设置没有写入后端");
    expect(useProjectsStore.getState().projects).toEqual(saved);
    vi.mocked(projectsLoad).mockResolvedValueOnce(saved);
    await hydrateProjectsFromBackend();
    expect(useProjectsStore.getState().projects[0]).toMatchObject({
      name: "发布验收项目", instructions: "只在完成时保存",
    });
  });
});
