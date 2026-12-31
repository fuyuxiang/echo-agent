import { beforeEach, it, expect, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { authorizeExecution, localApproval, processExecutionGrant, revokeExecution } from "../project-execution-grants";
import { type TeamTask, type StartTeamWork, type TeamProjectSnapshot } from "../team-project-client";
import { projectFeed } from "../project-workspace-model";
import { taskInputs } from "../project-task-inputs";
import { projectTaskRows, taskIsWaiting } from "../project-tasks";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const project = { id: "local", sharedProjects: { acct: "team" }, tasks: [], conversations: [], assets: [] } as unknown as ProjectMeta;
const doc = { id: "published", version: 2, title: "矩阵.md" };
let snapshot: TeamProjectSnapshot, task: TeamTask, key: string;
let recipient: { ready: boolean; queueAuthority: string; executionRecipient: string };
beforeEach(async () => {
  localStorage.clear();
  recipient = { ready: true, queueAuthority: "runtime-v1", executionRecipient: "route-v1" };
  useProjectsStore.setState({ projects: [project] });
  useOrgSessionStore.setState({ boundaryRevision: 3, session: {
    loggedIn: true, accountId: "acct", user: { id: "a" }, accountGeneration: 2,
  } as NonNullable<ReturnType<typeof useOrgSessionStore.getState>["session"]> });
  task = { id: "brief", title: "汇总", assignmentId: "batch", status: "pending", executor: "echo",
    assigneeId: "a", dependencyIds: ["first"], revision: 1 } as TeamTask;
  snapshot = { id: "team", role: "admin", executionLeases: true, reviewDocuments: true, taskDependencies: true,
    members: [], assets: [], tasks: [{ id: "first", title: "矩阵", status: "accepted", assignmentId: "batch" }, task] } as unknown as TeamProjectSnapshot;
  vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
    if (_cmd === "agent_auth_status") {
      expect(args).toMatchObject({ execution: { grantId: expect.any(String), modelId: "model-A" } });
      return { ...recipient };
    }
    const { action, body } = args as {action: string; body: Record<string,string>};
    if (action === "snapshot") return snapshot;
    if (action === "grantExecution") {
      key = body.clientRequestId;
      return task.executionGrant = { id: key, deviceId: body.deviceId, expiresAt: Date.now() + 3600000, revision: 1 };
    }
    if (action === "revokeExecution") return { revoked: true };
    throw new Error("unexpected call");
  });
  await authorizeExecution("team", "local", task, "model-A");
});
it.each(["legacy", "provider", "preflight"])("holds a stale local approval without authorizing the replacement recipient (%s)", async reason => {
  snapshot.tasks[0].publishedDocument = doc;
  if (reason === "legacy") {
    const approval = localApproval(key)!;
    delete approval.recipientProof;
    localStorage.setItem("echo.project.execution.v1:" + key, JSON.stringify(approval));
  }
  if (reason === "provider") recipient.executionRecipient = "other-account-same-id";
  const submit = vi.fn();
  const start = vi.fn<StartTeamWork>(async (_project, _task, _model, capability) => {
    recipient.executionRecipient = "new-route";
    await capability!.autoGrant!.verifyRecipient();
    submit();
    return "unreachable";
  });
  await expect(processExecutionGrant(key, start)).rejects.toThrow("模型连接");
  expect(start).toHaveBeenCalledTimes(reason === "preflight" ? 1 : 0);
  expect(localApproval(key)).toMatchObject({ failed: true, recipientChanged: true });
  recipient.executionRecipient = "route-v1";
  await processExecutionGrant(key, start);
  expect(submit).not.toHaveBeenCalled();
});
it("restores only the same account and connection, using a fresh runtime authority after restart", async () => {
  snapshot.tasks[0].publishedDocument = doc;
  const session = useOrgSessionStore.getState().session!;
  const start = vi.fn<StartTeamWork>().mockResolvedValue("session");
  expect(JSON.stringify(localApproval(key))).not.toContain("runtime-v1");
  recipient.queueAuthority = "runtime-v2";
  useOrgSessionStore.setState({ session: { ...session, accountId: "different" }, boundaryRevision: 4 });
  await processExecutionGrant(key, start);
  expect(start).not.toHaveBeenCalled();
  useOrgSessionStore.setState({ session: { ...session, accountGeneration: 8 }, boundaryRevision: 5 });
  recipient.ready = false;
  await processExecutionGrant(key, start);
  expect(start).not.toHaveBeenCalled();
  recipient.ready = true;
  await processExecutionGrant(key, start);
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][3]?.autoGrant?.recipient).toEqual({modelId:"model-A",authority:"runtime-v2",boundary:5});
});
it("maps dependencies on another device and only admits the exact published version", async () => {
  const start = vi.fn<StartTeamWork>().mockResolvedValue("session");
  await processExecutionGrant(key, start);
  expect(start).not.toHaveBeenCalled();
  snapshot.tasks[0].publishedDocument = doc;
  const rows = projectTaskRows(project, snapshot, "acct");
  expect(rows[1].local?.dependencyIds).toEqual([rows[0].id]);
  expect(taskIsWaiting(rows[1])).toBe(false);
  expect(taskInputs(rows[1], rows, project)).toEqual([doc]);
  task.dependencyIssue = "版本失效";
  await processExecutionGrant(key, start);
  expect(start).not.toHaveBeenCalled();
  delete task.dependencyIssue;
  await Promise.all([processExecutionGrant(key, start), processExecutionGrant(key, start)]);
  expect(start).toHaveBeenCalledTimes(1);
  expect(start.mock.calls[0][2]).toBe("model-A");
  expect(start.mock.calls[0][3]).toMatchObject({ autoGrant: {id:key}, options: { expectedPermissionMode:"ask", cwd:null } });
  expect(localApproval(key)).toBeUndefined();
  expect(project.tasks).toEqual([]);
});
it("never adopts server-only grants, cancelled approvals or changed tasks", async () => {
  snapshot.tasks[0].publishedDocument = doc;
  const start = vi.fn<StartTeamWork>();
  await revokeExecution("team", "brief", key);
  await processExecutionGrant(key, start);
  await authorizeExecution("team", "local", task, "model-A");
  task.revision++;
  await processExecutionGrant(key, start);
  expect(start).not.toHaveBeenCalled();
  expect(localApproval(key)).toBeUndefined();
});

