import { describe, expect, it } from "vitest";
import { formatProjectMemory, localProjectMemory, parseProjectMemory, projectTaskMemory, teamProjectMemory } from "../project-memory";
import { projectTaskRows } from "../project-tasks";
import type { ProjectMeta, LocalProjectDecision } from "@/stores/projects-store";
import type { ProjectDecision, TeamProjectSnapshot } from "../team-project-client";

const local = (id: string, content: string, status: LocalProjectDecision["status"] = "active"): LocalProjectDecision =>
  ({ id, content, status, rationale: "", updatedAt: "2026-12-22", createdAt: "2026-12-21" });
const personal: ProjectMeta = {
  id: "local-project", name: "测试", createdAt: "2026-12-22", connectors: [], experts: [],
  skills: [], plans: [], tasks: [], assets: [], members: [], conversations: [],
  decisions: [
    local("a", "[范围:后端] [约束] 保留证据"),
    local("b", "[经验] 报告需要附客户签字"),
    local("c", "[约束] 不得对外共享"),
    local("d", "报告无需签字", "retired"),
    local("e", "发布环节需要经理审批"),
  ],
};
const shared: ProjectDecision = {
  id: "shared-rule", content: "[约束] 团队依据", rationale: "", revision: 4, status: "active",
  sourceTaskId: null, sourceDocumentId: null, supersedesId: null, sourceMessageId: "m",
};
const snapshot: TeamProjectSnapshot = {
  id: "team", role: "collaborator", name: "同名项目", scopeId: "scope", ownerId: "u", revision: 2, updatedAt: 4,
  goal: "", tasks: [], members: [], assets: [], events: [], decisions: [
    shared, { ...shared, id: "new", status: "proposed" }, { ...shared, id: "outdated", status: "superseded" },
  ],
};

