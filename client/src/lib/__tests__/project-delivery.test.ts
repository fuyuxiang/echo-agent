import { beforeEach, describe, expect, it, vi } from "vitest";
import { useProjectsStore, type AssetItem, type ProjectMeta } from "@/stores/projects-store";
import { publishProjectDelivery } from "../project-delivery";
import type { TeamProjectSnapshot, TeamTask } from "../team-project-client";

const api = vi.hoisted(() => ({ read: vi.fn(), send: vi.fn(), grant: vi.fn(), upload: vi.fn() }));
vi.mock("../agent-client", () => ({ projectAssetsUse: api.grant, projectsSave: vi.fn() }));
vi.mock("../use-project-workspace", () => ({ loadTeamProjectSnapshot: api.read }));
vi.mock("../team-project-client", async original => ({
  ...await original<typeof import("../team-project-client")>(), teamProjectUpload: api.upload, teamProjectRequest: api.send,
}));
const asset: AssetItem = {
  id: "copy", name: "交付.md", path: "/project/copy.md", fileRevision: "r1", kind: "file",
  originShared: { account: "account", projectId: "team" },
};
const project: ProjectMeta = {
  id: "local", name: "评审", createdAt: "2026-01-01", tasks: [], assets: [asset],
  conversations: [], plans: [], skills: [], experts: [], connectors: [], members: [],
};
const task: TeamTask = { id: "item", title: "汇总", revision: 3, status: "review", description: "", updatedAt: 1,
  acceptance: "", sourceMessageId: "message", assigneeId: "user", assigneeName: "我" };
const snapshot: TeamProjectSnapshot = {
  id: "team", name: "评审", goal: "", scopeId: "s", ownerId: "a", role: "collaborator", revision: 3, updatedAt: 2,
  members: [], events: [], tasks: [task], decisions: [],
  assets: [{ id: "v1", familyId: "family", title: asset.name, status: "ready", ftsStatus: "ready",
    version: 1, currentDocumentId: "v1", byteSize: 10, updatedAt: 2 }],
  runs: [{ id: "run", taskId: task.id, actorId: "user", sessionId: "session", status: "completed",
    summary: "", updatedAt: 2, modelId: "model", expertName: null, expertVersion: null }],
};
const options = {
  sharedId: snapshot.id, account: "account", projectId: project.id, actorId: "user", sourceMessageId: "message",
  asset, forReview: true, identity: { expectedGeneration: 2, assertCurrent: vi.fn() }, assertTarget: vi.fn(),
  row: { id: "row", private: false, remote: task, remoteId: task.id, title: task.title, sessionId: "session" },
};
describe("project delivery receipts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useProjectsStore.setState({ projects: [project] });
    api.read.mockResolvedValue(snapshot);
    api.grant.mockResolvedValue([asset.path]);
    api.upload.mockResolvedValue({ docId: "v1", familyId: "family" });
  });
  it("serializes review clicks, then announces approval once with a durable retry id", async () => {
    await Promise.all([publishProjectDelivery(options), publishProjectDelivery(options)]);
    expect(api.upload).toHaveBeenCalledOnce();
    expect(api.grant).toHaveBeenCalledWith("local", [asset.path], "share", { "/project/copy.md": "r1" });
    expect(api.upload.mock.calls[0][4]).toMatchObject({ sourceMessageId: "message", clientRequestId: "output:copy:message" });
    const accepted = { ...task, revision: 4, status: "accepted" as const };
    const approved = { ...options, forReview: false, row: { ...options.row, remote: accepted } };
    api.read.mockResolvedValue({ ...snapshot, tasks: [accepted] });
    api.send.mockRejectedValueOnce(new Error("响应超时")).mockResolvedValue({});
    await expect(publishProjectDelivery(approved)).rejects.toThrow("响应超时");
    await publishProjectDelivery(approved);
    await publishProjectDelivery(approved);
    expect(api.upload).toHaveBeenCalledOnce();
    expect(api.send).toHaveBeenCalledTimes(2);
    expect(api.send.mock.calls[0][2]).toMatchObject({ clientRequestId: expect.any(String), replyTo: "message", attachmentIds: ["v1"] });
    expect(api.send.mock.calls[1][2]).toEqual(api.send.mock.calls[0][2]);
  });
  it("rejects a late change of task, executor, project role, or account", async () => {
    for (const change of [{ role: "viewer" }, { tasks: [{ ...task, revision: 4 }] }, { runs: [{ ...snapshot.runs![0], actorId: "other" }] }]) {
      api.read.mockResolvedValueOnce({ ...snapshot, ...change });
      await expect(publishProjectDelivery(options)).rejects.toThrow(/状态已变化/);
    }
    options.identity.assertCurrent.mockImplementationOnce(() => { throw new Error("已退出"); });
    await expect(publishProjectDelivery(options)).rejects.toThrow(/退出/);
    expect(api.upload).not.toHaveBeenCalled();
    expect(api.send).not.toHaveBeenCalled();
  });
});
