import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ProjectResourcePreview } from "../ProjectResourcePreview";
import { ProjectTasks, type ProjectTasksProps } from "../ProjectTasks";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { useSessionsStore } from "@/stores/sessions-store";
import { useOrgSessionStore } from "@/stores/org-session-store";
import type { ProjectDelivery, TeamProjectSnapshot, TeamTask } from "@/lib/team-project-client";

const api = vi.hoisted(() => ({
  invoke:vi.fn(), read: vi.fn(), save: vi.fn(), upload: vi.fn(), pick: vi.fn(), mutate: vi.fn(), refresh: vi.fn(), discussion: vi.fn(), asset: vi.fn(),
}));
vi.mock("@tauri-apps/api/core",async original=>({...await original<object>(), invoke:api.invoke}));
vi.mock("@/lib/team-project-client", async original => ({
  ...await original<typeof import("@/lib/team-project-client")>(),
  teamReadDelivery: api.read, teamSaveDelivery: api.save, teamSubmitDelivery: api.upload,
  projectCollaborationCapabilities: vi.fn().mockResolvedValue({ taskIdentity: true, assignmentBatches: true }),
}));
vi.mock("@/lib/agent-client", () => ({ projectsSave: vi.fn().mockResolvedValue(undefined), filesystemPickFiles: api.pick }));
vi.mock("../FilePreview", () => ({ FilePreview: ({ content }: { content: string }) => <p>{content}</p> }));

const project: ProjectMeta = {
  id: "p", name: "研发", createdAt: "2026-02-01", experts: [], conversations: [], tasks: [],
  plans: [], skills: [], assets: [], members: [], connectors: [],
};
const file: ProjectDelivery = {
  id: "v2", title: "新方案.txt", version: 2, status: "submitted", byteSize: 5, submitterId: "owner",
  reviewerId: "reviewer", submittedAt: 30,
};
const task: TeamTask = {
  id: "task", title: "整理方案", acceptance: "", description: "", assigneeId: "owner", assigneeName: "小林",
  reviewerId: "reviewer", status: "review", updatedAt: 10, revision: 5, sourceMessageId: "source",
};
const snapshot: TeamProjectSnapshot = {
  id: "team", goal: "", name: "研发", role: "collaborator", scopeId: "x", ownerId: "admin", revision: 12,
  reviewDocuments: true, taskDependencies: true, assignmentBatches: true, tasks: [task], events: [], updatedAt: 2, decisions: [],
  members: ["owner", "reviewer"].map((userId, index) => ({ userId, displayName: ["小林", "小王"][index], username: userId, role: "collaborator", status: "active" })),
  assets: [{ id: "new", title: "需求", familyId: "f", version: 2, currentDocumentId: "new", updatedAt: 1, byteSize: 1, ftsStatus: "ready", status: "ready" }],
};
function signIn(id: string) {
  useOrgSessionStore.setState({ session: { loggedIn: true, accountId: "account", accountGeneration: 1, serverUrl: "https://example.test",
    user: { id, displayName: id, username: id, role: "member", clearance: 0 } }, boundaryRevision: 1 });
}
function panel(state: TeamProjectSnapshot, props: Partial<ProjectTasksProps> = {}) {
  return <ProjectTasks mode="detail" selectedTaskId="shared:task" project={project} sharedId="team" account="account"
    models={[]} workspace={{ key: "team", snapshot: state, mutate: api.mutate, refresh: api.refresh, error: "", loading: false }}
    onOpenSourceMessage={api.discussion} onOpenAsset={api.asset} sharedConversationEnabled {...props} />;
}
function versioned(current: ProjectDelivery, revision = 5): TeamProjectSnapshot {
  const previous: ProjectDelivery = { ...file, id: "v1", title: "旧方案.txt", version: 1, status: "returned", reviewNote: "需补充成本" };
  return { ...snapshot, tasks: [{ ...task, delivery: current, deliveries: [current, previous], deliveryStatus: current.status, revision,
    status: current.status === "submitted" ? "review" : current.status === "returned" ? "blocked" : "accepted" }] };
}
function click(name: string | RegExp) { fireEvent.click(screen.getByRole("button", { name })); }
function confirm(name: string) { fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name })); }
function closed() { return waitFor(() => expect(screen.queryByRole("dialog")).toBeNull()); }
beforeEach(() => {
  vi.clearAllMocks();
  api.mutate.mockReset();
  api.upload.mockReset();
  useProjectsStore.setState({ projects: [structuredClone(project)], persistError: null });
  useSessionsStore.setState({ independent: [], drafts: {} });
  signIn("owner");
});

