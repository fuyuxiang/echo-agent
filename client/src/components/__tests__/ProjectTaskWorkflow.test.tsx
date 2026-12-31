import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ProjectTasks, type ProjectTasksProps } from "../ProjectTasks";
import { taskContextForm } from "../ProjectTaskContext";
import { useProjectsStore, type ProjectMeta, type TaskItem } from "@/stores/projects-store";
import { useSessionsStore } from "@/stores/sessions-store";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { projectTaskRows, taskIsWaiting } from "@/lib/project-tasks";
import { taskInputs } from "@/lib/project-task-inputs";
import { projectTaskState } from "@/lib/project-workspace-model";
import type { TeamProjectSnapshot } from "@/lib/team-project-client";
import type { TaskArtifact } from "@/lib/artifact-catalog";

vi.mock("@/lib/agent-client", () => ({ projectsSave: vi.fn().mockResolvedValue(undefined) }));

const task = (id: string, fields: Partial<TaskItem> = {}): TaskItem =>
  ({ id, title: id, source: "manual", status: "pending", scope: "personal", ...fields });
const project: ProjectMeta = {
  id: "local", name: "方案", createdAt: "2026-07-26", connectors: [], experts: [], skills: [], plans: [], members: [],
  tasks: [], conversations: [], assets: [
    { id: "a", path: "/private/a", kind: "file", name: "需求.xlsx" },
    { id: "b", path: "/private/b", kind: "file", name: "数据.md" },
    { id: "c", path: "/private/c", kind: "file", name: "他人.txt", originShared: { account: "other", projectId: "x" } },
  ],
};
const workspace = { key: "local", snapshot: null, error: "", loading: false, mutate: vi.fn(), refresh: vi.fn() };
function TestPage(props: Partial<ProjectTasksProps> & Pick<ProjectTasksProps, "mode">) {
  const current = useProjectsStore(s => s.projects[0]);
  return <ProjectTasks project={current} account="account" workspace={workspace}
    models={[{ id: "m", label: "测试模型" }]} defaultModelId="m" {...props} />;
}
const saved = () => useProjectsStore.getState().projects[0].tasks;
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));

beforeEach(() => {
  vi.clearAllMocks();
  useProjectsStore.setState({ projects: [structuredClone(project)], persistError: null });
  useSessionsStore.setState({ independent: [], drafts: {} });
  useOrgSessionStore.setState({ session: null, boundaryRevision: 1 });
});

it("inherits only explicit discussion inputs and mention IDs, with independent removable choices", async () => {
  useSessionsStore.setState({ drafts: { "project-assets:local": '["b"]' } });
  const source = { id: "message-1", sequence: 1, text: "核对需求", author: { kind: "human" as const, id: "person", name: "组员" },
    createdAt: 1, mentionIds: ["expert"], attachments: [{ id: "a", title: "需求.xlsx" }],
    references: [{ kind: "decision" as const, id: "d", title: "项目要求" }] };
  render(<TestPage mode="create" chatExperts={[{ id: "expert", name: "分析专家", mode: "mention" }]}
    createFromMessage={{ message: source, shared: false }} sourceMessages={[source]} />);
  expect(screen.getByRole("checkbox", { name: "需求.xlsx" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "数据.md" })).not.toBeChecked();
  expect(screen.queryByText("他人.txt")).toBeNull();
  expect(screen.getByRole("checkbox", { name: "分析专家" })).toBeChecked();
  fireEvent.click(screen.getByRole("checkbox", { name: "项目要求" }));
  click("创建任务");
  await waitFor(() => expect(saved()).toHaveLength(1));
  expect(saved()[0]).toMatchObject({
    title: source.text, sourceAuthorId: "person", sourceMessageIds: ["message-1"], expertIds: ["expert"],
    inputResources: [{ id: "a", title: "需求.xlsx" }], sourceReferenceIds: [],
  });
  expect(useSessionsStore.getState().drafts["project-assets:local"]).toBe('["b"]');
});

