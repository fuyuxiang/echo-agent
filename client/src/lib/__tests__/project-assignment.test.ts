import { beforeEach, expect, it, vi } from "vitest";
import { assignmentTasks, manualAssignment, parseAssignment, validateAssignment, validateProjectDependencies, type AssignmentContext } from "../project-assignment";
import { commitAssignment, confirmedAssignmentTask, proposeAssignment, type AssignmentScope } from "../project-assignment-actions";
import { sharedChatMessage } from "../project-conversation";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { useSessionsStore } from "@/stores/sessions-store";
import type { TeamProjectSnapshot } from "../team-project-client";

const api = vi.hoisted(() => ({ request: vi.fn(), save: vi.fn(), caps: vi.fn(), mutate: vi.fn(), refresh: vi.fn(), invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<object>(), invoke: api.invoke }));
vi.mock("../team-project-client", async original => ({ ...await original<object>(), teamProjectRequest: api.request, projectCollaborationCapabilities: api.caps }));
vi.mock("../agent-client", () => ({ projectsSave: api.save }));

const file = { id: "file", title: "报告.xlsx", version: 2 };
const person = { id: "a", name: "负责人", kind: "human" as const };
const expert = { id: "e", name: "分析师", kind: "expert" as const };
const context: AssignmentContext = {
  people: [person], experts: [expert], documents: [file],
  sources: [
    { id: "m1", sequence: 1, text: "核对报告", author: person, attachments: [file], createdAt: 1 },
    { id: "m2", sequence: 2, text: "并行分析，之后汇总", author: person, createdAt: 2 },
  ],
};
const model = [
  { id: "1", title: "核对报告", owner: "a", sourceMessageIds: ["m1"], inputResources: ["file"], collaboratingExperts: ["e"] },
  { id: "2", title: "分析风险", owner: "a", sourceMessageIds: ["m2"] },
  { id: "3", title: "汇总", reviewer: "a", executor: "echo", dependencies: ["1", "2"] },
];
const parsed = () => parseAssignment(JSON.stringify({ tasks: model }), context).items;

it("resolves selected authors, sources, dependencies and document versions without unrelated drafts", () => {
  useSessionsStore.getState().setDraft("project-assets:p", "private-file");
  const list = assignmentTasks(parsed(), context, { assignmentId: "plan", account: "", actorId: "self" });
  expect(list[0]).toMatchObject({ sourceAuthorId: "a", sourceMessageId: "m1", inputResources: [file], expertIds: ["e"] });
  expect(list[2]).toMatchObject({ sourceMessageIds: ["m1", "m2"], reviewerId: "a", dependencyIds: [list[0].id, list[1].id], executor: "echo" });
  expect(JSON.stringify(list)).not.toContain("private-file");
  expect(list.every(t => t.status === "pending" && !t.sessionId)).toBe(true);
});

it("never guesses a name or accepts invented sources, dates, documents, or paused experts", () => {
  const parse = (patch: object) => parseAssignment(JSON.stringify({ tasks: [{ ...model[0], ...patch }] }), context);
  const unsure = parse({ owner: "负责人", reviewer: "other", dueAt: "2026-02-30", collaboratingExperts: ["paused"] });
  expect(unsure.items[0]).toMatchObject({ assigneeId: "", reviewerId: "", dueAt: "", expertIds: [] });
  expect(unsure.warning).toContain("成员身份");
  expect(() => parse({ sourceMessageIds: ["m3"] })).toThrow(/消息/);
  expect(() => parse({ inputResources: ["/private/secret"] })).toThrow(/资料/);
  expect(() => parse({ title: 3 })).toThrow(/格式/);
  expect(() => validateAssignment(parsed(), { ...context, documents: [{ ...file, version: 3 }] })).toThrow(/变化/);
  expect(() => validateAssignment(parsed(), { ...context, experts: [] })).toThrow(/专家/);
});

it("rejects self-links, missing predecessors and dependency cycles before writing", () => {
  expect(() => validateProjectDependencies([{ id: "a", dependencyIds: ["a"] }])).toThrow(/自己/);
  expect(() => validateProjectDependencies([{ id: "a", dependencyIds: ["b"] }])).toThrow(/不存在/);
  expect(() => validateProjectDependencies([{ id: "a", dependencyIds: ["b"] }, { id: "b", dependencyIds: ["a"] }])).toThrow(/循环/);
});

