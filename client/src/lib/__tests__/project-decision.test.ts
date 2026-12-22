import { beforeEach, describe, expect, it, vi } from "vitest";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { decisionChange, saveProjectDecision, suggestedProjectDecision, type DecisionInput } from "../project-decision";
import type { ProjectChatMessage } from "../project-conversation";
import type { ProjectDecision, TeamProjectSnapshot } from "../team-project-client";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<object>(), invoke }));

const project: ProjectMeta = {
  id: "local", name: "验收", createdAt: "2026-12-22", experts: [], connectors: [], skills: [],
  plans: [], tasks: [], assets: [], members: [], conversations: [],
};
const source: ProjectChatMessage = {
  id: "msg", sequence: 8, revision: 2, createdAt: 12, text: "客户已确认按新版清单验收",
  author: { id: "owner", name: "负责人", kind: "human" },
};
const values = { content: "[范围:验收] [决定] " + source.text, rationale: "来自验收会" };
const previous: ProjectDecision = {
  id: "old", content: "采用旧版清单", rationale: "", revision: 4, status: "active",
  sourceMessageId: null, sourceTaskId: null, sourceDocumentId: null, supersedesId: null,
};
const proposal: ProjectDecision = { ...previous, ...values, id: "new", revision: 2, status: "proposed" };
const snapshot: TeamProjectSnapshot = {
  id: "team", role: "admin", name: "交付", goal: "", ownerId: "owner", scopeId: "scope",
  revision: 9, updatedAt: 10, tasks: [], members: [], assets: [], events: [], decisions: [previous],
};
const mutate = vi.fn();
const local: DecisionInput = {
  project, ...values, requestId: "request",
  workspace: { key: "local", snapshot: null, error: "", loading: false, refresh: vi.fn(), mutate },
};
const team = (role: TeamProjectSnapshot["role"] = "admin"): DecisionInput => ({
  ...local, sharedId: snapshot.id, workspace: { ...local.workspace, key: "team", snapshot: { ...snapshot, role } },
});
const live = () => useProjectsStore.getState().projects[0];

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined);
  mutate.mockReset().mockResolvedValue({ id: proposal.id });
  useProjectsStore.setState({ projects: [project], persistError: null });
  useOrgSessionStore.setState({ boundaryRevision: 1, session: {
    loggedIn: true, accountId: "account", accountGeneration: 3, serverUrl: "https://test.invalid",
    user: { id: "owner", username: "owner", displayName: "负责人", role: "member", clearance: 0 },
  } });
});

describe("decision suggestions", () => {
  it("only offers an unambiguous replacement within the applicable scope and unit", () => {
    const requirement = { ...previous, content: "[范围:批量查询] [约束] 单次批量查询最多 500 条记录" };
    const text = "刚和客户确认，单次批量查询从 500 条调到 1,000 条。超过上限时，要提示用户分批查询。";
    expect(suggestedProjectDecision([{ ...source, text }], [requirement])?.id).toBe(source.id);
    expect(decisionChange(text, [requirement])).toMatchObject({ previous: requirement, from: "500 条", to: "1,000 条" });
    expect(decisionChange(text, [requirement, { ...requirement, id: "other" }])).toBeUndefined();
    expect(decisionChange(text, [{ ...requirement, status: "retired" }])).toBeUndefined();
    expect(decisionChange(text.replace("批量查询", "批量导入"), [requirement])).toBeUndefined();
    expect(decisionChange(text.replace("500 条", "500 次"), [requirement])).toBeUndefined();
    expect(decisionChange(text.replace("500 条", "50 条"), [requirement])).toBeUndefined();
  });

  it("suggests only the latest explicit human decision in the last twelve messages without writing or sending it", () => {
    const earlier = { ...source, id: "older", text: "验收标准：测试全部通过" };
    const question = { ...source, id: "question", text: "客户确认了吗？" };
    expect(suggestedProjectDecision([earlier, source, question], [])).toBe(source);
    expect(suggestedProjectDecision([earlier, ...Array(12).fill(question)], [])).toBeUndefined();
    expect(suggestedProjectDecision([source], [proposal])).toBeUndefined();
    expect(suggestedProjectDecision([source], [{ ...previous, sourceMessageId: source.id }])).toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
    expect(live().decisions).toBeUndefined();
  });

  it("skips uncertain, sensitive, retracted, incomplete, quoted and non-human messages", () => {
    const excluded: Partial<ProjectChatMessage>[] = [
      { text: "客户尚未确认按新版清单验收" }, { text: "建议客户确认新版清单" },
      { text: "客户确认密码：示例" }, { text: "客户已确认" + "字".repeat(360) },
      { retracted: true }, { missingDocuments: true }, { author: { ...source.author, kind: "expert" } },
      { references: [{ kind: "decision", id: previous.id, title: previous.content }] },
    ];
    for (const patch of excluded) expect(suggestedProjectDecision([{ ...source, ...patch }], [])).toBeUndefined();
  });
});