it("rejects a stale discussion attachment without dropping the user's input", async () => {
  const source = { id: "message-1", sequence: 1, text: "核对需求", author: { kind: "human" as const, id: "person", name: "组员" },
    createdAt: 1, attachments: [{ id: "missing", title: "原始文件" }] };
  render(<TestPage mode="create" createFromMessage={{ message: source, shared: false }} sourceMessages={[source]} />);
  fireEvent.change(screen.getByRole("textbox", { name: "任务名称" }), { target: { value: "新的要求" } });
  click("创建任务");
  expect(await screen.findByRole("alert")).toHaveTextContent("原始文件");
  expect(saved()).toHaveLength(0);
  expect(screen.getByRole("textbox", { name: "任务名称" })).toHaveValue("新的要求");
});

it("binds file revisions when chosen and removes obsolete revision entries on edit", () => {
  const assets = project.assets.map(file => ({ ...file, fileRevision: "new-" + file.id }));
  const scope = { project: { ...project, assets }, rows: [], snapshot: null };
  const form = taskContextForm(scope, undefined, task("edit", {
    inputResources: [{ id: "a", title: "需求.xlsx" }], inputRevisions: { a: "old-a" },
  }));
  render(form.element);
  expect(() => form.read(scope)).toThrow("已更新");
  const stale = screen.getByRole("checkbox", { name: /需求.xlsx/ });
  fireEvent.click(stale);
  fireEvent.click(stale);
  expect(form.read(scope).inputRevisions).toEqual({ a: "new-a" });
  fireEvent.click(stale);
  fireEvent.click(screen.getByRole("checkbox", { name: /数据.md/ }));
  expect(form.read(scope).inputRevisions).toEqual({ b: "new-b" });
  expect(() => form.read({ ...scope, project })).toThrow("编辑期间有更新");
});

it("gates on both prerequisite approvals, including later rework, deleted dependencies and cycles", () => {
  const dependencies = [task("a", { status: "completed", acceptedAt: "2026-07-20", sessionId: "s" }), task("b", { status: "completed" })];
  const row = (tasks: TaskItem[], laterTurn = false) => projectTaskRows(
    { ...project, tasks: [...tasks, task("c", { dependencyIds: ["a", "b"] })] }, null, "", {}, undefined, undefined,
    [{ sessionId: "s", title: "a", cwd: "x", status: "completed", updatedAt: laterTurn ? "2026-07-21" : "2026-07-19" }],
  ).find(t => t.id === "c")!;
  expect(projectTaskState(row(dependencies))).toBe("pending");
  expect(projectTaskState(row(dependencies, true))).toBe("waiting");
  expect(projectTaskState(row([task("a", { returnedAt: "2026-07-21" }), task("b")]))).toBe("blocked");
  expect(taskIsWaiting(row([dependencies[0]]))).toBe(true);
  expect(row([task("a", { dependencyIds: ["c"] }), dependencies[1]]).dependencyStatus?.issue).toContain("循环依赖");
});

it("does not dispatch a waiting task and resolves links in place in the detail panel", () => {
  const start = vi.fn();
  useProjectsStore.setState({ projects: [{ ...project, tasks: [task("调研"), task("汇总", { dependencyIds: ["调研"] })] }] });
  render(<TestPage selectedTaskId="汇总" mode="detail" onRun={start} />);
  expect(button("开始执行")).toBeDisabled();
  click("开始执行");
  expect(start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /调研.*待开始/ }));
  expect(screen.getByRole("region", { name: "任务：调研" })).toBeInTheDocument();
  expect(button("开始执行")).toBeEnabled();
});

