import { beforeEach, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("../tauri-kb-reader", async original => ({
  ...await original<object>(), isTauriAvailable: () => true,
}));
import { invoke } from "@tauri-apps/api/core";
import { agentDeleteSession, agentInit, agentLoadSession, agentRecoverSession, agentReloadSession, agentSessionLoadInFlight } from "../agent-client";
import { restoreKnowledgeTraces } from "../knowledge-traces-client";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { useSessionStore } from "@/stores/session-store";
import { useSubagentStore } from "@/stores/subagent-store";

beforeEach(() => {
  vi.mocked(invoke).mockReset().mockResolvedValue(null);
  useSessionStore.setState(useSessionStore.getInitialState());
  useSubagentStore.setState({ bySession: {} });
  useKnowledgeStore.setState({ turnTraces: {}, traceLoadErrors: {} });
});

const attachment = (modelId: string) => ({ modelId, activePromptId: null });
const nativeLoads = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "agent_recover_session");

it("连续打开同一会话共用一次原生回放，所有调用等待同一结果", async () => {
  let finish!: (value: ReturnType<typeof attachment>) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise(resolve => { finish = resolve as typeof finish; }));
  const loads = Array.from({ length: 6 }, () => agentLoadSession("shared-load", "/workspace"));
  expect(loads.every(load => load === loads[0])).toBe(true);
  expect(agentSessionLoadInFlight("shared-load")).toBe(true);
  await Promise.resolve();
  expect(invoke).toHaveBeenCalledExactlyOnceWith("agent_recover_session", { sessionId: "shared-load", cwd: "/workspace" });
  finish(attachment("model-a"));
  expect(await Promise.all(loads)).toEqual(Array(6).fill("model-a"));
  expect(invoke).toHaveBeenCalledWith("knowledge_traces_load", { sessionId: "shared-load", cursor: null });
  expect(agentSessionLoadInFlight("shared-load")).toBe(false);
  expect(useSessionStore.getState().transcripts["shared-load"]).toBeUndefined();
});

it("加载失败后释放请求，下次打开可以重试", async () => {
  vi.mocked(invoke).mockRejectedValueOnce(new Error("read failed")).mockResolvedValueOnce(attachment("model-b"));
  await expect(agentLoadSession("retry-load", "/workspace")).rejects.toThrow("read failed");
  expect(agentSessionLoadInFlight("retry-load")).toBe(false);
  await expect(agentLoadSession("retry-load", "/workspace")).resolves.toBe("model-b");
  expect(nativeLoads()).toHaveLength(2);
});

it("恢复加入正在进行的普通加载时仍能接收本轮活动身份", async () => {
  const sessionId = "recover-during-load";
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "agent_recover_session") return { modelId: "model-a", activePromptId: "running-turn" };
    return null;
  });
  const load = agentLoadSession(sessionId, "/workspace");
  await Promise.resolve();
  const recovery = agentRecoverSession(sessionId, "/workspace");
  await expect(load).resolves.toBe("model-a");
  await expect(recovery).resolves.toMatchObject({ modelId: "model-a", activePromptId: "running-turn" });
  expect(nativeLoads()).toHaveLength(1);
});

it("使用当前投影复用驻留会话，引擎切换后重新恢复", async () => {
  const id = "resident-history";
  const cwd = "/workspace";
  const store = useSessionStore.getState();
  store.setSession(id);
  store.applyUpdate({
    __sessionId: id, sessionUpdate: "turn_completed", prompt_id: "old", stop_reason: "end_turn",
    _meta: { eventId: "resident-history-29" },
  });
  vi.mocked(invoke).mockImplementation(async command => command === "agent_recover_session"
    ? { ...attachment("model-a"), residentSessionId: "first-actor" } : null);

  await agentRecoverSession(id, cwd);
  await agentRecoverSession(id, cwd);
  await agentRecoverSession(id, cwd, false, { forceReplay: true });
  await agentInit();
  await agentRecoverSession(id, cwd);

  expect(nativeLoads().map(([, args]) => args)).toEqual([
    { sessionId: id, cwd, cursor: "resident-history-29" },
    { sessionId: id, cwd, cursor: "resident-history-29", residentSessionId: "first-actor" },
    { sessionId: id, cwd, cursor: "resident-history-29" },
    { sessionId: id, cwd, cursor: "resident-history-29" },
  ]);
});