describe("source validation", () => {
  it("rejects sensitive input and empty or oversized decisions before any reads or writes", async () => {
    for (const patch of [{ content: " " }, { content: "文".repeat(8001) }, { content: "API_KEY=示例" }, { rationale: "Bearer example" }]) {
      await expect(saveProjectDecision({ ...team(), source, ...patch })).rejects.toThrow();
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });

  it("rechecks the original local message and its documents without resuming replies", async () => {
    for (const messages of [[], [{ ...source, revision: 3 }], [{ ...source, text: "内容已修改" }],
      [{ ...source, author: { ...source.author, id: "other" } }], [{ ...source, retracted: true }]]) {
      invoke.mockResolvedValueOnce({ messages });
      await expect(saveProjectDecision({ ...local, source })).rejects.toThrow(/原消息/);
    }
    invoke.mockResolvedValueOnce({ messages: [source], missingDocumentMessages: [source.id] });
    await expect(saveProjectDecision({ ...local, source })).rejects.toThrow();
    expect(invoke).toHaveBeenCalledWith("project_conversation_snapshot", { projectId: project.id, before: 9, resumeReplies: false });
    expect(live().decisions).toBeUndefined();
  });

  it("recognizes a server withdrawal and a changed organization during source verification", async () => {
    invoke.mockResolvedValueOnce({ messages: [{ ...source, withdrawn: true }] });
    await expect(saveProjectDecision({ ...team(), source })).rejects.toThrow(/原消息/);
    invoke.mockImplementationOnce(async () => {
      useOrgSessionStore.setState({ boundaryRevision: 2 });
      return { messages: [source] };
    });
    await expect(saveProjectDecision({ ...team(), source })).rejects.toThrow(/身份/);
    expect(mutate).not.toHaveBeenCalled();
  });
});

describe("local decisions", () => {
  it("persists one active record and activity, keeps the source on corrections and rejects stale edits", async () => {
    invoke.mockResolvedValueOnce({ messages: [source] });
    await saveProjectDecision({ ...local, source, taskId: "task" });
    const current = live().decisions![0];
    expect(current).toMatchObject({ ...values, status: "active", sourceMessageId: source.id, sourceTaskId: "task" });
    expect(invoke).toHaveBeenLastCalledWith("projects_save", { projects: [live()] });
    await saveProjectDecision(local);
    expect(live().decisions).toHaveLength(1);
    expect(live().activity).toHaveLength(1);
    await saveProjectDecision({ ...local, current, content: "新版清单需签章" });
    const corrected = live().decisions![0];
    expect(corrected).toMatchObject({
      id: current.id, content: "新版清单需签章", sourceMessageId: source.id, sourceTaskId: "task",
      history: [{ ...values, updatedAt: current.updatedAt }],
    });
    expect(corrected.updatedAt).not.toBe(current.updatedAt);
    await expect(saveProjectDecision({ ...local, current })).rejects.toThrow(/已变化/);
    expect(live().activity).toHaveLength(2);
    expect(mutate).not.toHaveBeenCalled();
  });

  it("changes provenance for a replacement and refuses to write into a recreated project", async () => {
    await saveProjectDecision({ ...local, taskId: "old-task" });
    const replaces = live().decisions![0];
    invoke.mockResolvedValueOnce({ messages: [source] });
    await saveProjectDecision({ ...local, replaces, source, content: "采用补充清单" });
    expect(live().decisions).toMatchObject([{ id: replaces.id, sourceMessageId: source.id }]);
    expect(live().decisions![0].sourceTaskId).toBeUndefined();
    useProjectsStore.setState({ projects: [{ ...project, createdAt: "2026-12-23" }] });
    await expect(saveProjectDecision(local)).rejects.toThrow(/已变化/);
    expect(live().decisions).toBeUndefined();
  });
});

describe("team decisions", () => {
  it("allows collaborators to propose only, without copying a transcript or team records into local storage", async () => {
    invoke.mockResolvedValueOnce({ messages: [source] });
    await saveProjectDecision({ ...team("collaborator"), source, taskId: "task" });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("org_project_request", {
      action: "conversation", projectId: "team", body: { before: 9 }, resourceId: null, expectedGeneration: 3,
    });
    expect(mutate).toHaveBeenCalledExactlyOnceWith("createDecision", {
      ...values, sourceMessageId: source.id, sourceTaskId: "task", clientRequestId: local.requestId,
    });
    expect(live().decisions).toBeUndefined();
  });

  it("blocks read-only, mismatched and unauthorized correction attempts before mutation", async () => {
    await expect(saveProjectDecision(team("viewer"))).rejects.toThrow();
    await expect(saveProjectDecision({ ...team(), sharedId: "different" })).rejects.toThrow();
    await expect(saveProjectDecision({ ...team("collaborator"), current: previous })).rejects.toThrow(/管理员/);
    expect(mutate).not.toHaveBeenCalled();
    await saveProjectDecision({ ...team(), current: previous });
    expect(mutate).toHaveBeenCalledExactlyOnceWith("updateDecision", { ...values, expectedRevision: 4 }, previous.id);
  });

  it("reloads the administrator's proposal and atomically confirms the exact proposed and replaced revisions", async () => {
    invoke.mockResolvedValueOnce({ ...snapshot, decisions: [previous, proposal] });
    await saveProjectDecision({ ...team(), replaces: previous });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("org_project_request", expect.objectContaining({ action: "snapshot", projectId: "team" }));
    expect(mutate.mock.calls).toEqual([
      ["createDecision", { ...values, clientRequestId: local.requestId }],
      ["updateDecision", { status: "active", expectedRevision: 2, supersedesId: previous.id, supersedesRevision: 4 }, proposal.id],
    ]);
  });

  it("does not confirm changed proposals or mistake an unrelated replacement for a successful retry", async () => {
    for (const patch of [{ content: "被改写" }, { rationale: "依据已变" }, { sourceMessageId: "other" },
      { sourceTaskId: "other" }, { status: "retired" }, { status: "active", supersedesId: "different" }]) {
      invoke.mockResolvedValueOnce({ ...snapshot, decisions: [{ ...proposal, ...patch }] });
      await expect(saveProjectDecision({ ...team(), replaces: previous })).rejects.toThrow();
    }
    invoke.mockResolvedValueOnce({ ...snapshot, decisions: [{ ...proposal, status: "active", supersedesId: previous.id }] });
    await saveProjectDecision({ ...team(), replaces: previous });
    expect(mutate.mock.calls.every(([action]) => action === "createDecision")).toBe(true);
  });
});