it("preserves both manual delivery versions and feedback when the second revision is accepted", async () => {
  useProjectsStore.setState({ projects: [{ ...project, tasks: [task("整理", { executor: "human" })] }] });
  render(<TestPage selectedTaskId="整理" mode="detail" />);
  const submit = async (id: string) => {
    click("提交成果");
    fireEvent.change(screen.getByRole("combobox", { name: "交付文件" }), { target: { value: id } });
    click("提交验收");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(saved()[0].delivery?.id).toBe(id);
  };
  await submit("a");
  click("退回修改");
  fireEvent.change(screen.getByRole("textbox", { name: "退回原因" }), { target: { value: "补充数据" } });
  click("退回任务");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(saved()[0].delivery).toBeUndefined();
  await submit("b");
  click("确认验收");
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认验收" }));
  await waitFor(() => expect(saved()[0].status).toBe("completed"));
  expect(saved()[0].reviewHistory).toMatchObject([
    { action: "submitted", assetIds: ["a"] }, { action: "returned", note: "补充数据", assetIds: ["a"] },
    { action: "submitted", assetIds: ["b"] }, { action: "accepted", assetIds: ["b"] },
  ]);
  expect(workspace.mutate).not.toHaveBeenCalled();
});

it("does not expose write actions or other people's sessions to a viewer", () => {
  const snapshot: TeamProjectSnapshot = {
    id: "team", role: "viewer", name: "共享", ownerId: "admin", scopeId: "s", revision: 1, updatedAt: 50, goal: "",
    tasks: [{ id: "r", title: "验收", description: "", acceptance: "", assigneeId: "other", assigneeName: "同事", status: "review", updatedAt: 1, revision: 7 }],
    members: [], decisions: [], assets: [], events: [],
    runs: [{ id: "run", actorId: "other", sessionId: "secret", taskId: "r", modelId: null, expertName: null,
      expertVersion: null, summary: "", status: "completed", updatedAt: 20 }],
  };
  render(<TestPage sharedId="team" selectedTaskId="shared:r" mode="detail" sharedConversationEnabled
    workspace={{ ...workspace, snapshot }} onStartTeamWork={vi.fn()} onOpenTeamExecution={vi.fn()} />);
  for (const name of ["编辑任务", "打开并继续任务", "确认验收", "退回修改", "提交成果", "开始执行"])
    expect(screen.queryByRole("button", { name })).toBeNull();
});

const artifact = (id: string, at: string): TaskArtifact => ({
  id, kind: "write", path: "/" + id, title: id, status: "completed", toolCallId: "write-" + id,
  sessionId: "s", sessionTitle: "汇总", cwd: "/", producedAt: Date.parse(at), updatedAt: Date.parse("2026-01-20"),
});

it("checks the exact preview, archives only new receipts after a return and publishes separately", async () => {
  const earlier = artifact("第一版", "2026-01-10");
  const current = artifact("第二版", "2026-01-20");
  const beforeReview = vi.fn().mockResolvedValue(["b"]);
  const publish = vi.fn();
  const props = { selectedTaskId: "汇总", beforeReview, onPublishOutput: publish, outputs: [earlier, current] };
  useProjectsStore.setState({ projects: [{ ...project, tasks: [task("汇总", {
    sessionId: "s", sourceMessageId: "message:1", returnedAt: "2026-01-15",
    reviewHistory: [{ at: "2026-01-15", action: "returned", assetIds: ["a"] }],
  })] }] });
  useSessionsStore.setState({ independent: [{ sessionId: "s", title: "汇总", cwd: "/", status: "completed", updatedAt: "2026-01-20" }] });
  const page = render(<TestPage {...props} mode="review" reviewOutput={earlier} />);
  expect(screen.queryByRole("button")).toBeNull();
  page.rerender(<TestPage {...props} mode="review" reviewOutput={{ ...current, toolCallId: "stale" }} />);
  expect(screen.queryByRole("button")).toBeNull();
  page.rerender(<TestPage {...props} mode="review" reviewOutput={current} />);
  click("确认验收");
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认验收" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(beforeReview).toHaveBeenCalledWith(expect.objectContaining({ id: "汇总" }), [current], "accepted");
  expect(saved()[0].reviewHistory?.[1]).toMatchObject({ action: "accepted", assetIds: ["b"] });
  expect(publish).not.toHaveBeenCalled();
  click("发布到项目讨论");
  expect(publish).toHaveBeenCalledWith(current, expect.objectContaining({ id: "汇总" }));
});