it("只读回放清除旧提示并跳过知识来源，发送恢复工作目录后才加载", async () => {
  const id = "history-only-traces";
  const cwd = "/workspace/Tasks/task";
  const trace = { selectedSources: ["personal"] };
  useKnowledgeStore.getState().setTraceLoadError(id, "上次读取失败");
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "agent_recover_session") {
      return { ...attachment("model-a"), historyOnly: !(args as { forSend?: boolean }).forSend };
    }
    if (command === "knowledge_traces_load") return { traces: { original: trace }, nextCursor: null };
    return null;
  });

  await agentRecoverSession(id, cwd);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("agent_recover_session", { sessionId: id, cwd });
  expect(useKnowledgeStore.getState().traceLoadErrors[id]).toBeUndefined();

  await agentRecoverSession(id, cwd, true);
  expect(invoke).toHaveBeenCalledWith("knowledge_traces_load", { sessionId: id, cursor: null });
  await vi.waitFor(() => expect(useKnowledgeStore.getState().turnTraces[id]).toEqual({ original: trace }));
});

it.each(["成功", "失败"])("切换为只读回放后忽略上一次知识来源请求迟到的%s结果", async outcome => {
  const id = `late-trace-${outcome}`;
  let finishTraces!: (page: unknown) => void;
  let rejectTraces!: (error: Error) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise((resolve, reject) => {
    finishTraces = resolve;
    rejectTraces = reject;
  })).mockResolvedValueOnce({ ...attachment("model-a"), historyOnly: true });
  const pending = restoreKnowledgeTraces(id);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("knowledge_traces_load", { sessionId: id, cursor: null }));
  await agentRecoverSession(id, "/workspace");
  if (outcome === "成功") finishTraces({ traces: { stale: { selectedSources: ["personal"] } }, nextCursor: null });
  else rejectTraces(new Error("当前会话尚未建立可信工作区绑定"));
  await pending;
  expect(useKnowledgeStore.getState().turnTraces[id]).toBeUndefined();
  expect(useKnowledgeStore.getState().traceLoadErrors[id]).toBeUndefined();
});

it("后台知识来源加载失败后，重开会话自动重读且不再提示旧错误", async () => {
  const id = "retry-background-traces";
  const trace = { selectedSources: ["organization"] };
  let finish!: () => void;
  vi.mocked(invoke)
    .mockResolvedValueOnce(attachment("model-a"))
    .mockRejectedValueOnce(new Error("读取失败"))
    .mockResolvedValueOnce(attachment("model-a"))
    .mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ traces: { original: trace }, nextCursor: null });
    }));
  await agentRecoverSession(id, "/workspace");
  await vi.waitFor(() => expect(useKnowledgeStore.getState().traceLoadErrors[id]).toBeTruthy());
  await agentRecoverSession(id, "/workspace");
  expect(useKnowledgeStore.getState().traceLoadErrors[id]).toBeUndefined();
  finish();
  await vi.waitFor(() => expect(useKnowledgeStore.getState().turnTraces[id]).toEqual({ original: trace }));
});

it("发送在只读历史加载结束后共用一次原会话恢复", async () => {
  const id = "missing-workspace";
  const cwd = "/workspace/Tasks/task";
  let finish!: () => void;
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command !== "agent_recover_session") return null;
    if ((args as { forSend?: boolean }).forSend) return attachment("model-a");
    return new Promise(resolve => {
      finish = () => resolve({ ...attachment("model-a"), historyOnly: true });
    });
  });
  const history = agentRecoverSession(id, cwd);
  const first = agentRecoverSession(id, cwd, true);
  const second = agentRecoverSession(id, cwd, true);
  await vi.waitFor(() => expect(nativeLoads()).toHaveLength(1));
  finish();
  await expect(history).resolves.toMatchObject({ historyOnly: true });
  await expect(Promise.all([first, second])).resolves.toEqual([attachment("model-a"), attachment("model-a")]);
  expect(nativeLoads()).toEqual([
    ["agent_recover_session", { sessionId: id, cwd }],
    ["agent_recover_session", { sessionId: id, cwd, forSend: true }],
  ]);
});

