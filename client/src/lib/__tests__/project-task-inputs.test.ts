import { beforeEach, describe, expect, it, vi } from "vitest";
import { useProjectsStore, type ProjectMeta, type TaskItem } from "@/stores/projects-store";
import { projectAssetsUse, filesystemAttachmentStats } from "../agent-client";
import { localTaskEvidence } from "../project-task-evidence";
import { projectTaskRows } from "../project-tasks";
import { draftProjectInputs, prepareTaskInputs, requireSharedInput, taskInputs } from "../project-task-inputs";
import type { TeamProjectSnapshot } from "../team-project-client";

vi.mock("../agent-client", () => ({
  projectAssetsUse: vi.fn(), filesystemAttachmentStats: vi.fn(), projectsSave: vi.fn(),
}));

const first: TaskItem = {
  id: "a", title: "核对", status: "completed", scope: "personal", source: "manual",
  reviewHistory: [{ at: "2026-01-01", action: "accepted", assetIds: ["copy"] }],
};
const next: TaskItem = {
  id: "b", title: "总结", status: "pending", scope: "personal", source: "manual",
  dependencyIds: ["a"], inputResources: [{ id: "copy", title: "来源.md" }],
};
const project: ProjectMeta = {
  id: "p", name: "本机项目", createdAt: "2026-01-01", tasks: [first, next],
  conversations: [], plans: [], skills: [], experts: [], connectors: [], members: [],
  assets: [{ id: "copy", name: "来源.md", path: "/p/copy.md", kind: "file", fileRevision: "v1" }],
};
const remote: TeamProjectSnapshot = {
  id: "team", name: "评审", goal: "", scopeId: "s", ownerId: "a", role: "admin", revision: 1, updatedAt: 1,
  members: [], events: [], tasks: [], decisions: [], assets: [{ id: "v2", familyId: "family", title: "来源.md",
    status: "ready", ftsStatus: "ready", version: 2, currentDocumentId: "v2", byteSize: 10, updatedAt: 2 }],
};
describe("project execution inputs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useProjectsStore.setState({ projects: [project] });
    vi.mocked(projectAssetsUse).mockResolvedValue(["/p/copy.md"]);
    vi.mocked(filesystemAttachmentStats).mockResolvedValue({
      rejected: [], files: [{ path: "/p/copy.md", inputPath: "/p/copy.md", sizeBytes: 14 }],
    });
  });
  it("records document families for shared copies, rejects revoked versions and keeps local inputs separate", () => {
    const file = { ...project.assets[0], originShared: { account: "acct", projectId: "team", documentId: "v2" } };
    expect(draftProjectInputs([file, project.assets[0]], "acct", "team", remote)).toEqual([
      { id: "v2", title: "来源.md", version: 2, familyId: "family", fileRevision: "v1" },
      { id: "copy", title: "来源.md", fileRevision: "v1", localOnly: true },
    ]);
    expect(() => draftProjectInputs([file], "other", "team", remote)).toThrow(/所属项目/);
    expect(() => draftProjectInputs([file], "acct", "team", { ...remote, assets: [] })).toThrow(/不可访问/);
    expect(() => draftProjectInputs([file], "acct", "team", { ...remote, role: "viewer" })).toThrow(/权限/);
  });
  it("deduplicates the explicitly linked and accepted copy, granting the recorded revision once", async () => {
    const [, row] = projectTaskRows(project, null, "a");
    expect(await prepareTaskInputs(row, "p", "a", undefined, undefined, () => {})).toEqual(["/p/copy.md"]);
    expect(projectAssetsUse).toHaveBeenCalledExactlyOnceWith("p", ["/p/copy.md"], undefined, { "/p/copy.md": "v1" });
  });
  it("blocks missing, returned, or cross-scope prerequisite materials", () => {
    const [a, b] = projectTaskRows(project, null, "a");
    expect(() => taskInputs(b, [b], project)).toThrow(/前置任务/);
    expect(() => taskInputs(b, [{ ...a, private: false }, b], project)).toThrow(/前置任务/);
    expect(() => taskInputs(b, [{ ...a, local: { ...first, returnedAt: "2026-02-02" } }, b], project)).toThrow(/前置任务/);
    expect(() => taskInputs(b, [a, b], { ...project, assets: [] })).toThrow(/已移除/);
  });
  it("revalidates source links after the permission prompt", async () => {
    const [, row] = projectTaskRows(project, null, "a");
    vi.mocked(projectAssetsUse).mockImplementationOnce(async () => {
      useProjectsStore.setState({ projects: [{ ...project, tasks: [first, { ...next, dependencyIds: [] }] }] });
      return ["/p/copy.md"];
    });
    await expect(prepareTaskInputs(row, "p", "a", undefined, undefined, () => {})).rejects.toThrow(/已变化/);
  });
  it("refuses organization copies in a private execution even when the ids match", async () => {
    const [, row] = projectTaskRows(project, null, "a");
    useProjectsStore.setState({ projects: [{ ...project, assets: project.assets.map(asset => ({
      ...asset, originShared: { account: "a", projectId: "team" },
    })) }] });
    await expect(prepareTaskInputs(row, "p", "a", undefined, undefined, () => {})).rejects.toThrow(/无权/);
    expect(projectAssetsUse).not.toHaveBeenCalled();
  });
  it("limits task evidence to linked, visible messages and referenced active decisions", () => {
    const task: TaskItem = { ...next, sourceMessageIds: ["m1", "m2"], sourceReferenceIds: [
      { kind: "decision", id: "d1", title: "依据" }, { kind: "decision", id: "d2", title: "旧依据" },
    ] };
    const details = { id: "d1", content: "有效结论", rationale: "", status: "active" as const, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
    const local: ProjectMeta = { ...project, tasks: [first, task], decisions: [details,
      { ...details, id: "d2", status: "retired", content: "已过期" }] };
    const rows = projectTaskRows(local, null, "a");
    const messages = ["明确引用", "已撤回", "无关信息"].map((text, index) => ({
      id: "m" + (index + 1), sequence: index + 1, createdAt: 1, text, retracted: index === 1,
      author: { id: "self", kind: "human" as const, name: "我" },
    }));
    const evidence = localTaskEvidence(rows[1], local, rows, messages, []);
    expect(evidence).toMatchObject({ quoteCount: 1, decisionCount: 1, linkedCount: 1 });
    expect(evidence?.text).toContain("有效结论");
    expect(evidence?.text).toContain("明确引用");
    expect(evidence?.text).not.toMatch(/已撤回|已过期|无关信息/);
    expect(localTaskEvidence({ ...rows[1], private: false }, local, rows, messages, [])).toBeUndefined();
  });
  it("checks document identity, version, processing state and active version independently", () => {
    const input = { id: "v2", title: "来源.md", version: 2 };
    expect(requireSharedInput(input, remote).id).toBe("v2");
    for (const change of [{ id: "v1" }, { version: 3 }, { status: "failed" }, { currentDocumentId: "new" }]) {
      expect(() => requireSharedInput(input, { ...remote, assets: [{ ...remote.assets[0], ...change }] })).toThrow(/版本/);
    }
  });
});