it("requires explicit confirmation before a restricted upload and never falls back to public chat", async () => {
  api.pick.mockResolvedValueOnce(["/private/新方案.txt"]);
  api.upload.mockResolvedValueOnce({ delivery: file, revision: 6 });
  render(panel(snapshot));
  click("提交本机文件");
  const modal = await screen.findByRole("dialog");
  expect(modal).toHaveTextContent("新方案.txt");
  expect(modal).toHaveTextContent("小王");
  expect(api.upload).not.toHaveBeenCalled();
  confirm("上传并提交审核");
  await closed();
  expect(api.upload).toHaveBeenCalledWith("team", "task", "/private/新方案.txt", expect.objectContaining({
    expectedRevision: 5, clientRequestId: expect.any(String),
  }), expect.anything());
  expect(api.mutate).not.toHaveBeenCalled();
  expect(api.refresh).toHaveBeenCalled();
  expect(useProjectsStore.getState().projects[0].assets).toEqual([]);
});

it("requires the assigned reviewer, previews only the selected version and preserves retry identity", async () => {
  signIn("reviewer");
  api.read.mockResolvedValue(new TextEncoder().encode("hello"));
  api.save.mockResolvedValueOnce("/chosen/新方案.txt");
  api.mutate.mockRejectedValueOnce(new Error("网络断开")).mockResolvedValueOnce({ revision: 6, delivery: { ...file, status: "returned" } });
  const page = render(panel(versioned(file)));
  fireEvent.click(screen.getByText(/历史版本/));
  click(/旧方案.txt/);
  expect(await screen.findByText("hello")).toBeVisible();
  expect(api.read).toHaveBeenCalledWith("team", "task", "v1", expect.anything());
  expect(screen.queryByRole("button", { name: "确认验收" })).toBeNull();
  click("返回任务详情");
  click(/新方案.txt/);
  expect(await screen.findByText("hello")).toBeVisible();
  click("下载");
  expect(api.save).toHaveBeenCalledWith("team", "task", "v2", "新方案.txt", expect.anything());
  click("退回修改");
  fireEvent.change(screen.getByRole("textbox", { name: "退回原因" }), { target: { value: "补充数据" } });
  confirm("退回任务");
  expect(await screen.findByRole("alert")).toHaveTextContent("网络断开");
  confirm("退回任务");
  await closed();
  expect(api.mutate).toHaveBeenCalledWith("reviewDelivery", expect.objectContaining({
    deliveryId: "v2", expectedRevision: 5, decision: "returned", note: "补充数据",
  }), "task");
  expect(api.mutate.mock.calls[0][1].clientRequestId).toBe(api.mutate.mock.calls[1][1].clientRequestId);
  page.rerender(panel({ ...snapshot, tasks: [{ ...task, deliveryStatus: "returned" }] }));
  expect(screen.queryByText("hello")).toBeNull();
  expect(screen.queryByText(/新方案.txt/)).toBeNull();
});

it("confirms publication separately and opens the exact published discussion or file on request", async () => {
  signIn("reviewer");
  const accepted: ProjectDelivery = { ...file, status: "accepted", reviewedAt: 3 };
  api.mutate.mockResolvedValueOnce({ delivery: accepted, revision: 6 }).mockResolvedValueOnce({
    delivery: { ...accepted, status: "published", documentId: "doc" }, revision: 7,
  });
  const page = render(panel(versioned(file)));
  click("确认验收");
  confirm("确认验收");
  await closed();
  expect(api.mutate).toHaveBeenCalledTimes(1);
  expect(api.mutate).toHaveBeenCalledWith("reviewDelivery", expect.objectContaining({ decision: "accepted", deliveryId: "v2" }), "task");
  page.rerender(panel(versioned(accepted, 6)));
  click("发布到项目讨论");
  expect(screen.getByRole("dialog")).toHaveTextContent("全部项目成员均可查看");
  expect(api.mutate).toHaveBeenCalledTimes(1);
  confirm("发布成果");
  await closed();
  expect(api.mutate).toHaveBeenCalledWith("publishDelivery", expect.objectContaining({ expectedRevision: 6, deliveryId: "v2" }), "task");
  page.rerender(panel(versioned({ ...accepted, status: "published", documentId: "doc", messageId: "announcement" }, 7)));
  expect(api.discussion).not.toHaveBeenCalled();
  click("查看发布讨论");
  expect(api.discussion).toHaveBeenCalledWith("announcement", true);
  click("打开项目文件");
  expect(api.asset).toHaveBeenCalledWith("doc", true);
});

