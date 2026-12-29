import { beforeEach, describe, expect, it, vi } from "vitest";
import { projectsLoad, projectsSave } from "@/lib/agent-client";
import { useSessionsStore } from "@/stores/sessions-store";
import { flushProjectPersistence, hydrateProjectsFromBackend, useProjectsStore, type ProjectMeta } from "../projects-store";

vi.mock("@/lib/agent-client", () => ({
  projectsLoad: vi.fn().mockResolvedValue([]),
  projectsSave: vi.fn().mockResolvedValue(undefined),
}));

function project(id: string, name = id): ProjectMeta {
  return {
    id, name, createdAt: "2026-10-12T00:00:00Z", connectors: [], experts: [], skills: [],
    plans: [], tasks: [], assets: [], members: [], conversations: [],
  };
}

describe("project hydration concurrency", () => {
  beforeEach(() => {
    vi.mocked(projectsLoad).mockReset().mockResolvedValue([]);
    vi.mocked(projectsSave).mockReset().mockResolvedValue(undefined);
    localStorage.clear();
    useProjectsStore.setState({ projects: [project("p1")], persisting: false, persistError: null });
  });

  it("启动读取期间保留新增、重命名和后端独有项目并最终落盘", async () => {
    let resolve!: (projects: ProjectMeta[]) => void;
    vi.mocked(projectsLoad).mockReturnValue(new Promise((accept) => { resolve = accept; }));
    const hydration = hydrateProjectsFromBackend();
    useProjectsStore.getState().rename("p1", "用户刚修改的名称");
    const added = useProjectsStore.getState().add({ name: "启动时新建" });
    await Promise.resolve();
    await Promise.resolve();
    expect(projectsSave).not.toHaveBeenCalled();
    resolve([project("p1", "磁盘旧名称"), project("backend-only")]);
    await hydration;
    expect(useProjectsStore.getState().projects).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "p1", name: "用户刚修改的名称" }),
      expect.objectContaining({ id: added.id }),
      expect.objectContaining({ id: "backend-only" }),
    ]));
    const calls = vi.mocked(projectsSave).mock.calls;
    for (const [snapshot] of calls) {
      expect(snapshot).toContainEqual(expect.objectContaining({ id: "backend-only" }));
    }
    expect(calls[calls.length - 1]?.[0]).toEqual(useProjectsStore.getState().projects);
  });

  it("启动读取期间移入会话并更新标题，写入和重读都保留同项目的后端任务", async () => {
    const store = useProjectsStore.getState();
    const { createdAt } = store.projects[0];
    store.addConversation("p1", { sessionId: "active", title: "旧标题", createdAt });
    await flushProjectPersistence();
    const cached = useProjectsStore.getState().projects;
    const taskId = store.addTask("p1", "后端手工任务");
    store.addConversation("p1", { sessionId: "unseen", title: "后端会话", createdAt });
    store.updateTask("p1", "session:active", { status: "completed" });
    await flushProjectPersistence();
    const disk = useProjectsStore.getState().projects;
    useProjectsStore.setState({ projects: cached });
    vi.mocked(projectsSave).mockClear();

    let finishRead!: (projects: ProjectMeta[]) => void;
    vi.mocked(projectsLoad).mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
    const loading = hydrateProjectsFromBackend();
    const moving = store.moveSessionToProject("p1", {
      sessionId: "incoming", title: "移入任务", cwd: "/original", currentModelId: "m1",
    });
    store.updateConversationTitle("p1", "active", "新标题");
    finishRead(disk);
    await Promise.all([loading, moving]);

    const check = ([saved]: ProjectMeta[]) => {
      expect(saved.tasks).toHaveLength(4);
      expect(saved.tasks).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: taskId, title: "后端手工任务" }),
        expect.objectContaining({ sessionId: "unseen", title: "后端会话" }),
        expect.objectContaining({ sessionId: "active", title: "新标题", status: "completed" }),
        expect.objectContaining({ sessionId: "incoming", title: "移入任务" }),
      ]));
      expect(saved.conversations.map(c => c.sessionId)).toEqual(["incoming", "unseen", "active"]);
    };
    const writes = vi.mocked(projectsSave).mock.calls;
    expect(writes.length).toBeGreaterThan(0);
    for (const [snapshot] of writes) check(snapshot as ProjectMeta[]);
    vi.mocked(projectsLoad).mockResolvedValueOnce(structuredClone(writes[writes.length - 1][0]));
    useProjectsStore.setState({ projects: [] });
    await hydrateProjectsFromBackend();
    check(useProjectsStore.getState().projects);
  });

  it("恢复为空的后端目录不会被旧浏览器缓存回填", async () => {
    vi.mocked(projectsLoad).mockResolvedValueOnce([]);
    await hydrateProjectsFromBackend();
    expect(useProjectsStore.getState().projects).toEqual([]);
    expect(projectsSave).not.toHaveBeenCalled();
  });

  it("后端文件确实缺失时迁移旧项目缓存", async () => {
    vi.mocked(projectsLoad).mockResolvedValueOnce(null);
    await hydrateProjectsFromBackend();
    expect(projectsSave).toHaveBeenCalledExactlyOnceWith([project("p1")]);
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])("读取失败后重试合并本机编辑，先编辑：%s，存储已满：%s", async (editBeforeFailure, storageFull) => {
    const storage = storageFull ? vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("存储已满", "QuotaExceededError");
    }) : undefined;
    try {
      vi.mocked(projectsLoad).mockRejectedValueOnce(new Error("暂时无法读取项目目录"));
      const hydration = hydrateProjectsFromBackend();
      if (editBeforeFailure) useProjectsStore.getState().rename("p1", "本机改名");
      await expect(hydration).rejects.toThrow("暂时无法读取项目目录");
      if (!editBeforeFailure) useProjectsStore.getState().rename("p1", "本机改名");
      await expect(flushProjectPersistence()).rejects.toThrow("暂时无法读取项目目录");
      expect(projectsSave).not.toHaveBeenCalled();
      if (storageFull) expect(localStorage.getItem("echoagent.projects.pending-backend-sync")).toBeNull();

      vi.mocked(projectsLoad).mockRejectedValueOnce(new Error("项目目录仍不可读"));
      await expect(useProjectsStore.getState().retryPersist()).rejects.toThrow("项目目录仍不可读");
      expect(useProjectsStore.getState().projects[0].name).toBe("本机改名");

      vi.mocked(projectsLoad).mockResolvedValueOnce([
        { ...project("p1"), instructions: "后端已有指令" }, project("durable-only"),
      ]);
      await useProjectsStore.getState().retryPersist();
      expect(projectsSave).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ id: "p1", name: "本机改名", instructions: "后端已有指令" }),
        expect.objectContaining({ id: "durable-only" }),
      ]);
    } finally {
      storage?.mockRestore();
    }
  });

  it.each([false, true])("启动读取期间先改名再删除，首次移除项目的写入携带清理标记，存储已满：%s", async (storageFull) => {
    const storage = storageFull ? vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("存储已满", "QuotaExceededError");
    }) : undefined;
    try {
      const initial = [project("p1"), project("p2")];
      useProjectsStore.setState({ projects: initial });
      let resolve!: (projects: ProjectMeta[]) => void;
      vi.mocked(projectsLoad).mockReturnValue(new Promise((accept) => { resolve = accept; }));
      const hydration = hydrateProjectsFromBackend();
      useProjectsStore.getState().rename("p2", "已改名");
      const removal = useProjectsStore.getState().remove("p1");
      resolve([...initial, project("backend-only")]);
      await Promise.all([hydration, removal]);
      const firstRemoval = vi.mocked(projectsSave).mock.calls.find(([snapshot]) =>
        !snapshot.some(item => (item as ProjectMeta).id === "p1"));
      expect(firstRemoval?.[2]).toEqual(["p1"]);
      expect(useProjectsStore.getState().projects).toMatchObject([
        { id: "p2", name: "已改名" }, { id: "backend-only" },
      ]);
    } finally {
      storage?.mockRestore();
    }
  });

  it("恢复待同步的项目删除后清理本机草稿并保留组织讨论草稿", async () => {
    const drafts = useSessionsStore.getState();
    const localKeys = ["project-chat:p1", "project-chat:p1:request", "project:p1"];
    const sharedKey = "project-chat:org:p1";
    for (const key of [...localKeys, sharedKey]) drafts.setDraft(key, "草稿");
    useProjectsStore.setState({ projects: [] });
    localStorage.setItem("echoagent.projects.pending-backend-sync", "1");
    localStorage.setItem("echoagent.projects.pending-deletions", '["p1"]');
    try {
      await hydrateProjectsFromBackend();
      expect(projectsSave).toHaveBeenCalledWith([], undefined, ["p1"]);
      for (const key of localKeys) expect(useSessionsStore.getState().drafts[key]).toBeUndefined();
      expect(useSessionsStore.getState().drafts[sharedKey]).toBe("草稿");
      expect(localStorage.getItem("echoagent.projects.pending-deletions")).toBeNull();
    } finally {
      for (const key of [...localKeys, sharedKey]) drafts.clearDraft(key);
    }
  });

  it("启动读取期间解除共享会保留后端独有的组织关联与资料", async () => {
    const cached = { ...project("p1"), sharedProjects: { current: "deleted-project" } };
    useProjectsStore.setState({ projects: [cached] });
    let resolve!: (projects: ProjectMeta[]) => void;
    vi.mocked(projectsLoad).mockReturnValue(new Promise((accept) => { resolve = accept; }));
    const hydration = hydrateProjectsFromBackend();
    useProjectsStore.getState().detachDeletedSharedProject(new Set([cached.id]), "current", "deleted-project");
    const file = { id: "asset", name: "后端资料", kind: "file" as const };
    resolve([{ ...cached, sharedProjects: { ...cached.sharedProjects, other: "other-project" }, assets: [file] }]);
    await hydration;
    expect(useProjectsStore.getState().projects).toMatchObject([{
      sharedProjects: { other: "other-project" },
      deletedSharedProjects: { current: "deleted-project" },
      assets: [file],
    }]);
    expect(useProjectsStore.getState().projects[0].sharedProjects).not.toHaveProperty("current");
  });

  it("待同步缓存不会绕过正常写入队列导致旧快照覆盖新项目", async () => {
    localStorage.setItem("echoagent.projects.pending-backend-sync", "1");
    let finish!: () => void;
    vi.mocked(projectsSave).mockImplementationOnce(() => new Promise((accept) => { finish = accept; }));
    const hydration = hydrateProjectsFromBackend();
    await vi.waitFor(() => expect(projectsSave).toHaveBeenCalledTimes(1));
    useProjectsStore.getState().add({ name: "同步期间新建" });
    finish();
    await hydration;
    await flushProjectPersistence();
    const calls = vi.mocked(projectsSave).mock.calls;
    expect(calls[calls.length - 1]?.[0]).toEqual(useProjectsStore.getState().projects);
  });
});