it("引擎重启后重新加载同一会话，旧回执无法返回旧模型或活动回合", async () => {
  const sessionId = "restart-during-replay";
  const cwd = "/workspace";
  let finish!: (value: { modelId: string; activePromptId: string }) => void;
  let attempts = 0;
  vi.mocked(invoke).mockImplementation(async command => {
    if (command !== "agent_recover_session") return null;
    if (++attempts === 1) return new Promise(resolve => { finish = resolve as typeof finish; });
    return { modelId: "new-model", activePromptId: "current-turn" };
  });

  const previous = agentLoadSession(sessionId, cwd).catch(error => error);
  await vi.waitFor(() => expect(nativeLoads()).toHaveLength(1));
  await agentInit();
  const current = agentRecoverSession(sessionId, cwd);
  finish({ modelId: "old-model", activePromptId: "retired-turn" });

  expect(await current).toEqual({ modelId: "new-model", activePromptId: "current-turn" });
  expect(await previous).toMatchObject({ message: expect.stringContaining("引擎") });
  expect(nativeLoads()).toHaveLength(2);
});

it("历史引用读取期间重开会话会读取当前模型，引用继续使用同一请求", async () => {
  let finishTraces!: (value: null) => void;
  const id = "reopen-with-pending-citations";
  let model = "model-a";
  vi.mocked(invoke).mockImplementation(async command => command === "knowledge_traces_load"
    ? new Promise(resolve => { finishTraces = resolve; }) : attachment(model));
  await expect(agentLoadSession(id, "/workspace")).resolves.toBe("model-a");
  expect(agentSessionLoadInFlight(id)).toBe(false);
  const traces = restoreKnowledgeTraces(id);
  model = "model-b";
  await expect(agentLoadSession(id, "/workspace")).resolves.toBe("model-b");
  expect(nativeLoads()).toHaveLength(2);
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "knowledge_traces_load")).toHaveLength(1);
  finishTraces(null);
  await traces;
});

it("恢复中断后保留已显示历史，重试时读取完整历史", async () => {
  const id = "partial-replay";
  const store = useSessionStore.getState();
  store.setSession(id);
  const replay = (text: string, eventId: string) => store.applyUpdate({ __sessionId: id,
    sessionUpdate: "agent_message_chunk", content: { type: "text", text },
    _meta: { eventId, promptId: "turn", isReplay: true } });
  vi.mocked(invoke).mockImplementationOnce(async () => {
    replay("已显示", "first");
    throw new Error("历史回放中断");
  }).mockImplementationOnce(async () => {
    replay("已显示", "first");
    replay("余下历史", "second");
    return attachment("model-a");
  });
  await expect(agentLoadSession(id, "/workspace")).rejects.toThrow("历史回放中断");
  expect(useSessionStore.getState().messages).toMatchObject([{ parts: [{ text: "已显示" }] }]);
  store.setSession(id);
  await agentLoadSession(id, "/workspace");
  expect(useSessionStore.getState().messages).toMatchObject([{ parts: [{ text: "已显示余下历史" }] }]);
});

it("失效的增量游标会用完整回放重建无活动的会话缓存", async () => {
  const id = "expired-cursor";
  const store = useSessionStore.getState();
  store.setSession(id);
  const reply = (text: string, promptId: string, isReplay = false) => store.applyUpdate({
    __sessionId: id, sessionUpdate: "agent_message_chunk", content: { type: "text", text },
    _meta: { promptId, isReplay },
  });
  reply("旧分支", "old");
  store.applyUpdate({
    __sessionId: id, sessionUpdate: "turn_completed", prompt_id: "old", stop_reason: "end_turn",
    _meta: { eventId: "expired-cursor-29" },
  });
  let attempts = 0;
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command !== "agent_recover_session") return null;
    reply("新分支", "new", true);
    return {
      modelId: "model-a",
      activePromptId: null,
      ...(attempts++ === 0 ? { cursorRejected: true } : {}),
    };
  });
  await expect(agentRecoverSession(id, "/workspace")).resolves.toMatchObject({ modelId: "model-a", activePromptId: null });
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "agent_recover_session")).toEqual([
    ["agent_recover_session", { sessionId: id, cwd: "/workspace", cursor: "expired-cursor-29" }],
    ["agent_recover_session", { sessionId: id, cwd: "/workspace" }],
  ]);
  expect(useSessionStore.getState().messages).toMatchObject([{ parts: [{ text: "新分支" }] }]);
});