it("hides restricted actions from unrelated admins and handles a stale review without sending", async () => {
  signIn("admin");
  const page = render(panel({ ...snapshot, role: "admin", tasks: [{ ...task, deliveryStatus: "submitted" }] }));
  for (const name of ["确认验收", "退回修改", "提交本机文件", "发布到项目讨论"]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
  expect(api.read).not.toHaveBeenCalled();
  page.unmount();
  signIn("reviewer");
  const next = render(panel(versioned(file)));
  click("确认验收");
  next.rerender(panel(versioned(file, 7)));
  confirm("确认验收");
  expect(await screen.findByRole("alert")).toHaveTextContent("已变化");
  expect(api.mutate).not.toHaveBeenCalled();
});

it("updates prerequisites and replaces the exact stale document version on a blocked task", async () => {
  const prior = { ...task, id: "prior", title: "先期资料", status: "accepted" as const };
  const pending = { ...task, status: "blocked" as const, dependencyIds: ["prior"], inputResources: [{ id: "old", title: "需求", version: 1 }] };
  api.mutate.mockResolvedValueOnce({ updated: true });
  render(panel({ ...snapshot, tasks: [prior, pending] }));
  click("调整前置任务和资料");
  const modal = within(screen.getByRole("dialog"));
  expect(modal.getByRole("checkbox", { name: "先期资料" })).toBeChecked();
  fireEvent.click(modal.getByRole("checkbox", { name: /需求 · V1/ }));
  fireEvent.click(modal.getByRole("checkbox", { name: /需求 · V2/ }));
  confirm("保存更改");
  await closed();
  expect(api.mutate).toHaveBeenCalledWith("updateTaskDependencies", {
    expectedRevision: 5, dependencyIds: ["prior"], inputResources: [{ id: "new", title: "需求", version: 2 }],
  }, "task");
});

it("persists structured fields on a single sourced assignment and keeps the original revision", async () => {
  const source = { id: "message", revision: 4, sequence: 8, createdAt: 5, text: "整理调研", author: { kind: "human" as const, id: "owner", name: "小林" },
    attachments: [{ id: "new", title: "需求", version: 2 }] };
  api.mutate.mockResolvedValueOnce({ id: "batch", tasks: [{ itemId: "1", id: "new-task" }] });
  render(panel(snapshot, { mode: "create", selectedTaskId: undefined, createFromMessage: { shared: true, message: source }, sourceMessages: [source] }));
  const modal = within(screen.getByRole("dialog"));
  fireEvent.change(modal.getByRole("combobox", { name: "审核人" }), { target: { value: "reviewer" } });
  const prerequisites = modal.getByText("前置任务");
  fireEvent.click(prerequisites);
  fireEvent.click(within(prerequisites.parentElement!).getByRole("checkbox", { name: "整理方案" }));
  confirm("创建任务");
  await closed();
  expect(api.mutate).toHaveBeenCalledWith("createAssignments", expect.objectContaining({
    mode: "single", sources: [{ id: "message", revision: 4 }], clientRequestId: expect.any(String),
    tasks: [expect.objectContaining({ reviewerId: "reviewer", dependencyIds: ["task"], sourceMessageIds: ["message"],
      inputResources: [{ id: "new", title: "需求", version: 2 }] })],
  }));
});

it("recognizes the legacy updated-only task transfer response", async () => {
  api.mutate.mockResolvedValueOnce({ updated: true });
  render(panel({ ...snapshot, role: "admin", reviewDocuments: false, tasks: [{ ...task, status: "pending" }] }));
  click("转交任务");
  fireEvent.change(screen.getByRole("combobox", { name: "负责人" }), { target: { value: "reviewer" } });
  confirm("确认分工");
  await closed();
  expect(api.mutate).toHaveBeenCalledWith("updateTask", { assigneeId: "reviewer", expectedRevision: 5 }, "task");
});

it("allows administrators to complete an unassigned legacy review after upgrade but not a new review without a delivery", async () => {
  const legacy = { ...task, reviewerId: undefined, assigneeId: null, assigneeName: null };
  api.mutate.mockResolvedValueOnce({ updated: true });
  const page = render(panel({ ...snapshot, role: "admin", tasks: [legacy] }));
  expect(screen.getByRole("button", { name: "退回修改" })).toBeVisible();
  click("确认验收");
  confirm("确认验收");
  await closed();
  expect(api.mutate).toHaveBeenCalledWith("updateTask", { status: "accepted", expectedRevision: 5 }, "task");
  page.rerender(panel({ ...snapshot, role: "admin", tasks: [{ ...legacy, assignmentId: "new" }] }));
  expect(screen.queryByRole("button", { name: "确认验收" })).toBeNull();
  expect(screen.queryByRole("button", { name: "退回修改" })).toBeNull();
});

it("blocks takeover, transfer, input edits and upload while a grant or an execution claim is active", async () => {
  const pending = { ...task, status: "pending" as const, assignmentId: "new" };
  const team = { ...snapshot, role: "admin" as const, tasks: [pending] };
  const page = render(panel(team));
  click("转交任务");
  fireEvent.change(screen.getByRole("combobox", { name: "负责人" }), { target: { value: "reviewer" } });
  page.rerender(panel({ ...team, tasks: [{ ...pending, executionBusy: true }] }));
  confirm("确认分工");
  expect(await screen.findByRole("alert")).toHaveTextContent("执行权已占用");
  expect(api.mutate).not.toHaveBeenCalled();
  page.unmount();
  const grant = { id: "g", deviceId: "device", revision: 1, expiresAt: Date.now() + 60000 };
  const next = render(panel({ ...team, tasks: [{ ...pending, executionGrant: grant, dependencyIssue: "请更新失效的资料" }] }));
  expect(screen.getByText(/已授权自动执行/)).toBeVisible();
  expect(screen.getByText("请更新失效的资料")).toBeVisible();
  for (const name of ["开始执行", "转交任务", "调整前置任务和资料", "提交本机文件"]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
  next.rerender(panel({ ...team, tasks: [{ ...pending, executionBusy: true }] }));
  expect(screen.getByText(/执行权已占用/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "开始执行" })).toBeNull();
});

it("仅确认送审发送预览版本，重复点击与回执丢失后重试共用请求号", async()=>{
  const output={id:"f",path:"方案.docx",cwd:"/job",kind:"edit",sessionId:"s",sessionTitle:"方案",
    title:"write",toolCallId:"tool",status:"completed",verifiedOutput:true,updatedAt:30} as const;
  const state:TeamProjectSnapshot={...snapshot,runs:[{id:"run",taskId:"task",actorId:"owner",sessionId:"s",
    status:"completed",summary:"",updatedAt:35,modelId:null,expertName:null,expertVersion:null}]};
  const props={mode:"review" as const,reviewOutput:output,outputs:[output]};
  const page=render(panel(state,props));
  expect(screen.queryByText("确认送审")).toBeNull();
  const verifiedOutput={absolute:"/job/方案.docx",revision:"a".repeat(64)};
  page.rerender(panel(state,{...props,verifiedOutput}));
  expect(screen.getByText("提交给小王")).toBeVisible();
  expect(api.upload).not.toHaveBeenCalled();
  api.upload.mockRejectedValueOnce(new Error("文件已变化")).mockResolvedValueOnce({delivery:file,revision:6});
  const send=screen.getByRole("button",{name:"确认送审"});
  fireEvent.click(send);fireEvent.click(send);
  expect(await screen.findByRole("alert")).toHaveTextContent("文件已变化");
  expect(api.upload).toHaveBeenCalledTimes(1);
  fireEvent.click(send);
  await screen.findByText(/已送审/);
  expect(api.upload).toHaveBeenCalledWith("team","task",verifiedOutput.absolute,{
    expectedRevision:5,expectedFileRevision:verifiedOutput.revision,clientRequestId:expect.any(String),
  },expect.anything());
  expect(api.upload.mock.calls[1][3]).toEqual(api.upload.mock.calls[0][3]);
  expect(api.mutate).not.toHaveBeenCalled();
  expect(api.refresh).toHaveBeenCalledOnce();
});

it.each([true,false])("预览前后核对同一授权文件，变更时禁止送审 %s",async changed=>{
  let reads=0;
  api.invoke.mockImplementation(async(command)=>{
    if(command==="path_stat") return {exists:true,kind:"file",absolute:"/job/file.txt"};
    if(command==="projects_review_revision") return (++reads===2 && changed ? "b":"a").repeat(64);
    if(command==="read_text_file") return "样例正文";
    throw new Error(command);
  });
  const output={id:"f",path:"file.txt",cwd:"/job",kind:"edit",sessionId:"s",sessionTitle:"任务",
    title:"write",toolCallId:"tool",status:"completed",verifiedOutput:true,updatedAt:30} as const;
  const show=vi.fn(()=>null);
  render(<ProjectResourcePreview resource={{output}} project={project} onClose={vi.fn()} verifyForReview reviewActions={show}/>);
  if (changed) {
    expect(await screen.findByRole("alert")).toHaveTextContent(/文件在读取期间发生变化/);
    expect(show).not.toHaveBeenCalled();
  } else {
    expect(await screen.findByText("样例正文")).toBeVisible();
    expect(show).toHaveBeenCalledWith({absolute:"/job/file.txt",revision:"a".repeat(64)});
  }
  expect(reads).toBe(2);
  expect(api.upload).not.toHaveBeenCalled();
});