it("pins the exact document behind a bare reference without substituting a similarly named replacement", () => {
  const source = { ...context.sources[0], attachments: [], references: [{ kind: "document" as const, id: file.id, title: file.title }] };
  const selection = { ...context, sources: [source] };
  expect(manualAssignment(selection).inputResources).toEqual([file]);
  const result = parseAssignment(JSON.stringify({ tasks: [model[0]] }), selection);
  expect(result.items[0].inputResources).toEqual([file]);
  expect(() => validateAssignment(result.items, { ...selection, documents: [{ ...file, id: "replacement" }] })).toThrow(/变化/);
});

const project: ProjectMeta = {
  id: "p", name: "仅本机项目名", instructions: "仅本机指令", createdAt: "2026-01-01",
  sharedProjects: { account: "shared" }, tasks: [], conversations: [], skills: [], assets: [], members: [], experts: [], plans: [], connectors: [],
};
const snapshot: TeamProjectSnapshot = {
  id: "shared", name: "团队", goal: "", ownerId: "a", role: "admin", scopeId: "scope", revision: 1, updatedAt: 1,
  events: [], tasks: [], decisions: [], members: [{ userId: "a", displayName: person.name, username: "owner", status: "active", role: "admin" }],
  assets: [{ ...file, familyId: "f", status: "ready", ftsStatus: "ready", updatedAt: 1, byteSize: 1, currentDocumentId: "file" }],
};
const scope: AssignmentScope = {
  project, sharedId: "shared", account: "account", assertCurrent: vi.fn(),
  workspace: { key: "test", snapshot, error: "", loading: false, refresh: api.refresh, mutate: api.mutate },
};
beforeEach(() => {
  vi.resetAllMocks();
  useProjectsStore.setState({ projects: [project], persistError: null });
  useOrgSessionStore.setState({ boundaryRevision: 1, session: {
    loggedIn: true, accountId: "account", accountGeneration: 1, serverUrl: "https://test.invalid",
    user: { id: "a", username: "owner", displayName: person.name, role: "member", clearance: 0 },
  } });
  api.caps.mockResolvedValue({ projectConversation: true, taskIdentity: true });
  api.request.mockImplementation(async action => action === "conversation" ? { messages: context.sources, experts: [expert] }
    : action === "planAssignments" ? { tasks: model, projectRevision: 1 } : snapshot);
  api.mutate.mockResolvedValue({ id: "remote" });
});