it.each([false, true])("回退历史等待旧回放结束后重新读取，旧回放失败=%s", async failOldLoad => {
  const store = useSessionStore.getState();
  store.setSession("reload-history");
  store.pushAssistant("已经失效的旧回复");
  let finish!: (value: ReturnType<typeof attachment>) => void;
  let reject!: (error: Error) => void;
  let firstLoad = true;
  vi.mocked(invoke).mockImplementation(async command => {
    if (command !== "agent_recover_session") return null;
    if (firstLoad) {
      firstLoad = false;
      return new Promise((resolve, fail) => { finish = resolve as typeof finish; reject = fail; });
    }
    store.applyUpdate({ __sessionId: "reload-history", sessionUpdate: "agent_message_chunk", content: { type: "text", text: "重写后的真实历史" }, _meta: { eventId: "rewritten-event", promptId: "rewritten-prompt", isReplay: true } });
    useSubagentStore.getState().applyEvent({ sessionId: "reload-history", phase: "finished", subagentId: "rewritten-child", status: "completed", output: "最新证据" });
    return attachment("new-model");
  });
  const old = agentLoadSession("reload-history", "/workspace").catch(() => null);
  const reloaded = agentReloadSession("reload-history", "/workspace");
  await Promise.resolve();
  expect(nativeLoads()).toHaveLength(1);
  // Replacing a background projection must not steal the user's current page.
  store.setSession("other");
  if (failOldLoad) reject(new Error("旧快照读取失败")); else finish(attachment("old-model"));
  await old;
  await expect(reloaded).resolves.toBe("new-model");
  expect(nativeLoads()).toHaveLength(2);
  expect(useSessionStore.getState().sessionId).toBe("other");
  expect(useSessionStore.getState().transcripts["reload-history"].messages).toMatchObject([
    { role: "assistant", parts: [{ kind: "text", text: "重写后的真实历史" }] },
  ]);
  expect(useSubagentStore.getState().getForSession("reload-history")).toMatchObject([{ id: "rewritten-child", output: "最新证据" }]);
  expect(agentSessionLoadInFlight("reload-history")).toBe(false);
});

it.each(["回退", "删除"])("%s后丢弃迟到的历史来源结果", async (operation) => {
  let finishOldPage!: (value: unknown) => void;
  let firstPage = true;
  const trace = { selectedSources: ["personal"] };
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "agent_recover_session") return attachment("model-a");
    if (command === "agent_delete_session") return { memorySummariesDeleted: 0 };
    if (firstPage) {
      firstPage = false;
      return new Promise(resolve => { finishOldPage = resolve; });
    }
    return { traces: { current: trace }, nextCursor: null };
  });
  const id = `trace-invalidation-${operation}`;
  await agentLoadSession(id, "/workspace");
  const oldTraces = restoreKnowledgeTraces(id);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("knowledge_traces_load", { sessionId: id, cursor: null }));
  if (operation === "回退") {
    await agentReloadSession(id, "/workspace");
    await restoreKnowledgeTraces(id);
  } else {
    await agentDeleteSession(id, "/workspace");
  }
  finishOldPage({ traces: { stale: trace }, nextCursor: null });
  await oldTraces;
  expect(useKnowledgeStore.getState().turnTraces[id]).toEqual(operation === "回退" ? { current: trace } : undefined);
});

it("正在加载的会话不会被其他工作目录劫持，不同会话可以独立加载", async () => {
  let finish!: (value: ReturnType<typeof attachment>) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise(resolve => { finish = resolve as typeof finish; })).mockResolvedValueOnce(attachment("other-model"));
  const first = agentLoadSession("owned-load", "/original");
  await expect(agentLoadSession("owned-load", "/different")).rejects.toThrow("绑定的工作目录");
  await expect(agentLoadSession("other-load", "/different")).resolves.toBe("other-model");
  expect(agentSessionLoadInFlight("owned-load")).toBe(true);
  finish(attachment("original-model"));
  await first;
});
