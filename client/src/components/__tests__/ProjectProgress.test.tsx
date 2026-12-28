import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { projectTaskRows } from "@/lib/project-tasks";
import type { TeamProjectSnapshot, TeamTask } from "@/lib/team-project-client";
import type { SessionSummary } from "@/lib/types";
import type { ProjectMeta } from "@/stores/projects-store";
import { ProjectProgress } from "../ProjectProgress";

const project: ProjectMeta = {
  id: "local", name: "产品交付", createdAt: "2026-12-01", assets: [], plans: [],
  tasks: [], members: [], experts: [], connectors: [], skills: [],
  conversations: [{ sessionId: "private", title: "个人会话", createdAt: "2026-12-01" }],
};
const task: TeamTask = {
  id: "one", title: "准备数据", assigneeId: "me", assigneeName: "小林", status: "pending",
  revision: 1, description: "", acceptance: "", updatedAt: Date.now(),
};
const team: TeamProjectSnapshot = {
  id: "team", goal: "验收准备", name: "交付", scopeId: "org", ownerId: "me", revision: 1, updatedAt: Date.now(),
  role: "admin", members: [], events: [], tasks: [], decisions: [], assets: [], reviewDocuments: true, taskDependencies: true,
};
const actions = {
  onOpenTask: vi.fn(), onCreate: vi.fn(), onTasks: vi.fn(), onReport: vi.fn(), onCoordinate: vi.fn(),
};
const workspace = { key: "org", error: "", loading: false, refresh: vi.fn(), mutate: vi.fn() };
function progress(snapshot: TeamProjectSnapshot | null, local = project, summaries: SessionSummary[] = []) {
  return <ProjectProgress {...actions} actorId="me" project={local} sharedId={snapshot?.id}
    sessions={new Map(summaries.map(s => [s.sessionId, s]))} workspace={{ ...workspace, snapshot }}
    rows={projectTaskRows(local, snapshot, "org", {}, "me", snapshot?.id, summaries)} />;
}
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

it("只统计可见共享任务，分清执行结束、提交审核、验收与发布", () => {
  const snapshot: TeamProjectSnapshot = { ...team, tasks: [
    { ...task, status: "review", assignmentId: "batch" },
    { ...task, id: "two", title: "审核样本", status: "review", assignmentId: "batch", reviewerId: "me",
      deliveryStatus: "submitted", delivery: { id: "doc", version: 2, title: "私密审核稿.xlsx", status: "submitted",
        submitterId: "member", reviewerId: "me", byteSize: 82, submittedAt: Date.now(), note: "不公开的意见" } },
    { ...task, id: "three", title: "其它成员审核", status: "review", assignmentId: "batch",
      reviewerId: "other", deliveryStatus: "submitted" },
    { ...task, id: "four", title: "材料清单", status: "accepted", deliveryStatus: "accepted" },
    { ...task, id: "five", title: "接口说明", status: "accepted", deliveryStatus: "published" },
  ] };
  const local: ProjectMeta = { ...project,
    conversations: [...project.conversations, { sessionId: "draft", title: "我的项目会话", createdAt: "2026-12-01",
      originShared: { account: "org", projectId: "team" } }],
    tasks: [{ id: "local-copy", title: "已送审的个人原稿", source: "manual", scope: "personal",
      sharedTasks: { org: { projectId: "team", taskId: "two" } }, status: "completed" }],
  };
  render(progress(snapshot, local));
  expect(screen.getByText("2 / 5 项已验收")).toBeVisible();
  const indicator = screen.getByRole("progressbar", { name: "任务验收进度" });
  expect(indicator).toHaveAttribute("aria-valuenow", "2");
  expect(indicator).toHaveAttribute("aria-valuemax", "5");
  expect(screen.queryByText(/个人会话|我的项目会话|个人原稿/)).toBeNull();
  expect(screen.getByRole("region", { name: "待我处理" })).toHaveTextContent("待提交成果");
  const review = within(screen.getByRole("region", { name: "待验收" }));
  expect(review.getByRole("button", { name: /^其它成员审核/ })).not.toHaveTextContent("待我验收");
  const target = review.getByRole("button", { name: /^审核样本/ });
  expect(target).toHaveTextContent("待我验收");
  expect(target).toHaveTextContent("私密审核稿.xlsx · V2");
  fireEvent.click(target);
  expect(actions.onOpenTask).toHaveBeenCalledWith("local-copy");
  fireEvent.click(screen.getByRole("button", { name: "用 Echo 整理周报" }));
  const prompt = actions.onReport.mock.calls[0][0];
  expect(prompt).toContain("审核样本");
  expect(prompt).not.toMatch(/个人会话|我的项目会话|个人原稿|私密审核稿|不公开的意见/);
});