const structured = { projectConversation: true, taskIdentity: true, assignmentBatches: true };
const receipt = { id: "batch", tasks: model.map(m => ({ itemId: m.id, id: "shared-" + m.id })) };
const revisions = [{ id: "m1", revision: 1 }, { id: "m2", revision: 1 }];
const uuid = /^[\da-f]{8}-[\da-f]{4}-8[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

it("uses the planning route and sends only selected message identities and revisions", async () => {
  api.caps.mockResolvedValue(structured);
  const result = await proposeAssignment(scope, context);
  expect(result.items).toHaveLength(3);
  expect(api.request.mock.calls.find(call => call[0] === "planAssignments")![2]).toEqual({ sources: revisions });
  expect(api.request.mock.calls.some(call => call[0] === "ask")).toBe(false);
  expect(api.mutate).not.toHaveBeenCalled();
});

it("offers manual assignment on a legacy service and normalizes mentions and withdrawals", async () => {
  await expect(proposeAssignment(scope, context)).rejects.toThrow(/手动/);
  expect(sharedChatMessage({ ...context.sources[0], mentions: ["a"], withdrawn: true })).toMatchObject({ mentionIds: ["a"], retracted: true });
  expect(sharedChatMessage({ ...context.sources[0], mentionIds: ["b"], mentions: ["a"] }).mentionIds).toEqual(["b"]);
  expect(api.request.mock.calls.map(call => call[0])).toEqual(["conversation"]);
  expect(api.mutate).not.toHaveBeenCalled();
});

it("retries ambiguous atomic commits using the same UUID and caches only complete receipts", async () => {
  api.caps.mockResolvedValue(structured);
  api.mutate.mockRejectedValueOnce(new Error("连接中断"))
    .mockResolvedValueOnce({ ...receipt, tasks: receipt.tasks.slice(1) })
    .mockResolvedValueOnce(receipt);
  await expect(commitAssignment(scope, context, parsed())).rejects.toThrow(/连接/);
  await expect(commitAssignment(scope, context, parsed())).rejects.toThrow(/回执/);
  expect(useProjectsStore.getState().projects[0].tasks).toHaveLength(0);
  expect(api.save).not.toHaveBeenCalled();
  await commitAssignment(scope, context, parsed());
  await commitAssignment(scope, context, parsed());
  expect(api.mutate).toHaveBeenCalledTimes(3);
  expect(api.mutate.mock.calls[0]).toEqual(["createAssignments", {
    sources: revisions, tasks: parsed(), clientRequestId: expect.stringMatching(uuid),
  }]);
  expect(api.mutate.mock.calls[2]).toEqual(api.mutate.mock.calls[0]);
  const tasks = useProjectsStore.getState().projects[0].tasks;
  expect(tasks.map(task => task.sharedTasks?.account.taskId)).toEqual(["shared-1", "shared-2", "shared-3"]);
  expect(tasks[2]).toMatchObject({ dependencyIds: [tasks[0].id, tasks[1].id], description: "" });
});

it("discards atomic assignment receipts from a previous organization session", async () => {
  api.caps.mockResolvedValue(structured);
  api.mutate.mockImplementationOnce(async () => {
    useOrgSessionStore.setState({ boundaryRevision: 2 });
    return receipt;
  });
  await expect(commitAssignment(scope, context, parsed())).rejects.toThrow(/身份/);
  expect(api.save).not.toHaveBeenCalled();
  expect(useProjectsStore.getState().projects[0].tasks).toHaveLength(0);
});

it("recognizes an existing batch on other devices only for the same project, selection and revisions", () => {
  const task = { id: "existing", title: "已创建", description: "", acceptance: "", status: "pending" as const,
    assigneeId: null, assigneeName: null, revision: 1, updatedAt: 1, assignmentId: "remote-batch", assignmentSources: [...revisions].reverse() };
  const state = { ...snapshot, tasks: [task] };
  expect(confirmedAssignmentTask(state, "shared", context.sources)).toBe("existing");
  expect(confirmedAssignmentTask(state, "other", context.sources)).toBeUndefined();
  expect(confirmedAssignmentTask(state, undefined, context.sources)).toBeUndefined();
  expect(confirmedAssignmentTask(state, "shared", context.sources.slice(1))).toBeUndefined();
  expect(confirmedAssignmentTask(state, "shared", context.sources.map(m => ({ ...m, revision: 2 })))).toBeUndefined();
});

it("keeps a local discussion in a linked project private and pins each confirmed file revision", async () => {
  const copy: ProjectMeta = { ...project, assets: [{ id: file.id, name: file.title, kind: "file", fileRevision: "rev-a" }] };
  const localScope = { ...scope, project: copy, sharedId: undefined, modelId: "private" };
  useProjectsStore.setState({ projects: [copy] });
  const self = { ...person, id: "self" };
  const local = { ...context, people: [self], sources: context.sources.map(m => ({ ...m, author: self })) };
  api.invoke.mockResolvedValueOnce(JSON.stringify({ tasks: [{ ...model[0], owner: "self" }] }));
  const { items } = await proposeAssignment(localScope, local);
  expect(api.invoke).toHaveBeenCalledWith("project_conversation_plan_tasks", {
    projectId: "p", modelId: "private", sources: [{ id: "m1", revision: 1 }, { id: "m2", revision: 1 }],
  });
  api.invoke.mockResolvedValueOnce({ messages: local.sources, experts: [expert], localDocumentIds: [] });
  await expect(commitAssignment(localScope, local, items)).rejects.toThrow(/无权访问/);
  api.invoke.mockResolvedValueOnce({ messages: local.sources, experts: [expert], localDocumentIds: ["file"] });
  await commitAssignment(localScope, local, items);
  const task = useProjectsStore.getState().projects[0].tasks[0];
  expect(task).toMatchObject({ status: "pending", assigneeId: "self", inputRevisions: { file: "rev-a" }, localTaskSource: true });
  expect(task.sharedTasks).toBeUndefined();
  expect(api.request).not.toHaveBeenCalled();
  expect(api.mutate).not.toHaveBeenCalled();
});

it("persists a complete batch before publishing, retries exactly the failed request, and reconciles repeated confirmation", async () => {
  api.mutate.mockResolvedValueOnce({ id: "one" }).mockRejectedValueOnce(new Error("连接中断")).mockResolvedValueOnce({ id: "three" });
  const failed = await commitAssignment(scope, context, parsed());
  const tasks = () => useProjectsStore.getState().projects[0].tasks;
  expect(api.save.mock.invocationCallOrder[0]).toBeLessThan(api.mutate.mock.invocationCallOrder[0]);
  expect(api.save.mock.calls[0][0][0].tasks).toHaveLength(3);
  expect(failed.get(tasks()[1].id)).toContain("连接中断");
  expect(tasks()[0].sharedTasks?.account.taskId).toBe("one");
  expect(tasks()[2].sharedTasks?.account.taskId).toBe("three");
  expect((await commitAssignment(scope, context, parsed(), tasks()[1].id)).size).toBe(0);
  expect(api.mutate.mock.calls[3][1]).toEqual(api.mutate.mock.calls[1][1]);
  expect(new Set(tasks().map(t => t.sharedTasks?.account.requestId)).size).toBe(3);
  await commitAssignment(scope, context, parsed());
  expect(api.mutate).toHaveBeenCalledTimes(4);
  expect(tasks()).toHaveLength(3);
});

it("stops before creating from a withdrawn message, a read-only snapshot or a missing capability", async () => {
  api.request.mockResolvedValueOnce({ messages: [{ ...context.sources[1], withdrawn: true }], experts: [] });
  await expect(commitAssignment(scope, context, parsed())).rejects.toThrow(/撤回/);
  api.request.mockResolvedValueOnce({ messages: context.sources, experts: [expert] }).mockResolvedValueOnce({ ...snapshot, role: "viewer" });
  await expect(commitAssignment(scope, context, parsed())).rejects.toThrow(/角色/);
  api.caps.mockResolvedValueOnce({ taskIdentity: false });
  await expect(commitAssignment(scope, context, parsed())).rejects.toThrow(/升级/);
  expect(api.save).not.toHaveBeenCalled();
  expect(api.mutate).not.toHaveBeenCalled();
});

it("drops late creation receipts across an account boundary without issuing another request", async () => {
  api.mutate.mockImplementationOnce(async () => {
    useOrgSessionStore.setState({ boundaryRevision: 2 });
    return { id: "other" };
  });
  await expect(commitAssignment(scope, context, parsed())).rejects.toThrow(/身份/);
  expect(api.mutate).toHaveBeenCalledTimes(1);
  expect(useProjectsStore.getState().projects[0].tasks[0].sharedTasks?.account.taskId).toBeUndefined();
});

it("coalesces concurrent clicks and reuses request IDs across local project copies", async () => {
  await Promise.all([commitAssignment(scope, context, parsed()), commitAssignment(scope, context, parsed())]);
  expect(api.mutate).toHaveBeenCalledTimes(3);
  const copy = { ...project, id: "copy" };
  useProjectsStore.setState({ projects: [copy] });
  await commitAssignment({ ...scope, project: copy }, context, parsed());
  const ids = api.mutate.mock.calls.map(([, body]) => body.clientRequestId);
  ids.forEach(id => expect(id).toMatch(uuid));
  expect(ids.slice(3)).toEqual(ids.slice(0, 3));
});

it("does not submit an unsaved batch and retries the same persisted requests after a storage error", async () => {
  api.save.mockRejectedValueOnce(new Error("写入失败"));
  await expect(commitAssignment(scope, context, parsed())).rejects.toThrow("写入失败");
  expect(api.mutate).not.toHaveBeenCalled();
  const requests = useProjectsStore.getState().projects[0].tasks.map(t => t.sharedTasks?.account.requestId);
  await commitAssignment(scope, context, parsed());
  expect(api.mutate.mock.calls.map(([, body]) => body.clientRequestId)).toEqual(requests);
});

it("checks the selected documents against the timeline and blocks mismatched project scopes", async () => {
  const first = { ...context.sources[0], attachments: [{ ...file, version: 3 }] };
  api.request.mockResolvedValueOnce({ messages: [first, context.sources[1]], experts: [expert] });
  await expect(proposeAssignment(scope, context)).rejects.toThrow(/版本/);
  await expect(commitAssignment({ ...scope, workspace: { ...scope.workspace, key: "other", snapshot: { ...snapshot, id: "other" } } }, context, parsed())).rejects.toThrow(/关联/);
  expect(api.request).toHaveBeenCalledTimes(1);
  expect(api.save).not.toHaveBeenCalled();
  expect(api.mutate).not.toHaveBeenCalled();
});

it("stops after loss of project access and marks unsubmitted rows individually", async () => {
  api.mutate.mockRejectedValueOnce(new Error("403 forbidden"));
  const failures = await commitAssignment(scope, context, parsed());
  expect(failures.size).toBe(3);
  expect([...failures.values()][1]).toContain("未提交");
  expect(api.mutate).toHaveBeenCalledTimes(1);
});