describe("project execution memory", () => {
  it("supports legacy decisions and roundtrips the additional scope and type", () => {
    const input = { scope: "售前 / 交付", kind: "经验" as const, content: "需要签章" };
    expect(parseProjectMemory(formatProjectMemory(input))).toEqual(input);
    expect(parseProjectMemory("保留原文")).toEqual({ scope: "", kind: "决定", content: "保留原文" });
    expect(() => formatProjectMemory({ ...input, scope: "隐私] [经验" })).toThrow();
  });

  it("matches Han terms and scope labels, keeps global constraints, removes retired and unrelated records", () => {
    expect(localProjectMemory(personal, "核对报告").decisions.map(d => d.id)).toEqual(["c", "b"]);
    expect(localProjectMemory(personal, "请检查后端").decisions.map(d => d.id)).toEqual(["a", "c"]);
    const selected = { id: "e", revision: "2026-12-22" };
    expect(localProjectMemory(personal, "核对报告", undefined, selected).decisions[0]).toEqual(selected);
    expect(() => localProjectMemory(personal, "", undefined, { ...selected, id: "d" })).toThrow();
    expect(() => localProjectMemory(personal, "", undefined, { ...selected, revision: "2026-12-21" })).toThrow();
    expect(localProjectMemory({ ...personal, decisions: Array.from({ length: 120 }, (_, i) => local("rule-" + i, "[约束] 适用")) }, "测试").decisions).toHaveLength(8);
  });

  it("keeps exclusions and unrelated technical names out of the selection", () => {
    const project = { ...personal, decisions: [local("backend", "[范围:后端] [约束] 使用通用接口"), local("api", "[范围:API] [约束] 保留分页")] };
    expect(localProjectMemory(project, "只改前端，不涉及后端，FastAPI 保持原样").decisions).toEqual([]);
    expect(localProjectMemory(project, "检查后端 API").decisions.map(d => d.id)).toEqual(["backend", "api"]);
  });

  it("never persists team content and resolves only a matching account, project and authorized version", () => {
    const originShared = { projectId: snapshot.id, account: "june" };
    const executionMemory = teamProjectMemory(snapshot, originShared.account, "报告");
    expect(executionMemory.decisions).toEqual([{ id: "shared-rule", revision: 4 }]);
    expect(JSON.stringify(executionMemory)).not.toContain("团队依据");
    expect(() => teamProjectMemory(snapshot, originShared.account, "", undefined, { id: "new", revision: 4 })).toThrow();
    const project: ProjectMeta = JSON.parse(JSON.stringify({ ...personal, sharedProjects: { june: snapshot.id }, conversations: [
      { sessionId: "mine", title: "个人任务", originShared, createdAt: "2026-12-22", executionMemory },
    ] }));
    const [row] = projectTaskRows(project, snapshot, "june");
    expect(row).toMatchObject({ private: true, sessionId: "mine" });
    expect(row.local?.sharedTasks).toBeUndefined();
    expect(projectTaskRows(project, snapshot, "other")).toEqual([]);
    expect(projectTaskRows(project, { ...snapshot, id: "other" }, "june")).toEqual([]);
    expect(projectTaskMemory(project, row, "other", snapshot.id, snapshot)).toBeUndefined();
    expect(projectTaskMemory(project, row, "june", snapshot.id, null)).toBeUndefined();
    const resolve = (decisions: ProjectDecision[]) => projectTaskMemory(project, row, "june", snapshot.id, { ...snapshot, decisions });
    expect(resolve([])).toMatchObject({ decisions: [], omitted: 1 });
    expect(resolve([{ ...shared, status: "retired" }])).toMatchObject({ decisions: [], omitted: 1 });
    expect(resolve([shared])?.decisions[0]).toMatchObject({ revision: 4, content: shared.content, changed: false });
    const updated = { ...shared, content: "新内容", revision: 5 };
    expect(resolve([updated])).toMatchObject({ decisions: [], omitted: 1 });
    const previous = { ...shared, updatedAt: 42 };
    expect(resolve([{ ...updated, history: [previous] }])?.decisions[0]).toMatchObject({ revision: 4, content: shared.content, changed: true });
  });

  it("keeps local references scoped to the project even when names, directories, decision IDs and revisions match", () => {
    const first = { ...personal, name: "123", cwd: "/workspace", decisions: [local("same", "[约束] LOCAL_ONLY_A")] };
    const second = { ...first, id: "another-project", decisions: [local("same", "[约束] LOCAL_ONLY_B")] };
    const executionMemory = localProjectMemory(first, "日期");
    const conversations = [{ sessionId: "local", title: "原任务", createdAt: first.createdAt, executionMemory }];
    const [row] = projectTaskRows({ ...first, conversations }, null, "");
    expect(projectTaskMemory({ ...first, conversations }, row, "")?.decisions[0].content).toBe(first.decisions[0].content);
    expect(projectTaskMemory({ ...second, conversations }, row, "")).toBeUndefined();
    const foreign = { ...first.decisions[0], content: "[约束] TEAM_ONLY", originShared: { account: "june", projectId: "team" } };
    const restored = { ...first, conversations, decisions: [foreign] };
    expect(localProjectMemory(restored, "日期").decisions).toEqual([]);
    expect(projectTaskMemory(restored, row, "")).toMatchObject({ decisions: [], omitted: 1 });
  });

  it("rejects an old snapshot before reading decisions after a sign-in or local project link change", () => {
    const originShared = { account: "june", projectId: snapshot.id };
    const executionMemory = teamProjectMemory(snapshot, originShared.account, "日期");
    const project = { ...personal, name: snapshot.name, cwd: "/workspace", sharedProjects: { june: snapshot.id },
      conversations: [{ sessionId: "mine", title: "原任务", createdAt: personal.createdAt, originShared, executionMemory }] };
    const [row] = projectTaskRows(project, snapshot, "june");
    const oldSnapshot = { ...snapshot, get decisions(): ProjectDecision[] { throw new Error("read old team decisions"); } };
    expect(projectTaskMemory(project, row, "may", snapshot.id, oldSnapshot)).toBeUndefined();
    const replacement = { ...snapshot, id: "other-team", decisions: [{ ...shared, content: "[约束] TEAM_ONLY_B" }] };
    const relinked = { ...project, sharedProjects: { june: replacement.id } };
    expect(projectTaskMemory(relinked, row, "june", replacement.id, replacement)).toBeUndefined();
    for (const changed of [
      relinked,
      { ...project, sharedProjects: {} },
      { ...project, deletedSharedProjects: { june: snapshot.id } },
      { ...project, originShared: { account: "may", projectId: snapshot.id } },
      { ...project, originShared: { account: "june", projectId: replacement.id } },
    ]) expect(projectTaskMemory(changed, row, "june", snapshot.id, oldSnapshot)).toBeUndefined();
    expect(projectTaskMemory(project, row, "june", snapshot.id, snapshot)?.decisions[0].content).toBe(shared.content);
  });
});
