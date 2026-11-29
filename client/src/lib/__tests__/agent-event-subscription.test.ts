import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { replayPendingAgentInteractions, subscribeAgentEvents } from "../agent-client";
import { useSessionStore } from "@/stores/session-store";

beforeEach(() => {
  vi.resetAllMocks();
  useSessionStore.setState(useSessionStore.getInitialState());
  vi.mocked(invoke).mockResolvedValue({ permissions: [], questions: [], folderTrustRequests: [], planApprovals: [] });
});

it("挂起快照等待期间已关闭的计划审批不会被旧快照复活", async () => {
  const listeners = new Map<string, (payload: unknown) => void>();
  const unlisten = vi.fn();
  vi.mocked(listen).mockImplementation(async (event, handler) => {
    listeners.set(event, payload => handler({ payload } as never));
    return unlisten;
  });
  let releaseSnapshot!: (value: unknown) => void;
  vi.mocked(invoke).mockImplementation(() => new Promise(resolve => { releaseSnapshot = resolve; }));
  const store = useSessionStore.getState();
  store.setSession("plan-session");
  const handlers: Parameters<typeof subscribeAgentEvents>[0] = { onUpdate: update => store.applyUpdate(update) };
  const stop = await subscribeAgentEvents(handlers);
  const replay = replayPendingAgentInteractions(handlers);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
  listeners.get("agent://update")?.({ sessionId: "plan-session", sessionUpdate: "plan_approval_resolved", requestId: "closed-plan" });
  releaseSnapshot({ permissions: [], questions: [], folderTrustRequests: [], planApprovals: [
    { sessionId: "plan-session", requestId: "closed-plan", toolCallId: "plan-tool", planContent: "历史快照" },
    { sessionId: "plan-session", requestId: "live-plan", toolCallId: "live-tool", planContent: "当前计划" },
  ] });
  await replay;
  try {
    expect(useSessionStore.getState().transcripts["plan-session"].planApprovals.map(p => p.requestId)).toEqual(["live-plan"]);
  } finally {
    stop();
  }
  expect(unlisten).toHaveBeenCalledTimes(1);
});

it("注册中途失败时解除先前监听，重试不会重复分发事件", async () => {
  const unlisten = vi.fn();
  vi.mocked(listen).mockResolvedValueOnce(unlisten).mockRejectedValueOnce(new Error("event unavailable"));
  await expect(subscribeAgentEvents({ onUpdate: vi.fn(), onComplete: vi.fn() })).rejects.toThrow("event unavailable");
  expect(unlisten).toHaveBeenCalledTimes(1);
});

it("初始化快照失败保留成功注册的事件监听直到正常退出", async () => {
  const unlisten = vi.fn();
  vi.mocked(listen).mockResolvedValue(unlisten);
  vi.mocked(invoke).mockRejectedValue(new Error("snapshot unavailable"));
  const handlers = { onComplete: vi.fn() };
  const stop = await subscribeAgentEvents(handlers);
  await replayPendingAgentInteractions(handlers);
  expect(unlisten).not.toHaveBeenCalled();
  stop();
  expect(unlisten).toHaveBeenCalledTimes(1);
});

it.each(["permission", "question"] as const)("注册 %s 请求监听时已能处理运行中引擎的关闭事件", async kind => {
  const listeners = new Map<string, (payload: unknown) => void>();
  const pending = new Set<string>();
  const opened = vi.fn((request: { requestId: string }) => { pending.add(request.requestId); });
  const closed = vi.fn((request: { requestId: string }) => { pending.delete(request.requestId); });
  const openEvent = `agent://${kind}`;
  const closeEvent = `${openEvent}-closed`;
  const request = { sessionId: "running", requestId: "closed-during-registration" };
  vi.mocked(listen).mockImplementation(async (event, handler) => {
    listeners.set(event, payload => handler({ payload } as never));
    if (event === openEvent) {
      listeners.get(openEvent)?.(request);
      listeners.get(closeEvent)?.(request);
    }
    return () => { listeners.delete(event); };
  });
  const handlers = kind === "permission"
    ? { onPermission: opened, onPermissionClosed: closed }
    : { onQuestion: opened, onQuestionClosed: closed };
  const stop = await subscribeAgentEvents(handlers);
  try {
    await replayPendingAgentInteractions(handlers);
    expect(opened).toHaveBeenCalledWith(request);
    expect(closed).toHaveBeenCalledWith(request);
    expect(pending.size).toBe(0);
  } finally {
    stop();
  }
});

it("销毁注册中的订阅时立即解除已有监听，并回收随后注册的监听", async () => {
  const controller = new AbortController();
  const onUpdate = vi.fn();
  const onComplete = vi.fn();
  const stopUpdates = vi.fn();
  const stopCompletions = vi.fn();
  let emitUpdate!: () => void;
  let registerCompletions!: () => void;
  vi.mocked(listen).mockImplementationOnce(async (event, handler) => {
    emitUpdate = () => handler({ event, id: 1, payload: { sessionId: "stale" } } as never);
    return stopUpdates;
  }).mockImplementationOnce(() => new Promise(resolve => {
    registerCompletions = () => resolve(stopCompletions);
  }));
  const subscribing = subscribeAgentEvents({ onUpdate, onComplete }, controller.signal);
  await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(2));
  controller.abort();
  emitUpdate(); // Native delivery was already queued when we unregistered.
  const stoppedImmediately = stopUpdates.mock.calls.length;
  registerCompletions();
  const stop = await subscribing;
  stop();
  expect(stoppedImmediately).toBe(1);
  expect(onUpdate).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  expect(stopUpdates).toHaveBeenCalledTimes(1);
  expect(stopCompletions).toHaveBeenCalledTimes(1);
});

it("退出后旧挂起快照不会向下一次初始化重新分发交互", async () => {
  const controller = new AbortController();
  const onPermission = vi.fn();
  const unlisten = vi.fn();
  vi.mocked(listen).mockResolvedValue(unlisten);
  let releaseSnapshot!: (value: unknown) => void;
  vi.mocked(invoke).mockImplementation(() => new Promise(resolve => { releaseSnapshot = resolve; }));
  const stop = await subscribeAgentEvents({ onPermission }, controller.signal);
  const replay = replayPendingAgentInteractions({ onPermission }, controller.signal);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
  controller.abort();
  releaseSnapshot({ permissions: [{ sessionId: "stale", requestId: "old-request" }], questions: [], folderTrustRequests: [], planApprovals: [] });
  await replay;
  stop();
  expect(onPermission).not.toHaveBeenCalled();
  expect(unlisten).toHaveBeenCalledTimes(1);
});