it("按本机日期提示逾期和临期，优先展示阻塞且不重复列出同一个任务", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 31, 23, 30));
  render(progress({ ...team, tasks: [
    { ...task, status: "blocked", dependencyIssue: "缺少样本", dueAt: "2026-12-31" },
    { ...task, id: "two", title: "明日提交", dueAt: "2027-01-01" },
    { ...task, id: "three", title: "昨天到期", dueAt: "2026-12-30" },
    { ...task, id: "four", title: "下步计划", status: "in_progress", dueAt: "2027-01-02" },
    { ...task, id: "five", title: "已提交", status: "accepted", dueAt: "2026-12-30" },
  ] }));
  const coordination = screen.getByRole("region", { name: "需要协调" });
  expect(coordination).toHaveTextContent("今天截止");
  expect(coordination).toHaveTextContent("缺少样本");
  const deadlines = within(screen.getByRole("region", { name: "逾期与临期" })).getAllByRole("button");
  expect(deadlines).toHaveLength(2);
  expect(deadlines[0]).toHaveTextContent("已逾期");
  expect(deadlines[1]).toHaveTextContent("明天截止");
  expect(screen.getByRole("region", { name: "其他任务" })).toHaveTextContent("下步计划");
  expect(screen.getByRole("region", { name: "已验收" })).not.toHaveTextContent("已逾期");
  fireEvent.click(within(coordination).getByRole("button", { name: /在项目对话中协调/ }));
  expect(actions.onCoordinate).toHaveBeenCalledWith(expect.objectContaining({ id: "shared:one" }));
});

it("本机进展忽略已归档会话，执行成功仍需验收，保留任务管理和创建入口", () => {
  render(progress(null, { ...project, tasks: [
    { id: "accepted", title: "发布清单", status: "completed", source: "manual", scope: "personal" },
    { id: "archived", title: "已归档", status: "completed", source: "manual", scope: "personal", sessionArchived: true },
  ] }, [{ sessionId: "private", title: "个人会话", cwd: "/local", status: "completed" }]));
  expect(screen.getByText("1 / 2 项已验收")).toBeVisible();
  expect(screen.getByRole("region", { name: "待验收" })).toHaveTextContent("个人会话");
  expect(screen.queryByText("已归档")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
  fireEvent.click(screen.getByRole("button", { name: "全部任务" }));
  expect(actions.onCreate).toHaveBeenCalledOnce();
  expect(actions.onTasks).toHaveBeenCalledOnce();
});

it("查看者只能查看进展，连接丢失时不以本机记录冒充团队数据", () => {
  const view = render(progress({ ...team, role: "viewer", tasks: [{ ...task, status: "blocked" }] }));
  expect(screen.queryByRole("button", { name: /新建任务|周报|协调/ })).toBeNull();
  expect(screen.getByRole("button", { name: "全部任务" })).toBeVisible();
  view.rerender(<ProjectProgress {...actions} sharedId="team" project={project} sessions={new Map()}
    rows={projectTaskRows(project, null, "org")} workspace={{ ...workspace, snapshot: null, error: "无法连接" }} />);
  expect(screen.queryByText(/个人会话|准备数据/)).toBeNull();
  expect(screen.queryByRole("progressbar")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "刷新项目" }));
  expect(workspace.refresh).toHaveBeenCalledOnce();
});

it("非指定审核人只看流转状态，不能从任务摘要得知私密稿文件名", () => {
  render(progress({ ...team, tasks: [{ ...task, status: "review", assigneeId: "other", reviewerId: "reviewer",
    delivery: { id: "delivery", title: "项目机密.xls", version: 1, status: "submitted", submitterId: "other",
      reviewerId: "reviewer", submittedAt: Date.now(), byteSize: 120 } }] }));
  expect(screen.getByRole("region", { name: "待验收" })).toHaveTextContent("准备数据");
  expect(screen.queryByText(/项目机密|待我验收/)).toBeNull();
});

it("阻塞仅展示当前执行人的失败原因，旧负责人的晚到结果不会改变现有验收状态", () => {
  const failed = {
    id: "run", taskId: task.id, sessionId: "s", actorId: "me", summary: "文件缺失", updatedAt: Date.now(),
    status: "failed" as const, modelId: null, expertName: null, expertVersion: null,
  };
  const snapshot: TeamProjectSnapshot = { ...team, tasks: [{ ...task, status: "blocked" }], runs: [failed] };
  const page = render(progress(snapshot));
  expect(screen.getByRole("region", { name: "需要协调" })).toHaveTextContent("执行失败");
  expect(screen.getByText("文件缺失")).toBeVisible();
  page.rerender(progress({ ...snapshot, tasks: [{ ...task, status: "accepted", assigneeId: "other" }] }));
  expect(screen.queryByText("文件缺失")).toBeNull();
  expect(screen.getByText("1 / 1 项已验收")).toBeVisible();
});
