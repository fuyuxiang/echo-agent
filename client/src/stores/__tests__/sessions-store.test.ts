import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/lib/session-status-persistence", () => ({
  persistSessionStatus: vi.fn(),
}));
import {
  getSideChatThread,
  useSessionsStore,
  HOME_DRAFT_KEY,
} from "../sessions-store";
import { persistSessionStatus } from "@/lib/session-status-persistence";

/**
 * Per-session Composer draft storage. The UI uses `drafts[sessionId]` (or a
 * sentinel key) so switching sessions preserves unsent textarea text. These
 * tests pin the store-level contract the Composer integration relies on:
 *  - setDraft upserts; empty string deletes (keeps the map tidy).
 *  - clearDraft removes one entry.
 *  - remove(sessionId) drops the matching draft too (no leak).
 *  - sentinel keys behave like ordinary keys.
 */
describe("sessions-store drafts", () => {
  it("删除后忽略迟到事件及目录快照，不复活会话或状态持久化", () => {
    const row = { sessionId: "late-deleted", cwd: "/workspace", title: "测试任务" };
    const store = useSessionsStore.getState();
    store.upsert(row);
    store.remove(row.sessionId);
    vi.mocked(persistSessionStatus).mockClear();
    store.upsert({ ...row, status: "working" });
    store.mergeSessions([row]);
    store.setIndependent([row]);
    expect(useSessionsStore.getState().independent).toEqual([]);
    expect(useSessionsStore.getState().pendingSessionPatches[row.sessionId]).toBeUndefined();
    expect(persistSessionStatus).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem("echoagent.session-controls.v1");
    // Reset the whole store between tests so drafts don't bleed across cases.
    useSessionsStore.setState({ deletedSessionIds: [],
      independent: [],
      workspaces: [],
      tasksOpen: true,
      projectsOpen: true,
      homeCwd: "",
      currentSessionId: null,
      loading: false,
      error: null,
      query: "",
      filterStatus: null,
      filterDate: null,
      pendingSessionPatches: {},
      drafts: {},
      draftReplyQuotes: {},
      sideChats: {},
    });
  });

  it("目录刷新不会把暂停/停止状态覆盖掉", () => {
    useSessionsStore.getState().setIndependent([
      { sessionId: "paused", title: "暂停任务", cwd: "/workspace", status: "paused" },
      { sessionId: "stopped", title: "停止任务", cwd: "/workspace", status: "stopped" },
    ]);
    useSessionsStore.getState().setIndependent([
      { sessionId: "paused", title: "暂停任务", cwd: "/workspace" },
      { sessionId: "stopped", title: "停止任务", cwd: "/workspace" },
    ]);
    expect(useSessionsStore.getState().independent.map((entry) => entry.status))
      .toEqual(["paused", "stopped"]);
  });

  it("状态迁移更新时间并交给原生侧持久化", () => {
    useSessionsStore.getState().setIndependent([
      {
        sessionId: "running",
        title: "执行任务",
        cwd: "/workspace",
        updatedAt: "2020-01-01T00:00:00.000Z",
      },
    ]);

    useSessionsStore.getState().upsert({ sessionId: "running", status: "working" });
    const updated = useSessionsStore.getState().independent[0];
    expect(updated.status).toBe("working");
    expect(new Date(updated.updatedAt ?? 0).getTime()).toBeGreaterThan(
      new Date("2020-01-01T00:00:00.000Z").getTime(),
    );
    expect(persistSessionStatus).toHaveBeenCalledWith(
      "running",
      "working",
      updated.updatedAt,
    );
  });

  it("setDraft 写入后可通过 drafts[id] 读回", () => {
    useSessionsStore.getState().setDraft("s1", "北京天气怎么样");
    expect(useSessionsStore.getState().drafts.s1).toBe("北京天气怎么样");
  });

  it("未发送的侧边权限独立保存，清空文字不丢失选择，创建后可以消费该草稿设置", () => {
    const store = useSessionsStore.getState();
    store.updateSideChat("parent-a", { draftPermissionMode: "auto", draft: "待发送" });
    store.updateSideChat("parent-b", { draftPermissionMode: "ask" });
    store.updateSideChat("parent-a", { draft: "" });
    const thread = (parent: string) => getSideChatThread(useSessionsStore.getState().sideChats[parent]);
    expect(thread("parent-a")).toMatchObject({ draftPermissionMode: "auto" });
    expect(JSON.parse(localStorage.getItem("echoagent.side-chats.v1")!).data["parent-a"].threads[0].draftPermissionMode).toBe("auto");
    expect(thread("parent-b")?.draftPermissionMode).toBe("ask");
    store.updateSideChat("parent-a", { childId: "child-a", draftPermissionMode: undefined });
    expect(thread("parent-a")?.draftPermissionMode).toBeUndefined();
    expect(thread("parent-a")?.childId).toBe("child-a");
  });

  it("setDraft 空字符串等价于删除(不残留空 key)", () => {
    useSessionsStore.getState().setDraft("s1", "hi");
    useSessionsStore.getState().setDraft("s1", "");
    expect(useSessionsStore.getState().drafts.s1).toBeUndefined();
    expect(Object.keys(useSessionsStore.getState().drafts)).not.toContain("s1");
  });

  it("setDraft 同值不产生新引用(避免无谓渲染)", () => {
    useSessionsStore.getState().setDraft("s1", "hi");
    const before = useSessionsStore.getState().drafts;
    useSessionsStore.getState().setDraft("s1", "hi");
    // 同值写入应返回 {} → drafts 引用不变。
    expect(useSessionsStore.getState().drafts).toBe(before);
  });

  it("clearDraft 删除指定草稿,缺失时无副作用", () => {
    useSessionsStore.getState().setDraft("s1", "hi");
    useSessionsStore.getState().clearDraft("s1");
    expect(useSessionsStore.getState().drafts.s1).toBeUndefined();
    // 缺失 key 不抛错。
    expect(() => useSessionsStore.getState().clearDraft("nope")).not.toThrow();
  });

  it("引用随草稿按会话持久化，清空草稿或删除会话时移除", () => {
    const store = useSessionsStore.getState();
    const excerpt = { id: "quote", text: "选中的回复" };
    store.updateDraftReplyQuotes("s1", () => [excerpt]);
    store.updateDraftReplyQuotes("s2", () => [excerpt]);
    expect(JSON.parse(localStorage.getItem("echoagent.draft-reply-quotes.v1")!).data).toEqual({
      s1: [excerpt], s2: [excerpt],
    });
    expect(useSessionsStore.getState().drafts).toEqual({});
    store.clearDraft("s1");
    expect(useSessionsStore.getState().draftReplyQuotes).toEqual({ s2: [excerpt] });
    store.remove("s2");
    store.updateDraftReplyQuotes("s2", () => [excerpt]);
    expect(useSessionsStore.getState().draftReplyQuotes).toEqual({});
  });

  it("remove(sessionId) 顺带清掉该会话的草稿", () => {
    // 先把会话挂进 任务 分组,并写入草稿。
    useSessionsStore.getState().setHomeCwd("/home");
    useSessionsStore.getState().upsert({ sessionId: "s1", cwd: "/home" });
    useSessionsStore.getState().setDraft("s1", "未发送的字");
    expect(useSessionsStore.getState().drafts.s1).toBe("未发送的字");

    useSessionsStore.getState().remove("s1");
    expect(useSessionsStore.getState().drafts.s1).toBeUndefined();
  });

  it("首页哨兵 key (__home__) 与普通 key 行为一致", () => {
    useSessionsStore.getState().setDraft(HOME_DRAFT_KEY, "首页草稿");
    expect(useSessionsStore.getState().drafts[HOME_DRAFT_KEY]).toBe("首页草稿");
    useSessionsStore.getState().clearDraft(HOME_DRAFT_KEY);
    expect(useSessionsStore.getState().drafts[HOME_DRAFT_KEY]).toBeUndefined();
  });

  it("新建条目兜底填 updatedAt(避免在侧边栏 recently-active 排序中沉底)", () => {
    useSessionsStore.getState().setHomeCwd("/home");
    // 调用方没传 updatedAt → store 应自动补一个,使新会话能置顶。
    useSessionsStore.getState().upsert({ sessionId: "fresh", cwd: "/home" });
    const entry = useSessionsStore
      .getState()
      .independent.find((x) => x.sessionId === "fresh");
    expect(entry?.updatedAt).toBeTruthy();

    // 调用方显式传了 updatedAt → 以调用方为准。
    useSessionsStore.getState().upsert({
      sessionId: "fresh2",
      cwd: "/home",
      updatedAt: "2020-01-01T00:00:00.000Z",
    });
    const entry2 = useSessionsStore
      .getState()
      .independent.find((x) => x.sessionId === "fresh2");
    expect(entry2?.updatedAt).toBe("2020-01-01T00:00:00.000Z");
  });

  it("未知 cwd 的 summary 先暂存，hydrate 后合并到完整任务目录", () => {
    useSessionsStore.getState().setHomeCwd("/home");
    useSessionsStore.getState().upsert({ sessionId: "remote", title: "事件标题" });
    expect(useSessionsStore.getState().independent).toHaveLength(0);
    expect(useSessionsStore.getState().pendingSessionPatches.remote?.title).toBe("事件标题");

    useSessionsStore.getState().mergeSessions([{
      sessionId: "remote",
      title: "原标题",
      cwd: "/workspace",
      currentModelId: "model-a",
    }]);
    expect(useSessionsStore.getState().independent[0]).toMatchObject({
      sessionId: "remote",
      title: "事件标题",
      cwd: "/workspace",
      currentModelId: "model-a",
    });
    expect(useSessionsStore.getState().pendingSessionPatches.remote).toBeUndefined();
  });

  it("在非默认工作目录新建的会话仍进入任务目录", () => {
    useSessionsStore.getState().setHomeCwd("/home");
    useSessionsStore.getState().upsert({
      sessionId: "workspace-new",
      title: "空间会话",
      cwd: "/workspace",
      currentModelId: "model-a",
    });
    expect(useSessionsStore.getState().independent[0]).toMatchObject({
      sessionId: "workspace-new",
      cwd: "/workspace",
      currentModelId: "model-a",
    });
    expect(useSessionsStore.getState().workspaces).toContainEqual(expect.objectContaining({
      cwd: "/workspace",
      sessionCount: 1,
    }));
  });

  it("删除会话同步修正工作目录计数", () => {
    useSessionsStore.setState({ deletedSessionIds: [],
      workspaces: [{ cwd: "/workspace", sessionCount: 2 }],
      independent: [{ sessionId: "s1", title: "one", cwd: "/workspace" }],
    });
    useSessionsStore.getState().remove("s1", "/workspace");
    expect(useSessionsStore.getState().independent).toEqual([]);
    expect(useSessionsStore.getState().workspaces[0].sessionCount).toBe(1);
  });

  it("切换默认工作目录不会改变已有任务的归属", () => {
    useSessionsStore.getState().setIndependent([
      { sessionId: "legacy", title: "旧任务", cwd: "/Users/alice" },
      { sessionId: "current", title: "新任务", cwd: "/Users/alice/Documents/EchoAgent" },
    ]);
    useSessionsStore.getState().setHomeCwd("/Users/alice/Documents/EchoAgent");

    expect(useSessionsStore.getState().independent.map((item) => item.sessionId))
      .toEqual(["legacy", "current"]);
  });
});
