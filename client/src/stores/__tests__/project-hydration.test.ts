import { beforeEach, describe, expect, it, vi } from "vitest";
import { projectsLoad, projectsSave } from "@/lib/agent-client";
import { useSessionsStore } from "@/stores/sessions-store";
import { flushProjectPersistence, hydrateProjectsFromBackend, resolveProjectMerge, useProjectsStore, type ProjectMeta } from "../projects-store";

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

  it("已读过的版本化目录消失时，不能以首次迁移名义静默恢复并发编辑", async () => {
    vi.mocked(projectsLoad).mockResolvedValueOnce({projects:[project("p1")], revision:"v1"})
      .mockResolvedValueOnce({projects:null, revision:"missing"})
      .mockResolvedValueOnce({projects:null, revision:"missing"});
    vi.mocked(projectsSave).mockResolvedValue("v2");
    await hydrateProjectsFromBackend();
    const read = hydrateProjectsFromBackend();
    useProjectsStore.getState().rename("p1", "待合并改名");
    await expect(read).rejects.toThrow("并发修改");
    await expect(flushProjectPersistence()).rejects.toThrow("并发修改");
    expect(projectsSave).not.toHaveBeenCalled();
    const conflict = useProjectsStore.getState().mergeConflict!;
    expect(conflict.deletedSide).toBe("disk");
    await resolveProjectMerge(conflict, "local");
    expect(useProjectsStore.getState().projects[0].name).toBe("待合并改名");
    expect(projectsSave).toHaveBeenCalledOnce();
    vi.mocked(projectsLoad).mockResolvedValueOnce([]);
    await hydrateProjectsFromBackend();
  });

  it("缺少创建时间的旧项目不会在用户确认时生成新冲突", async () => {
    const legacy = { ...project("p1","旧项目"), createdAt:undefined };
    vi.mocked(projectsLoad).mockResolvedValue([legacy]);
    const read = hydrateProjectsFromBackend();
    const remove = useProjectsStore.getState().remove("p1");
    await Promise.allSettled([read, remove]);
    const conflict = useProjectsStore.getState().mergeConflict!;
    expect(conflict.deletedSide).toBe("local");
    await new Promise(resolve => setTimeout(resolve, 5));
    await resolveProjectMerge(conflict, "disk");
    expect(useProjectsStore.getState().projects[0].name).toBe("旧项目");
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

  const file = (id:string, name = id) => ({id, name, kind:"file" as const});
  it("确认窗口打开期间目录已经刷新，旧确认不能删除新资料", async () => {
    const before = useProjectsStore.getState().projects[0];
    vi.mocked(projectsLoad).mockResolvedValueOnce([{...before,assets:[file("H")]}]);
    await hydrateProjectsFromBackend();
    await expect(useProjectsStore.getState().remove(before.id, before)).rejects.toThrow("重新确认");
    expect(projectsSave).not.toHaveBeenCalled();
  });
  it.each(["disk", "local"] as const)("按旧目录删除时遇到磁盘新增资料，确认前不得清理，选择 %s", async choice => {
    const base = {...project("p1"),assets:[file("F")]};
    const disk = {...base,assets:[file("H"),file("F")]};
    useProjectsStore.setState({projects:[base]});
    useSessionsStore.getState().setDraft("project:p1","保留草稿");
    vi.mocked(projectsLoad).mockResolvedValue({projects:[disk],revision:"v2"});
    vi.mocked(projectsSave).mockResolvedValue("v4");
    const reading = hydrateProjectsFromBackend();
    const removal = useProjectsStore.getState().remove("p1");
    const settled = await Promise.allSettled([reading,removal]);
    expect(settled.map(result=>result.status)).toEqual(["rejected","rejected"]);
    expect(projectsSave).not.toHaveBeenCalled();
    const conflict = useProjectsStore.getState().mergeConflict!;
    expect(conflict.local).toContain("已删除");
    expect(conflict.disk).toContain("H");
    expect(useSessionsStore.getState().drafts["project:p1"]).toBe("保留草稿");
    // The disk changes again while the decision is visible.
    vi.mocked(projectsLoad).mockResolvedValue({projects:[{...disk,assets:[...disk.assets,file("J")]}],revision:"v3"});
    await expect(resolveProjectMerge(conflict, "local")).rejects.toThrow("并发修改");
    expect(projectsSave).not.toHaveBeenCalled();
    await resolveProjectMerge(useProjectsStore.getState().mergeConflict!,choice);
    const [rows,,removed,revision]=vi.mocked(projectsSave).mock.lastCall!;
    expect(revision).toBe("v3");
    expect(removed).toEqual(choice==="local"?["p1"]:[]);
    expect(rows).toHaveLength(choice==="local"?0:1);
    expect(useSessionsStore.getState().drafts["project:p1"]).toBe(choice==="local"?undefined:"保留草稿");
    expect(localStorage.getItem("echoagent.projects.pending-deletions")).toBeNull();
    vi.mocked(projectsLoad).mockResolvedValue({projects:rows,revision:"v4"});
    await hydrateProjectsFromBackend();
    expect(useProjectsStore.getState().projects[0]?.assets.map(x=>x.id)).toEqual(choice==="disk"?["H","F","J"]:undefined);
    useSessionsStore.getState().clearDraft("project:p1");
  });

  it("磁盘已删除时本地新增资料不得自动复活项目",async()=>{
    const base={...project("p1"),assets:[file("F")]};
    useProjectsStore.setState({projects:[base]});
    vi.mocked(projectsLoad).mockResolvedValue({projects:[],revision:"v2"});
    vi.mocked(projectsSave).mockResolvedValue("v3");
    const reading=hydrateProjectsFromBackend();
    useProjectsStore.getState().addAsset("p1",file("G"));
    await expect(reading).rejects.toThrow("并发修改");
    await expect(flushProjectPersistence()).rejects.toThrow("并发修改");
    expect(projectsSave).not.toHaveBeenCalled();
    const conflict=useProjectsStore.getState().mergeConflict!;
    expect(conflict.local).toContain("G");
    expect(conflict.disk).toContain("已删除");
    await resolveProjectMerge(conflict,"disk");
    expect(useProjectsStore.getState().projects).toEqual([]);
    expect(projectsSave).toHaveBeenCalledWith([],undefined,[],"v2");
  });

  it("旧版未存基准的待删标记不能授权清理现有项目",async()=>{
    localStorage.setItem("echoagent.projects.pending-backend-sync","1");
    localStorage.setItem("echoagent.projects.pending-deletions",'["p1"]');
    useProjectsStore.setState({projects:[]});
    vi.mocked(projectsLoad).mockResolvedValue([{...project("p1"),assets:[file("H")]}]);
    await expect(hydrateProjectsFromBackend()).rejects.toThrow("并发修改");
    expect(projectsSave).not.toHaveBeenCalled();
    await resolveProjectMerge(useProjectsStore.getState().mergeConflict!,"disk");
    expect(localStorage.getItem("echoagent.projects.pending-deletions")).toBeNull();
  });
  it.each([false,true])("并发添加的资料、决策、活动、配置和定时工作在写回和重启后都保留，读取失败后重试 %s", async failed => {
    const base = {...project("p1"),assets:[file("F")],automationIds:["a"]};
    useProjectsStore.setState({projects:[base]});
    const disk = {...base,assets:[file("H"),file("F")],skills:[{id:"disk",name:"磁盘技能"}],automationIds:["a","b"],
      activity:[{id:"disk",content:"磁盘记录",createdAt:base.createdAt,kind:"comment" as const}],
      decisions:[{id:"disk",content:"磁盘决定",rationale:"",status:"active" as const,createdAt:base.createdAt,updatedAt:base.createdAt}]};
    if (failed) vi.mocked(projectsLoad).mockRejectedValueOnce(new Error("读取中断"));
    vi.mocked(projectsLoad).mockResolvedValueOnce([disk]);
    const loading = hydrateProjectsFromBackend();
    const store = useProjectsStore.getState();
    store.addAsset("p1", file("G"));
    store.recordActivity("p1",{kind:"comment",content:"本地记录"});
    store.saveDecision("p1",{content:"本地决定",rationale:""});
    store.updateConfig("p1",{skills:[{id:"local",name:"本地技能"}],automationIds:["a","c"]});
    if (failed) {
      await expect(loading).rejects.toThrow("读取中断");
      await expect(flushProjectPersistence()).rejects.toThrow("读取中断");
      expect(projectsSave).not.toHaveBeenCalled();
      await store.retryPersist();
    } else await loading;
    const saved = vi.mocked(projectsSave).mock.lastCall![0];
    vi.mocked(projectsLoad).mockResolvedValueOnce(structuredClone(saved));
    useProjectsStore.setState({projects:[]});
    await hydrateProjectsFromBackend();
    const restored = useProjectsStore.getState().projects[0];
    expect(restored.assets.map(row=>row.name).sort()).toEqual(["F","G","H"]);
    expect(restored.decisions?.map(row=>row.content)).toEqual(["本地决定","磁盘决定"]);
    expect(restored.activity?.map(row=>row.content)).toEqual(["本地记录","磁盘记录"]);
    expect(restored.skills.map(row=>row.id)).toEqual(["disk","local"]);
    expect(restored.automationIds).toEqual(["a","b","c"]);
  });

  it.each(["edit","delete","delete-disk"])("同一 ID 两端修改时保留双方并等用户核对，操作 %s", async mode => {
    const base = {...project("p1"),assets:[file("F")]};
    const local = {...base, assets:mode==="delete"?[]:[file("F","本机内容")]};
    const disk = {...base, assets:mode==="delete-disk"?[file("H")]:[file("H"), file("F","磁盘内容")]};
    localStorage.setItem("echoagent.projects.pending-backend-sync","1");
    localStorage.setItem("echoagent.projects.hydration-base",JSON.stringify([base]));
    useProjectsStore.setState({projects:[local]});
    vi.mocked(projectsLoad).mockResolvedValue([disk]);
    await expect(hydrateProjectsFromBackend()).rejects.toThrow("并发修改");
    expect(projectsSave).not.toHaveBeenCalled();
    const conflict = useProjectsStore.getState().mergeConflict!;
    expect(conflict.local).toContain(mode==="delete"?"已删除":"本机内容");
    expect(conflict.disk).toContain(mode==="delete-disk"?"已删除":"磁盘内容");
    expect(useProjectsStore.getState().projects).toEqual([local]);
    const chooseDisk = mode==="delete";
    await resolveProjectMerge(conflict,chooseDisk?"disk":"local");
    expect(useProjectsStore.getState().projects[0].assets.map(row=>row.name)).toEqual(["H",chooseDisk?"磁盘内容":"本机内容"]);
    expect(useProjectsStore.getState().mergeConflict).toBeUndefined();
    expect(projectsSave).toHaveBeenCalledTimes(1);
  });

  it("写回前目录版本变化时保留基准，新读后按最新版本写回并串行推进版本", async () => {
    const base = {...project("p1"),assets:[file("F")]};
    vi.mocked(projectsLoad).mockResolvedValueOnce({projects:[base],revision:"v1"});
    await hydrateProjectsFromBackend();
    vi.mocked(projectsSave).mockRejectedValueOnce(new Error("PROJECT_CATALOG_CHANGED:目录已变化"));
    const store = useProjectsStore.getState();
    store.addAsset("p1",file("G"));
    await expect(flushProjectPersistence()).rejects.toThrow("目录已变化");
    expect(vi.mocked(projectsSave).mock.calls[0][3]).toBe("v1");
    expect(localStorage.getItem("echoagent.projects.hydration-base")).toContain('"id":"F"');
    vi.mocked(projectsLoad).mockResolvedValueOnce({projects:[{...base,assets:[file("H"),file("F")]}],revision:"v2"});
    vi.mocked(projectsSave).mockResolvedValueOnce("v3").mockResolvedValueOnce("v4");
    await store.retryPersist();
    store.rename("p1","更新项目");
    await flushProjectPersistence();
    expect(vi.mocked(projectsSave).mock.calls.map(args => args[3])).toEqual(["v1","v2","v3"]);
    expect(useProjectsStore.getState().projects[0].assets.map(row=>row.name).sort()).toEqual(["F","G","H"]);
    expect(localStorage.getItem("echoagent.projects.hydration-base")).toBeNull();
  });
});
