import { describe, it, expect, beforeEach } from "vitest";
import {
  usePermissionStore,
  selectPermissionForSession,
} from "../permission-store";
import type { PermissionRequest } from "@/lib/types";

const resetStore = () => usePermissionStore.setState({ queues: {}, closedRequestIds: [], priorityRequestBySession: {} });

function makePerm(requestId: string, sessionId: string): PermissionRequest {
  return {
    requestId,
    sessionId,
    toolCallId: `tc-${requestId}`,
    toolKind: "run_terminal_command",
    title: `Run: echo ${requestId}`,
    rawInput: { command: `echo ${requestId}` },
    options: [{ optionId: `allow-${requestId}`, kind: "allow", title: "允许一次" }],
  };
}

describe("permission-store", () => {
  beforeEach(resetStore);

  it("request 入队到对应 sessionId", () => {
    usePermissionStore.getState().request(makePerm("r1", "s1"));
    expect(usePermissionStore.getState().queues["s1"]).toHaveLength(1);
    expect(usePermissionStore.getState().queues["s1"][0].requestId).toBe("r1");
  });

  it("同会话多个 request 按顺序排列", () => {
    const s = usePermissionStore.getState();
    s.request(makePerm("r1", "s1"));
    s.request(makePerm("r2", "s1"));
    s.request(makePerm("r3", "s1"));
    expect(usePermissionStore.getState().queues["s1"].map((q) => q.requestId)).toEqual(["r1", "r2", "r3"]);
  });

  it("通知点击会显示准确的待授权请求且不改变其他任务", () => {
    const store = usePermissionStore.getState();
    store.request(makePerm("r1", "s1"));
    store.request(makePerm("r2", "s1"));
    store.request(makePerm("r3", "s2"));
    expect(store.promote("r2", "s1")).toBe(true);
    expect(usePermissionStore.getState().queues.s1.map((request) => request.requestId)).toEqual(["r2", "r1"]);
    expect(usePermissionStore.getState().queues.s2[0].requestId).toBe("r3");
    expect(store.promote("resolved", "s1")).toBe(false);
  });

  it("系统通知比授权事件先到时，随后到达的准确请求仍会置顶", () => {
    const store = usePermissionStore.getState();
    store.request(makePerm("r1", "s1"));
    expect(store.promote("r2", "s1")).toBe(false);
    store.request(makePerm("r2", "s1"));
    expect(usePermissionStore.getState().queues.s1.map((request) => request.requestId)).toEqual(["r2", "r1"]);
    store.consumePriority("r2", "s1");
    expect(usePermissionStore.getState().priorityRequestBySession.s1).toBeUndefined();
  });

  it("已关闭的授权不会因迟到的通知点击再次出现", () => {
    const store = usePermissionStore.getState();
    store.close("r2", "s1");
    expect(store.promote("r2", "s1")).toBe(false);
    store.request(makePerm("r2", "s1"));
    expect(usePermissionStore.getState().queues.s1).toBeUndefined();
    expect(usePermissionStore.getState().priorityRequestBySession.s1).toBeUndefined();
  });

  it("重放同一 requestId 时不重复入队", () => {
    const request = makePerm("r1", "s1");
    usePermissionStore.getState().request(request);
    usePermissionStore.getState().request(request);
    expect(usePermissionStore.getState().queues.s1).toHaveLength(1);
  });

  it("不同会话隔离", () => {
    const s = usePermissionStore.getState();
    s.request(makePerm("r1", "s1"));
    s.request(makePerm("r2", "s2"));
    expect(usePermissionStore.getState().queues["s1"]).toHaveLength(1);
    expect(usePermissionStore.getState().queues["s2"]).toHaveLength(1);
  });

  it("sessionId 为空时兜底到 __global", () => {
    usePermissionStore.getState().request(makePerm("r1", ""));
    expect(usePermissionStore.getState().queues["__global"]).toHaveLength(1);
  });

  it("dismiss 指定 sessionId 只移除该会话中的", () => {
    const s = usePermissionStore.getState();
    s.request(makePerm("r1", "s1"));
    s.request(makePerm("r2", "s1"));
    s.request(makePerm("r3", "s2"));
    s.dismiss("r1", "s1");
    expect(usePermissionStore.getState().queues["s1"].map((q) => q.requestId)).toEqual(["r2"]);
    expect(usePermissionStore.getState().queues["s2"]).toHaveLength(1);
  });

  it("dismiss 不指定 sessionId 则从所有队列中移除", () => {
    const s = usePermissionStore.getState();
    s.request(makePerm("r1", "s1"));
    s.request(makePerm("r1", "s2")); // 同 requestId 在不同会话
    s.dismiss("r1");
    expect(usePermissionStore.getState().queues["s1"]).toHaveLength(0);
    expect(usePermissionStore.getState().queues["s2"]).toHaveLength(0);
  });

  it("dismiss 不存在的 requestId 无副作用", () => {
    usePermissionStore.getState().request(makePerm("r1", "s1"));
    usePermissionStore.getState().dismiss("nope", "s1");
    expect(usePermissionStore.getState().queues["s1"]).toHaveLength(1);
  });

  it("dismiss 不存在的 sessionId 无副作用", () => {
    usePermissionStore.getState().request(makePerm("r1", "s1"));
    usePermissionStore.getState().dismiss("r1", "no-such-session");
    expect(usePermissionStore.getState().queues["s1"]).toHaveLength(1);
  });

  it("后端关闭请求后延迟的入队事件不会让审批卡复活", () => {
    const store = usePermissionStore.getState();
    store.close("r1", "s1");
    usePermissionStore.getState().request(makePerm("r1", "s1"));
    expect(usePermissionStore.getState().queues["s1"]).toBeUndefined();
    expect(usePermissionStore.getState().closedRequestIds).toContain("r1");
  });

  it("后端关闭会立即移除已显示的审批卡", () => {
    const store = usePermissionStore.getState();
    store.request(makePerm("r1", "s1"));
    usePermissionStore.getState().close("r1", "s1");
    expect(usePermissionStore.getState().queues["s1"]).toHaveLength(0);
  });

  it("Agent 退出后清空所有失效请求", () => {
    const s = usePermissionStore.getState();
    s.request(makePerm("r1", "s1"));
    s.request(makePerm("r2", "s2"));
    s.clearAll();
    expect(usePermissionStore.getState().queues).toEqual({});
    expect(usePermissionStore.getState().closedRequestIds).toEqual([]);
  });

  it("删除会话时只清理该会话的待决权限", () => {
    const store = usePermissionStore.getState();
    store.request(makePerm("r1", "s1"));
    store.request(makePerm("r2", "s2"));
    store.clearSession("s1");
    expect(usePermissionStore.getState().queues.s1).toBeUndefined();
    expect(usePermissionStore.getState().queues.s2).toHaveLength(1);
  });
});

describe("selectPermissionForSession", () => {
  beforeEach(resetStore);

  it("获取各会话自己的队首及该请求的审批选项", () => {
    const s = usePermissionStore.getState();
    s.request(makePerm("r1", "s1"));
    s.request(makePerm("r2", "s1"));
    s.request(makePerm("r3", "s2"));
    const state = usePermissionStore.getState();
    expect(selectPermissionForSession("s1")(state)).toEqual(makePerm("r1", "s1"));
    expect(selectPermissionForSession("s2")(state)).toEqual(makePerm("r3", "s2"));
  });

  it("会话无 pending 返回 null", () => {
    expect(selectPermissionForSession("s1")(usePermissionStore.getState())).toBeNull();
  });

  it("sessionId 为 null 返回 null", () => {
    usePermissionStore.getState().request(makePerm("r1", "s1"));
    expect(selectPermissionForSession(null)(usePermissionStore.getState())).toBeNull();
  });
});