it("leaves an unconfirmed launch pending and prevents a duplicate execution", async () => {
  let resume!: () => void;
  const start = vi.fn(() => new Promise<undefined>(resolve => { resume = () => resolve(undefined); }));
  useProjectsStore.setState({ projects: [{ ...project, tasks: [task("计划")] }] });
  render(<TestPage selectedTaskId="计划" mode="detail" onRun={start} />);
  click("开始执行");
  expect(button("开始执行")).toBeDisabled();
  click("开始执行");
  expect(start).toHaveBeenCalledTimes(1);
  expect(saved()[0].status).toBe("pending");
  resume();
  expect(await screen.findByRole("alert")).toHaveTextContent("任务尚未启动");
  expect(button("开始执行")).toBeEnabled();
  expect(saved()[0].sessionId).toBeUndefined();
});

function teamSnapshot(): TeamProjectSnapshot {
  useOrgSessionStore.setState({ session: { loggedIn: true, accountId: "account", accountGeneration: 1, serverUrl: "https://example.test",
    user: { id: "me", username: "a", displayName: "A", role: "member", clearance: 0 } } });
  return {
    id: "team", role: "collaborator", name: "共享", ownerId: "admin", scopeId: "scope", revision: 1, updatedAt: 50, goal: "",
    tasks: [{ id: "r", title: "方案", description: "", acceptance: "", assigneeId: "me", assigneeName: "A",
      status: "review", updatedAt: 1, revision: 7, sourceMessageId: "question" }],
    members: [], decisions: [], events: [],
    assets: [{ id: "doc", familyId: "f", title: "材料", version: 2, status: "ready", ftsStatus: "ready",
      byteSize: 5, currentDocumentId: "doc", updatedAt: 20 }],
    runs: [{ id: "run", actorId: "me", sessionId: "s", taskId: "r", modelId: null, expertName: null,
      expertVersion: null, summary: "", status: "completed", updatedAt: 20 }],
  };
}

it("blocks public fallback for team drafts without private review capabilities", () => {
  const snapshot = teamSnapshot();
  const output = artifact("方案", "2026-01-21");
  const publish = vi.fn();
  const toolbar = (state: TeamProjectSnapshot) => <TestPage mode="review" sharedId="team" selectedTaskId="shared:r"
    reviewOutput={output} outputs={[output]} workspace={{ ...workspace, snapshot: state }}
    sharedConversationEnabled onPublishOutput={publish} />;
  const page = render(toolbar(snapshot));
  expect(screen.queryByRole("button", { name: "确认验收" })).toBeNull();
  expect(publish).not.toHaveBeenCalled();
  expect(screen.queryByRole("button",{name:"共享给全体成员评审"})).toBeNull();
  expect(screen.getByText(/尚未开通私密送审/)).toBeVisible();
  expect(publish).not.toHaveBeenCalled();
  page.rerender(toolbar({ ...snapshot, tasks: [{ ...snapshot.tasks[0], assigneeId: "other" }] }));
  expect(screen.queryByRole("button")).toBeNull();
  page.rerender(toolbar({ ...snapshot, role: "viewer" }));
  expect(screen.queryByRole("button")).toBeNull();
});

it("only submits ready shared documents, preserving the request ID across a partial failure", async () => {
  const snapshot = teamSnapshot();
  snapshot.tasks[0].status = "pending";
  snapshot.runs = [];
  workspace.mutate.mockResolvedValueOnce({ id: "sent" }).mockRejectedValueOnce(new Error("断线"))
    .mockResolvedValueOnce({ id: "sent" }).mockResolvedValueOnce({ id: "r", revision: 8 });
  render(<TestPage mode="detail" sharedId="team" selectedTaskId="shared:r" sharedConversationEnabled
    workspace={{ ...workspace, snapshot }} />);
  click("提交成果");
  expect(screen.queryByText("数据.md")).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "交付文件" }), { target: { value: "doc" } });
  click("发送并提交验收");
  expect(await screen.findByRole("alert")).toHaveTextContent("验收状态未确认");
  expect(workspace.mutate).toHaveBeenNthCalledWith(1, "sendConversationMessage",
    expect.objectContaining({ replyTo: "question", attachmentIds: ["doc"], references: [{ kind: "task", id: "r", title: "方案" }] }));
  expect(workspace.mutate).toHaveBeenNthCalledWith(2, "updateTask", { expectedRevision: 7, status: "review" }, "r");
  click("发送并提交验收");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(workspace.mutate.mock.calls[2][1].clientRequestId).toBe(workspace.mutate.mock.calls[0][1].clientRequestId);
});