it("pins only group file identifiers and blocks a changed, missing or unsupported manifest on reconnect", async () => {
  snapshot.tasks[0].publishedDocument = doc;
  snapshot.projectTaskChatFiles = true;
  const ref = {messageId:"message",revision:4,fileId:"report"};
  const file = {...ref, name:"未发布版本.txt",size:54,mime:"text/plain"};
  const start = vi.fn<StartTeamWork>().mockResolvedValue("session");
  for (const invalid of ["changed","removed","unsupported"]) {
    task.chatFileInputs = [file];
    await authorizeExecution("team","local",task,"model-A");
    expect(vi.mocked(invoke).mock.lastCall?.[1]).toMatchObject({action:"grantExecution",body:{chatFileInputs:[ref]}});
    expect(JSON.stringify(localApproval(key))).not.toContain(file.name);
    if (invalid === "changed") task.chatFileInputs = [{...file,revision:5}];
    if (invalid === "removed") delete task.chatFileInputs;
    if (invalid === "unsupported") delete snapshot.projectTaskChatFiles;
    await processExecutionGrant(key,start);
    expect(start).not.toHaveBeenCalled();
    expect(localApproval(key)).toBeUndefined();
  }
  snapshot.projectTaskChatFiles = true;
  task.chatFileInputs = [file];
  await authorizeExecution("team","local",task,"model-A");
  await Promise.all([processExecutionGrant(key,start), processExecutionGrant(key,start)]);
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][1].chatFileInputs).toEqual([file]);
});
it("rechecks account boundaries before claim and never repeats uncertain starts", async () => {
  snapshot.tasks[0].publishedDocument = doc;
  const start = vi.fn<StartTeamWork>(async (_project, _task, _model, capability) => {
    useOrgSessionStore.setState({boundaryRevision:4});
    capability!.autoGrant!.assertCurrent();
    return "unexpected";
  });
  await expect(processExecutionGrant(key, start)).rejects.toThrow(/组织身份/);
  expect(localApproval(key)?.failed).toBe(true);
  await processExecutionGrant(key, start);
  expect(start).toHaveBeenCalledTimes(1);
});
it("离线时保留有效授权，恢复后重新核对群文件和有效期，只执行一次", async () => {
  snapshot.tasks[0].publishedDocument = doc;
  snapshot.projectTaskChatFiles = true;
  task.chatFileInputs = [{messageId:"m",revision:2,fileId:"f",name:"报告.md",mime:"text/markdown",size:10}];
  const start = vi.fn<StartTeamWork>().mockResolvedValue("session");
  for (const expires of [true, false]) {
    await authorizeExecution("team","local",task,"model-A");
    vi.mocked(invoke).mockRejectedValueOnce(new Error("离线"));
    await processExecutionGrant(key,start);
    expect(localApproval(key)?.id).toBe(key);
    expect(start).not.toHaveBeenCalled();
    if (expires) task.executionGrant!.expiresAt = Date.now()-1;
    await Promise.all([processExecutionGrant(key,start), processExecutionGrant(key,start)]);
    expect(localApproval(key)).toBeUndefined();
    expect(start).toHaveBeenCalledTimes(expires ? 0 : 1);
  }
});
it("does not launch after a local project was unlinked", async () => {
  snapshot.tasks[0].publishedDocument = doc;
  useProjectsStore.setState({projects:[]});
  const start = vi.fn<StartTeamWork>();
  await processExecutionGrant(key,start);
  expect(start).not.toHaveBeenCalled();
});

it("hides linked local titles when the server withholds a task", () => {
  const cached = { ...project, tasks: [{ id: "cached", title: "曾经可见的资料", status: "pending" as const,
    scope: "shared" as const, source: "assignment", originShared: { account: "acct", projectId: "team" },
    sharedTasks: { acct: { projectId: "team", taskId: "removed" } } }] };
  const rows = projectTaskRows(cached, snapshot, "acct");
  expect(rows.some(row => row.id === "cached")).toBe(false);
});

it("links the public event to a task without displaying draft metadata", () => {
  snapshot.events = [{ id: "event", actorName: "陈昊", createdAt: 1, resourceId: task.id, kind: "delivery_returned" }];
  const [event] = projectFeed(project, snapshot, []);
  expect(event.content).toBe("退回了审核稿「汇总」");
  expect(event.taskId).toBe("shared:brief");
});