it.each([false, true])("drops a stale manual delivery after remote rework and checks the new input (updated-only response: %s)", async updatedOnly => {
  const snapshot = teamSnapshot();
  const originShared = { account: "account", projectId: "team" };
  const mapped = (id: string) => ({ originShared, sharedTasks: { account: { projectId: "team", taskId: id } } });
  useProjectsStore.setState({ projects: [{ ...project, tasks: [
    task("提交", mapped("r")), task("汇总", { ...mapped("next"), dependencyIds: ["提交"] }),
  ] }] });
  const state = (status: TeamProjectSnapshot["tasks"][number]["status"], revision: number): TeamProjectSnapshot => ({
    ...snapshot,
    tasks: [{ ...snapshot.tasks[0], status, revision }, { ...snapshot.tasks[0], id: "next", status: "pending" }],
    runs: revision >= 11 ? snapshot.runs : [],
    assets: [...snapshot.assets, { ...snapshot.assets[0], id: "another", familyId: "second", currentDocumentId: "another", title: "改后材料" }],
  });
  const output = artifact("新版", "2026-01-21");
  const publish = vi.fn();
  const panel = (current: TeamProjectSnapshot) => <TestPage mode="detail" sharedId="team" selectedTaskId="提交"
    sharedConversationEnabled onPublishOutput={publish} outputs={[output]} workspace={{ ...workspace, snapshot: current }} />;
  const rows = (current: TeamProjectSnapshot) => projectTaskRows(useProjectsStore.getState().projects[0], current, "account", {}, "me");
  const inputs = (current: TeamProjectSnapshot) => {
    const tasks = rows(current);
    return taskInputs(tasks[1], tasks, useProjectsStore.getState().projects[0]);
  };
  workspace.mutate.mockResolvedValueOnce({ id: "sent" }).mockResolvedValueOnce(updatedOnly ? { updated: true } : state("review", 8));
  const page = render(panel(state("pending", 7)));
  click("提交成果");
  fireEvent.change(screen.getByRole("combobox", { name: "交付文件" }), { target: { value: "doc" } });
  click("发送并提交验收");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(saved()[0].deliveryReceipt).toEqual({ taskId: "r", revision: 8, status: "review" });
  expect(rows(state("review", 8))[0].local?.delivery?.id).toBe("doc");
  expect(inputs(state("accepted", 9))).toMatchObject([{ id: "doc" }]);
  expect(rows(state("blocked", 9))[0].local?.delivery).toBeUndefined();

  // The submitting device can miss the entire return and restart sequence while offline.
  page.rerender(panel(state("review", 11)));
  expect(screen.queryByText(/交付文件 · 材料/)).toBeNull();
  expect(screen.queryByRole("button",{name:"共享给全体成员评审"})).toBeNull();
  expect(screen.getByText(/尚未开通私密送审/)).toBeVisible();
  expect(publish).not.toHaveBeenCalled();
  const approved = state("accepted", 12);
  expect(() => inputs(approved)).toThrow("尚无可核对的交付文件");
  expect(saved()[0].delivery?.id).toBe("doc");
  page.rerender(panel(approved));
  click("核对交付文件");
  fireEvent.change(screen.getByRole("combobox", { name: "交付文件" }), { target: { value: "another" } });
  click("关联文件");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(saved()[0].deliveryReceipt).toEqual({ taskId: "r", revision: 12, status: "accepted" });
  expect(inputs(approved)).toMatchObject([{ id: "another" }]);
  expect(() => inputs(state("accepted", 13))).toThrow("尚无可核对的交付文件");
  expect(workspace.mutate).toHaveBeenCalledTimes(2);
});
