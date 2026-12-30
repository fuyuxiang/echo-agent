import { describe, it, expect, beforeEach } from "vitest";
import { sessionControlReceiptState, useSessionStore } from "../session-store";
import { useMessageQueueStore } from "../message-queue-store";
import { collectSessionArtifacts } from "@/lib/session-artifacts";
import { partitionAssistantParts } from "@/lib/execution-process";
import { buildSessionMarkdown } from "@/lib/export-markdown";
import { extractPlainText } from "@/lib/extract-text";
import { toolExecutionState } from "@/lib/tool-execution-state";
import type { AcpContentBlock, AcpSessionUpdate, HostSessionUpdate, PromptComplete } from "@/lib/types";

/**
 * Per-session transcript store. The whole point of this refactor is that
 * switching sessions must NOT lose the locally-optimistic user bubbles, and a
 * session that keeps streaming in the background must keep accumulating into
 * its own transcript so a switch-back shows the full, live state.
 *
 * We feed `applyUpdate` plain objects shaped like the wire payload: a
 * `sessionUpdate` tag + `content`/fields, plus the side-channel `__sessionId`
 * the bridge attaches.
 */

const resetStore = () => {
  localStorage.removeItem("echoagent.session-controls.v1");
  useSessionStore.setState({
    sessionId: null,
    transcripts: {},
    messages: [],
    streaming: false,
    sendNowPending: false,
    streamingMessageId: null,
    usage: {},
    plan: null,
    planRevisionDirty: false,
    planApproval: null,
    control: undefined,
    error: null,
    planMode: false,
  });
};

// Current wire payloads remain checked against the real ACP subset.
const chunk = (text: string, sid: string) =>
  ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    __sessionId: sid,
  }) satisfies AcpSessionUpdate;

const userChunk = (
  content: AcpContentBlock,
  sid: string,
  promptIndex = 0,
) =>
  ({
    sessionUpdate: "user_message_chunk",
    content,
    _meta: { promptIndex },
    __sessionId: sid,
  }) satisfies AcpSessionUpdate;

const complete = (sid: string, totalTokens = 0) =>
  ({
    sessionId: sid,
    promptId: "",
    stopReason: "end_turn",
    usage: { totalTokens },
  }) satisfies PromptComplete;

const textOf = (idx: number) => {
  const m = useSessionStore.getState().messages[idx];
  return userMessageTextForTest(m);
};

const userMessageTextForTest = (m: ReturnType<typeof useSessionStore.getState>["messages"][number]) => {
  return m.parts
    .filter((p) => p.kind === "text")
    .map((p) => (p as { text: string }).text)
    .join("");
};

describe("session-store transcripts", () => {
  beforeEach(resetStore);

  it("shows retry progress only for the matching live prompt and clears it on recovery", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "active");
    const retry = {
      sessionUpdate: "model_retry",
      __sessionId: "A",
      attempt: 1,
      maxRetries: 3,
      kind: "http_status",
      statusCode: 503,
      backoffMs: 2000,
    } satisfies HostSessionUpdate;
    const current = () => {
      const { messages } = useSessionStore.getState();
      return messages[messages.length - 1]?.modelRetry;
    };
    store.applyUpdate({ ...retry, _meta: { promptId: "superseded" } });
    store.applyUpdate({ ...retry, _meta: { promptId: "active", isReplay: true } });
    expect(current()).toBeUndefined();
    store.applyUpdate({ ...retry, _meta: { promptId: "active" } });
    expect(current()).toMatchObject({ attempt: 1, maxRetries: 3, statusCode: 503, nextAttemptAt: expect.any(Number) });
    store.applyUpdate({ ...chunk("已恢复", "A"), _meta: { promptId: "active" } });
    expect(current()).toBeUndefined();
  });

  it("retains the actual terminal model status on durable replay", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.applyUpdate({
      sessionUpdate: "turn_completed", __sessionId: "A", promptId: "failed",
      stopReason: "error", _meta: { isReplay: true, modelStatusCode: 503 },
    } satisfies HostSessionUpdate);
    const { messages } = useSessionStore.getState();
    expect(messages[messages.length - 1]).toMatchObject({
      promptId: "failed", complete: true, stopReason: "error", modelStatusCode: 503,
    });
  });

  it("shows the semantic result of a completed Office verification tool", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "verify");
    store.applyUpdate({
      sessionUpdate: "tool_call", __sessionId: "A", toolCallId: "file-check", title: "核对文件",
      _meta: { promptId: "verify" },
    });
    store.applyUpdate({
      sessionUpdate: "tool_call_update", __sessionId: "A", toolCallId: "file-check",
      status: "completed", _meta: { promptId: "verify" },
      rawOutput: { type: "MCP", server_name: "echoagent-office", tool_name: "echoagent-office__office_verify", output: {
        OkayOutput: JSON.stringify({
          verified: false, status: "document_verification_inconclusive", pdfPagesRequiringVisualReview: [2, 3],
        }),
      } },
    });
    const { messages } = useSessionStore.getState();
    const part = messages[messages.length - 1]?.parts.find(part => part.kind === "tool_call");
    if (part?.kind !== "tool_call") throw new Error("expected tool card");
    expect(part.toolCall.documentVerification?.pdfPagesRequiringVisualReview).toEqual([2, 3]);
    expect(toolExecutionState(part.toolCall)).toMatchObject({ state: "pending", label: "需要视觉复核" });
  });

  it("changes a historical turn only on its native edit receipt, preserving the prefix and queue identity", () => {
    const store = useSessionStore.getState();
    const queue = useMessageQueueStore.getState();
    store.setSession("A");
    for (const [promptIndex, promptId] of ["prefix", "original", "later"].entries()) {
      const meta = { promptIndex, promptId };
      store.applyUpdate({ ...userChunk({ type: "text", text: promptId }, "A", promptIndex), _meta: meta });
      store.applyUpdate({ ...chunk(`${promptId} reply`, "A"), _meta: meta });
      store.markComplete({ ...complete("A"), promptId });
    }
    const editTarget = { targetPromptIndex: 1, sourcePromptId: "original" };
    const draft = queue.enqueue("A", "revised", [], undefined, "paused", undefined, editTarget);
    queue.claimById("A", draft, "replacement", "paused");
    store.startStreaming("A", "replacement");
    expect(useSessionStore.getState().messages.slice(0, -1).map(userMessageTextForTest))
      .toEqual(["prefix", "prefix reply", "original", "original reply", "later", "later reply"]);

    const update = {
      ...userChunk({ type: "text", text: "revised" }, "A", 1),
      _meta: { promptId: "replacement", promptIndex: 1, desktopEditedFrom: { sourcePromptIndex: 1, sourcePromptId: "original" } },
    };
    store.applyUpdate(update);
    store.applyUpdate(update);
    store.applyUpdate({ ...chunk("late update", "A"), _meta: { promptId: "later" } });
    expect(store.markComplete({ ...complete("A"), promptId: "original", stopReason: "error" })).toBe(false);
    expect(useSessionStore.getState().messages.map(userMessageTextForTest)).toEqual(["prefix", "prefix reply", "revised", ""]);
    expect(queue.getQueue("A")).toMatchObject([{ id: draft, status: "accepted", promptId: "replacement" }]);
    queue.clear("A");
  });

  it("keeps historical messages when the edit is rejected before admission", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.applyUpdate(userChunk({ type: "text", text: "original" }, "A"));
    const original = useSessionStore.getState().messages;
    store.startStreaming("A", "replacement");
    expect(store.rejectPendingEdit("A", "different-prompt")).toBe(false);
    expect(store.rejectPendingEdit("A", "replacement")).toBe(true);
    expect(useSessionStore.getState()).toMatchObject({ messages: original, streaming: false });
  });

  it("preserves a Send Now hand-off when an edit admission arrives during the hand-off", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.applyUpdate({ ...userChunk({ type: "text", text: "original" }, "A"), _meta: { promptIndex: 0, promptId: "original" } });
    store.startStreaming("A", "edit");
    store.requestSendNow("next", "A");
    store.applyUpdate({
      ...userChunk({ type: "text", text: "edited" }, "A"),
      _meta: { promptId: "edit", promptIndex: 0, desktopEditedFrom: { sourcePromptIndex: 0, sourcePromptId: "original" } },
    });
    expect(useSessionStore.getState().transcripts.A.pendingSendNowPromptId).toBe("next");
    store.markComplete({ ...complete("A"), promptId: "edit", stopReason: "cancelled", cancelTrigger: "send_now" });
    store.applyUpdate({ ...userChunk({ type: "text", text: "next" }, "A", 1), _meta: { promptIndex: 1, promptId: "next" } });
    const messages = useSessionStore.getState().messages;
    expect(messages.filter(message => message.role === "user").map(userMessageTextForTest))
      .toEqual(["edited", "next"]);
    expect(messages[messages.length - 1]).toMatchObject({ role: "assistant", promptId: "next", complete: false });
  });

  it.each(["agent_message_chunk", "agent_thought_chunk", "tool_call"] as const)(
    "%s publishes a new snapshot without mutating the previous messages",
    (sessionUpdate) => {
      const store = useSessionStore.getState();
      store.setSession("A");
      store.startStreaming("A", "active-turn");
      const previous = useSessionStore.getState().messages;
      Object.freeze(previous);
      const update = sessionUpdate === "tool_call"
        ? { __sessionId: "A", sessionUpdate, toolCallId: "call", title: "读取测试文件" }
        : { ...chunk("next", "A"), sessionUpdate };
      expect(store.applyUpdate({ ...update, _meta: { promptId: "active-turn" } })).toBe(true);
      expect(previous[0].parts).toEqual([]);
      expect(useSessionStore.getState().messages[0].parts).toHaveLength(1);
    },
  );

  it("消息时间在切换会话和冷回放后保持一致", () => {
    const sentAt = Date.UTC(2026, 10, 9, 15, 59);
    const endedAt = Date.UTC(2026, 10, 9, 16, 1);
    const emitTurn = (isReplay: boolean) => {
      const store = useSessionStore.getState();
      const meta = { promptId: "timed-prompt", promptIndex: 0, isReplay };
      store.applyUpdate({ ...userChunk({ type: "text", text: "核对资料" }, "A"), _meta: { ...meta, agentTimestampMs: sentAt } });
      store.applyUpdate({ ...userChunk({ type: "image", mimeType: "image/png", data: "", uri: "/review/source.png" }, "A"), _meta: { ...meta, agentTimestampMs: sentAt + 60_000 } });
      store.applyUpdate({ ...chunk("资料已核对。", "A"), _meta: meta });
      store.applyUpdate({
        __sessionId: "A", sessionUpdate: "turn_completed", prompt_id: meta.promptId,
        stop_reason: "end_turn", _meta: { ...meta, agentTimestampMs: endedAt },
      });
    };
    const expectTimes = () => {
      const messages = useSessionStore.getState().messages;
      expect(messages).toHaveLength(2);
      expect(messages[0]).toMatchObject({ role: "user", sentAt, attachments: ["/review/source.png"] });
      expect(messages[1]).toMatchObject({ role: "assistant", complete: true, endedAt });
    };

    const store = useSessionStore.getState();
    store.setSession("A");
    store.pushUser("核对资料");
    store.startStreaming("A", "timed-prompt");
    expect(useSessionStore.getState().messages[0].sentAt).toBeUndefined();
    store.setSession("B");
    emitTurn(false);
    expect(useSessionStore.getState().messages).toEqual([]);
    store.setSession("A");
    expectTimes();
    expect(useSessionStore.getState().messages[1].completedAt).toBe(endedAt);

    resetStore();
    store.setSession("A");
    store.beginHistoryReplay("A");
    emitTurn(true);
    store.finishHistoryReplay("A");
    expectTimes();
    expect(useSessionStore.getState().messages[1].startedAt).toBe(sentAt);
    expect(useSessionStore.getState().messages[1].completedAt).toBe(endedAt);
  });

  it("有结束时间的历史轮次不会用该时间推断工具操作顺序", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.beginHistoryReplay("A");
    const meta = { promptId: "legacy-tool", isReplay: true };
    const exported = {
      id: "exported", path: "/work/report.docx", kind: "document_export", title: "报告",
      toolCallId: "document-export:receipt", status: "completed" as const, producedAt: 200,
    };
    store.applyUpdate({
      __sessionId: "A", sessionUpdate: "tool_call", toolCallId: "delete-report", kind: "delete",
      title: "Delete", status: "completed", rawInput: { path: exported.path }, _meta: meta,
    });
    store.applyUpdate({
      __sessionId: "A", sessionUpdate: "turn_completed", prompt_id: meta.promptId,
      stop_reason: "end_turn", _meta: { ...meta, agentTimestampMs: 300 },
    });
    store.finishHistoryReplay("A");

    const { messages } = useSessionStore.getState();
    expect(messages[0]).toMatchObject({ complete: true, endedAt: 300 });
    expect(collectSessionArtifacts(messages, "/work", [exported])).toEqual([
      expect.objectContaining({ kind: "document_export", toolCallId: exported.toolCallId, producedAt: exported.producedAt }),
    ]);
  });

  it("冷回放保留续做动作和原问题的关联", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.beginHistoryReplay("A");
    store.applyUpdate({
      ...userChunk({ type: "text", text: "请完成原报告" }, "A"),
      _meta: { promptId: "original", promptIndex: 0, isReplay: true },
    });
    store.applyUpdate({
      ...userChunk({ type: "text", text: "继续任务。", _meta: { displayText: "续做原任务", desktopContinuationOf: "original" } }, "A"),
      _meta: { promptId: "resume", promptIndex: 1, isReplay: true },
    });
    store.finishHistoryReplay("A");
    expect(useSessionStore.getState().messages).toMatchObject([
      { role: "user", promptId: "original", parts: [{ kind: "text", text: "请完成原报告" }] },
      { role: "user", promptId: "resume", continuationOf: "original", parts: [{ kind: "text", text: "续做原任务" }] },
    ]);
  });

  it("旧消息和没有持久结束时间的轮次不以渲染器的时间补齐", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    const meta = { promptId: "legacy", isReplay: true };
    store.applyUpdate({ ...userChunk({ type: "text", text: "旧请求" }, "A"), _meta: { ...meta, promptIndex: 0 } });
    store.applyUpdate({ ...chunk("旧回复", "A"), _meta: meta });
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "turn_completed", prompt_id: meta.promptId, stop_reason: "end_turn", _meta: meta });
    expect(useSessionStore.getState().messages[0].sentAt).toBeUndefined();
    expect(useSessionStore.getState().messages[1].endedAt).toBeUndefined();

    store.startStreaming("A", "live");
    store.applyUpdate({ ...chunk("尚无持久结束事件", "A"), _meta: { promptId: "live" } });
    store.markComplete({ ...complete("A"), promptId: "live" });
    const { messages } = useSessionStore.getState();
    const reply = messages[messages.length - 1];
    expect(reply.completedAt).toBeDefined();
    expect(reply.endedAt).toBeUndefined();
    const endedAt = Date.UTC(2026, 10, 9, 16, 1);
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "turn_completed", prompt_id: "live",
      stop_reason: "end_turn", _meta: { agentTimestampMs: endedAt } });
    expect(useSessionStore.getState().messages.find(message => message.id === reply.id)).toMatchObject({ endedAt });
  });

  it("旧回合只有发送时间时不会制造结束时间", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    const meta = { promptId: "historical", isReplay: true, promptIndex: 0 };
    const sentAt = Date.UTC(2026, 0, 1);
    store.applyUpdate({ ...userChunk({ type: "text", text: "旧请求" }, "A"), _meta: { ...meta, agentTimestampMs: sentAt } });
    store.applyUpdate({ ...chunk("旧回复", "A"), _meta: meta });
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "turn_completed", prompt_id: meta.promptId, stop_reason: "end_turn", _meta: meta });
    expect(useSessionStore.getState().messages[1]).toMatchObject({ startedAt: sentAt, complete: true });
    expect(useSessionStore.getState().messages[1].completedAt).toBeUndefined();
  });

  it.each([false, true])("真实 Runtime 无 phase 的成果在工具、切换会话和中止后仍可阅读及导出：回放=%s", isReplay => {
    const store = useSessionStore.getState();
    store.setSession("A");
    const meta = { promptId: "wire-prompt", streamStartMs: 101, isReplay };
    store.applyUpdate({ ...userChunk({ type: "text", text: "核实交通方案" }, "A"), _meta: { promptIndex: 0, isReplay } });
    store.applyUpdate({ ...chunk("已核实交通方案：乘坐高铁前往南京。", "A"), _meta: meta });
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "内部推理内容" }, _meta: meta });
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "tool_call", toolCallId: "ask", title: "Ask: 计划哪天出发？", kind: "other", _meta: meta });
    store.setSession("B");
    store.applyUpdate({ ...chunk("车程约两小时。", "A"), _meta: meta });
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "turn_completed", prompt_id: "wire-prompt", stop_reason: "cancelled", _meta: { isReplay } });
    expect(useSessionStore.getState().messages).toEqual([]);
    store.setSession("A");
    const message = useSessionStore.getState().messages.find(message => message.role === "assistant")!;
    expect(message.complete).toBe(true);
    expect(message.parts.filter(part => part.kind === "text").every(part => part.phase === undefined)).toBe(true);
    const visible = extractPlainText(message);
    const exported = buildSessionMarkdown(useSessionStore.getState().messages);
    for (const text of [visible, exported]) {
      expect(text).toContain("已核实交通方案：乘坐高铁前往南京。");
      expect(text).toContain("车程约两小时。");
      expect(text).not.toContain("内部推理内容");
      expect(text.match(/已核实交通方案/g)).toHaveLength(1);
    }
    expect(partitionAssistantParts(message.parts).answerStarted).toBe(false);
  });

  it("新的回放用户消息替换空占位时也清除旧阶段，不能根据消息数量判断新轮次", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A");
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "plan", entries: [{ content: "旧阶段", priority: "high", status: "in_progress" }] });
    const previousCount = useSessionStore.getState().messages.length;
    store.applyUpdate({ ...userChunk({ type: "text", text: "新问题" }, "A", 1), _meta: { promptIndex: 1, isReplay: true } });
    expect(useSessionStore.getState().messages).toHaveLength(previousCount);
    store.applyUpdate({ ...chunk("新问题的回复", "A"), _meta: { isReplay: true } });
    const messages = useSessionStore.getState().messages;
    expect(messages[messages.length - 1]?.parts[0].stageTitle).toBeUndefined();
  });

  it("工具事件穿插文本时，已声明的阶段成果语义不会丢失", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.applyUpdate({ ...chunk("阶段成果：", "A"), _meta: { streamStartMs: 1, phase: "partial_answer" } });
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "tool_call", toolCallId: "interleaved", title: "查询来源", _meta: { streamStartMs: 1 } });
    store.applyUpdate({ ...chunk("已核实交通条件。", "A"), _meta: { streamStartMs: 1 } });
    const groups = partitionAssistantParts(useSessionStore.getState().messages[0].parts);
    expect(groups.responseParts.map(part => part.text)).toEqual(["阶段成果：", "已核实交通条件。"]);
    expect(groups.responseParts.every(part => part.phase === "partial_answer")).toBe(true);
    expect(groups.answerStarted).toBe(false);
  });

  it("新轮次不沿用上一轮计划的进行中标题", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "plan", entries: [{ content: "上一轮阶段", priority: "high", status: "in_progress" }] });
    store.startStreaming("A", "new-prompt");
    store.applyUpdate({ ...chunk("新问题的直接回复", "A"), _meta: { promptId: "new-prompt" } });
    expect(useSessionStore.getState().messages[0].parts[0].stageTitle).toBeUndefined();
    expect(useSessionStore.getState().plan?.entries[0].content).toBe("上一轮阶段");
  });

  it.each([false, true])("进度语义和计划快照在流式、回放及跨会话中保持一致：%s", isReplay => {
    const store = useSessionStore.getState();
    store.setSession("A");
    const meta = { streamStartMs: 101, isReplay };
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "plan", entries: [{ content: "核对出行条件", priority: "high", status: "in_progress" }], _meta: meta });
    store.applyUpdate({ ...chunk("我先确认来源。", "A"), _meta: { ...meta, phase: "commentary" } });
    store.applyUpdate({ ...chunk("同时确认关键条件。", "A"), _meta: meta });
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "tool_call", toolCallId: "lookup", title: 'Search tools: "旅游"', _meta: meta });
    store.setSession("B");
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "plan", entries: [{ content: "整理路线", priority: "high", status: "in_progress" }], _meta: meta });
    store.applyUpdate({ ...chunk("可供选择的交通方案", "A"), content: { type: "text" as const, text: "可供选择的交通方案", _meta: { phase: "partial_answer" } }, _meta: { ...meta, streamStartMs: 102 } });
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "tool_call_update", toolCallId: "lookup", status: "completed", _meta: meta });
    expect(useSessionStore.getState().messages).toEqual([]);
    store.setSession("A");
    const parts = useSessionStore.getState().messages[0].parts;
    expect(parts[0]).toMatchObject({ phase: "commentary", stageTitle: "核对出行条件", text: "我先确认来源。同时确认关键条件。" });
    expect(parts[1]).toMatchObject({ stageTitle: "核对出行条件", toolCall: { status: "completed" } });
    expect(parts[2]).toMatchObject({ phase: "partial_answer", stageTitle: "整理路线" });
    const groups = partitionAssistantParts(parts);
    expect(groups.responseParts.map(part => part.text)).toEqual(["可供选择的交通方案"]);
    expect(groups.answerStarted).toBe(false);
  });

  it.each([false, true])("持久化完成记录阻止迟到文本重开轮次，兼容历史重放：%s", isReplay => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "durable-prompt");
    store.applyUpdate({ ...chunk("完整回复", "A"), _meta: { promptId: "durable-prompt" } });
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "turn_completed", prompt_id: "durable-prompt", stop_reason: "end_turn", _meta: { isReplay } });
    expect(store.applyUpdate({ ...chunk("迟到文本", "A"), _meta: { promptId: "durable-prompt" } })).toBe(false);
    expect(useSessionStore.getState().streaming).toBe(false);
    expect(textOf(0)).toBe("完整回复");
  });

  it.each(["agent_message_chunk", "agent_thought_chunk", "tool_call"] as const)("原生 %s 绑定轮次身份，迟到旧轮不能混入", sessionUpdate => {
    const store = useSessionStore.getState();
    store.setSession("A");
    if (sessionUpdate === "tool_call") {
      store.applyUpdate({ __sessionId: "A", sessionUpdate, toolCallId: "native-tool", title: "读取文件", _meta: { promptId: "native-prompt" } });
    } else {
      store.applyUpdate({ __sessionId: "A", sessionUpdate, content: { type: "text", text: "原生输出" }, _meta: { promptId: "native-prompt" } });
    }
    expect(useSessionStore.getState().messages).toMatchObject([{ promptId: "native-prompt", complete: false }]);
    expect(store.applyUpdate({ ...chunk("旧轮文本", "A"), _meta: { promptId: "old-prompt" } })).toBe(false);
    expect(useSessionStore.getState().messages).toHaveLength(1);
  });

  it("迟到的轮次身份补充到已有助手消息，不拆分回复", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.applyUpdate(chunk("第一段", "A"));
    store.applyUpdate({ ...chunk("第二段", "A"), _meta: { promptId: "native-prompt" } });
    expect(useSessionStore.getState().messages).toMatchObject([{ promptId: "native-prompt", parts: [{ kind: "text", text: "第一段第二段" }] }]);
    expect(useSessionStore.getState().messages).toHaveLength(1);
  });

  it("旧轮持久化完成不能撤销已申请的立即发送", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "old-prompt");
    store.requestSendNow("replacement-prompt", "A");
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "turn_completed", prompt_id: "old-prompt", stop_reason: "end_turn" });
    expect(useSessionStore.getState().transcripts.A.pendingSendNowPromptId).toBe("replacement-prompt");
  });

  it("旧格式完成通知用已有轮次身份阻止迟到文本", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "known-prompt");
    store.applyUpdate({ ...chunk("正常回复", "A"), _meta: { promptId: "known-prompt" } });
    store.markComplete(complete("A"));
    expect(store.applyUpdate({ ...chunk("迟到文本", "A"), _meta: { promptId: "known-prompt" } })).toBe(false);
    expect(useSessionStore.getState().streaming).toBe(false);
  });

  it("不同轮次复用工具 ID 时迟到结果只更新对应历史卡片", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    const tool = (promptId: string) => store.applyUpdate({ __sessionId: "A", sessionUpdate: "tool_call", toolCallId: "reused", title: "读取文件", _meta: { promptId } });
    tool("old");
    store.markComplete({ sessionId: "A", promptId: "old", stopReason: "end_turn" });
    tool("current");
    store.applyUpdate({ __sessionId: "A", sessionUpdate: "tool_call_update", toolCallId: "reused", status: "completed", _meta: { promptId: "old" } });
    const messages = useSessionStore.getState().messages;
    expect(messages[0].parts[0]).toMatchObject({ kind: "tool_call", toolCall: { status: "completed" } });
    expect(messages[1]).toMatchObject({ promptId: "current", complete: false, parts: [{ kind: "tool_call", toolCall: { status: "in_progress" } }] });
    expect(store.applyUpdate({ __sessionId: "A", sessionUpdate: "tool_call_update", toolCallId: "missing", status: "completed", _meta: { promptId: "current" } })).toBe(false);
  });

  it("本地已确认关闭的计划审批也不能被迟到快照复活", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    const request = { sessionId: "A", requestId: "closed-plan", toolCallId: "plan-tool" };
    store.requestPlanApproval(request);
    store.dismissPlanApproval(request.requestId, "A");
    store.requestPlanApproval(request);
    store.applyUpdate({ ...request, __sessionId: "A", sessionUpdate: "plan_approval_request" });
    expect(useSessionStore.getState().planApproval).toBeNull();
    store.requestPlanApproval({ ...request, requestId: "new-plan" });
    expect(useSessionStore.getState().planApproval?.requestId).toBe("new-plan");
  });

  it("已完成轮次的迟到文本既不能重开流，也不能混入下一轮", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "old");
    store.applyUpdate({ ...chunk("首轮结果", "A"), _meta: { promptId: "old" } });
    store.markComplete({ sessionId: "A", promptId: "old", stopReason: "end_turn" });
    store.applyUpdate({ ...chunk("迟到片段", "A"), _meta: { promptId: "old" } });
    expect(useSessionStore.getState().streaming).toBe(false);
    store.startStreaming("A", "current");
    store.applyUpdate({ ...chunk("当前结果", "A"), _meta: { promptId: "current" } });
    store.applyUpdate({ ...chunk("迟到片段", "A"), _meta: { promptId: "old" } });
    expect(useSessionStore.getState().messages.flatMap(m => m.parts).filter(p => p.kind === "text")).toEqual([
      { kind: "text", text: "首轮结果" }, { kind: "text", text: "当前结果" },
    ]);
    expect(useSessionStore.getState().streaming).toBe(true);
  });
  it.each(["FileContent", "PdfPageImages"])("保留原生 %s 资料读取进度并在任务切换后继续展示", (variant) => {
    const store = useSessionStore.getState(); store.setSession("A");
    store.applyUpdate({ sessionUpdate: "tool_call", toolCallId: "read-1", title: "Read 比赛.xlsx", kind: "read", status: "in_progress", __sessionId: "A" } as never);
    store.setSession("B");
    store.applyUpdate({ sessionUpdate: "tool_call_update", toolCallId: "read-1", status: "completed", __sessionId: "A", rawOutput: {
      type: "ReadFile", [variant]: { document_progress: { source: "比赛.xlsx", revision: "a".repeat(64), readRecords: 12, totalRecords: 100, checkpointCount: 2, complete: false } },
    } } as never);
    store.setSession("A");
    const part = useSessionStore.getState().messages.flatMap(m => m.parts).find(p => p.kind === "tool_call");
    expect(part?.kind === "tool_call" && part.toolCall.documentProgress?.readRecords).toBe(12);
  });

  it("把 Runtime 的 Office MCP rawOutput 转成可打开的任务成果", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.applyUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "office-1",
      title: "echoagent-office__office_create",
      kind: "mcp_tool",
      status: "in_progress",
      content: [],
      __sessionId: "A",
    } as never);
    store.applyUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "office-1",
      status: "completed",
      rawOutput: {
        type: "MCP",
        server_name: "echoagent-office",
        tool_name: "echoagent-office__office_create",
        output: { OkayOutput: JSON.stringify({
          path: "/work/EchoAgent成果/report.pdf", format: "pdf",
          byteSize: 4096, sha256: "a".repeat(64),
        }) },
      },
      __sessionId: "A",
    } as never);
    expect(collectSessionArtifacts(useSessionStore.getState().messages).map((artifact) => artifact.path))
      .toEqual(["/work/EchoAgent成果/report.pdf"]);
  });

  it("暂停建立会话屏障，切换任务后仍保留且迟到增量不能复活", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "prompt-a");
    store.applyUpdate(chunk("已生成", "A"));
    store.requestControl("A", "pause", "prompt-a");
    expect(useSessionStore.getState()).toMatchObject({
      streaming: false,
      control: { action: "pause", phase: "pausing" },
    });

    useSessionStore.getState().confirmControl("A", "pause");
    useSessionStore.getState().setSession("B");
    useSessionStore.getState().setSession("A");
    expect(useSessionStore.getState().control).toMatchObject({
      action: "pause",
      phase: "paused",
    });

    useSessionStore.getState().applyUpdate(chunk("不应出现", "A"));
    const assistant = useSessionStore.getState().messages.find((message) => message.role === "assistant");
    expect(assistant?.parts).toEqual([{ kind: "text", text: "已生成" }]);
    expect(useSessionStore.getState().streaming).toBe(false);
  });

  it("取消请求发送失败会撤销屏障并恢复原流", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "prompt-a");
    store.requestControl("A", "stop", "prompt-a");
    expect(useSessionStore.getState().streaming).toBe(false);
    useSessionStore.getState().rejectControl("A", "stop");
    expect(useSessionStore.getState().streaming).toBe(true);
    expect(useSessionStore.getState().control).toBeUndefined();
  });

  it("重启后未打开的停止会话恢复新轮次，仍隔离上一轮的迟到消息", () => {
    localStorage.setItem("echoagent.session-controls.v1", JSON.stringify({ A: {
      action: "stop", phase: "stopped", promptId: "old-prompt", requestedAt: 1,
    } }));
    const store = useSessionStore.getState();
    store.resumeSession("A");
    store.requestSendNow("new-prompt", "A");
    store.applyUpdate({ ...userChunk({ type: "text", text: "新要求" }, "A"), _meta: { promptId: "new-prompt" } });
    store.applyUpdate({ ...chunk("新结果", "A"), _meta: { promptId: "new-prompt" } });
    store.markComplete({ sessionId: "A", promptId: "new-prompt", stopReason: "end_turn" });
    store.applyUpdate({ ...chunk("旧结果不应出现", "A"), _meta: { promptId: "old-prompt" } });
    const transcript = useSessionStore.getState().transcripts.A;
    expect(transcript.streamingMessageId).toBeNull();
    expect(transcript.control).toBeUndefined();
    expect(transcript.messages.flatMap(message => message.parts)).toEqual([
      { kind: "text", text: "新要求" }, { kind: "text", text: "新结果" },
    ]);
    expect(JSON.parse(localStorage.getItem("echoagent.session-controls.v1")!)).toEqual({});
  });

  it("后台轮次在用户消息回显前可停止，回显后保持用户与助手顺序及同一占位消息", () => {
    const store = useSessionStore.getState();
    store.startStreaming("A", "scheduled-prompt");
    const placeholderId = useSessionStore.getState().transcripts.A.streamingMessageId;
    store.applyUpdate({ ...userChunk({ type: "text", text: "定时要求" }, "A"), _meta: { promptId: "scheduled-prompt", promptIndex: 0 } });
    const transcript = useSessionStore.getState().transcripts.A;
    expect(transcript.pendingSendNowPromptId).toBeNull();
    expect(transcript.streamingMessageId).toBe(placeholderId);
    expect(transcript.messages.map(message => message.role)).toEqual(["user", "assistant"]);
    store.requestControl("A", "stop", "scheduled-prompt");
    store.confirmControl("A", "stop");
    expect(useSessionStore.getState().transcripts.A.control?.phase).toBe("stopped");
  });

  it("后台任务入场不清除前台会话的错误提示", () => {
    const store = useSessionStore.getState();
    store.setSession("foreground");
    store.setError("当前会话的模型连接失败");
    store.startStreaming("background", "scheduled-prompt");
    expect(useSessionStore.getState().error).toBe("当前会话的模型连接失败");
    store.startStreaming("foreground", "manual-prompt");
    expect(useSessionStore.getState().error).toBeNull();
  });

  it.each(["pausing", "paused"])("暂停屏障仍接收本轮迟到的身份元数据，不恢复执行：%s", (phase) => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.pushUser("新请求");
    store.startStreaming("A", "current-prompt");
    store.requestControl("A", "pause", "current-prompt");
    if (phase === "paused") store.confirmControl("A", "pause");
    store.setSession("B");
    store.setSession("A");
    store.applyUpdate({sessionUpdate:"user_message_chunk",__sessionId:"A",
      _meta:{promptIndex:7,promptId:"current-prompt"},content:{type:"text",text:"本轮实际模型提示",_meta:{displayText:"新请求",echoAgentAttachments:["/tmp/本轮.txt"]}},
    } as never);
    const state = useSessionStore.getState();
    expect(state.messages[0]).toMatchObject({role:"user",promptIndex:7,agentText:"本轮实际模型提示",attachments:["/tmp/本轮.txt"]});
    expect(textOf(0)).toBe("新请求");
    expect(state.messages).toHaveLength(2);
    expect(state.streaming).toBe(false);
    expect(state.control?.phase).toBe(phase);
  });

  it("迟到的其他轮次元数据不能认领当前暂停请求", () => {
    const store = useSessionStore.getState();
    store.setSession("A"); store.pushUser("新请求");
    store.startStreaming("A", "current-prompt");
    store.requestControl("A", "pause", "current-prompt");
    store.applyUpdate({sessionUpdate:"user_message_chunk",__sessionId:"A",
      _meta:{promptIndex:3,promptId:"old-prompt"},content:{type:"text",text:"旧请求"},
    } as never);
    expect(useSessionStore.getState().messages[0].promptIndex).toBeUndefined();
    expect(textOf(0)).toBe("新请求");
    expect(useSessionStore.getState().streaming).toBe(false);
  });

  it("稳定的暂停状态在 renderer 重载后按 session 恢复", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "prompt-a");
    store.requestControl("A", "pause", "prompt-a");
    store.confirmControl("A", "pause");

    useSessionStore.setState({
      sessionId: null,
      transcripts: {},
      messages: [],
      streaming: false,
      sendNowPending: false,
      streamingMessageId: null,
      control: undefined,
    });
    useSessionStore.getState().setSession("A");
    expect(useSessionStore.getState().control).toMatchObject({
      action: "pause",
      phase: "paused",
      promptId: "prompt-a",
    });
  });

  it("用户显式发送新轮次会解除已停止状态并重新接收增量", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "prompt-a");
    store.requestControl("A", "stop", "prompt-a");
    store.confirmControl("A", "stop");
    useSessionStore.getState().startStreaming("A", "prompt-b");
    useSessionStore.getState().applyUpdate(chunk("新轮次", "A"));
    expect(useSessionStore.getState().control).toBeUndefined();
    expect(useSessionStore.getState().streaming).toBe(true);
    const messages = useSessionStore.getState().messages;
    expect(messages[messages.length - 1]?.parts).toEqual([
      { kind: "text", text: "新轮次" },
    ]);
  });

  it("恢复后的旧取消终态不会再次暂停新轮次", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "prompt-old");
    store.requestControl("A", "pause", "prompt-old");
    store.confirmControl("A", "pause");
    store.resumeSession("A");
    store.startStreaming("A", "prompt-new");

    store.applyUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { text: "旧轮迟到内容" },
      _meta: { promptId: "prompt-old" },
      __sessionId: "A",
    } as never);

    store.markComplete({
      sessionId: "A",
      promptId: "prompt-old",
      stopReason: "cancelled",
      cancelTrigger: "pause",
    });

    expect(useSessionStore.getState().control).toBeUndefined();
    expect(useSessionStore.getState().streaming).toBe(true);
    expect(useSessionStore.getState().messages.find(
      (message) => message.promptId === "prompt-new",
    )).toMatchObject({ complete: false, parts: [] });
  });

  it("plan mode 按会话隔离并消费权威 current_mode_update", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.applyUpdate({
      sessionUpdate: "current_mode_update",
      currentModeId: "plan",
      __sessionId: "A",
    } as never);
    store.setSession("B");
    expect(useSessionStore.getState().planMode).toBe(false);
    store.setSession("A");
    expect(useSessionStore.getState().planMode).toBe(true);
    expect(useSessionStore.getState().agentMode).toBe("plan");
    store.applyUpdate({
      sessionUpdate: "current_mode_update",
      currentModeId: "browser_use",
      __sessionId: "A",
    } as never);
    expect(useSessionStore.getState().planMode).toBe(false);
    expect(useSessionStore.getState().agentMode).toBe("browser_use");
    store.setPlanMode(false, "A");
    expect(useSessionStore.getState().agentMode).toBe("browser_use");
    store.applyUpdate({
      sessionUpdate: "current_mode_update",
      currentModeId: "computer_use",
      __sessionId: "A",
    } as never);
    expect(useSessionStore.getState().agentMode).toBe("computer_use");
  });

  it("CORE19 消费真实 ACP flat plan entries 并按会话投影", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    const entries = [
      { content: "批准后保存实际成果", priority: "medium", status: "pending" },
      { content: "核对成果内容", priority: "high", status: "pending" },
    ];
    store.applyUpdate({ sessionUpdate: "plan", entries, __sessionId: "B" } as never);
    expect(useSessionStore.getState().plan).toBeNull();
    expect(useSessionStore.getState().transcripts.B.plan).toEqual({ entries });
    store.setSession("B");
    expect(useSessionStore.getState().plan).toEqual({ entries });
  });

  it("CORE19 空 ACP entries 优先于旧 nested plan 且清理旧计划", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    const plan = { entries: [{ content: "旧步骤", priority: "medium", status: "pending" }] } as const;
    store.applyUpdate({ type: "plan", plan } as never);
    expect(useSessionStore.getState().plan).toEqual(plan);
    store.setPlan({ entries: [...plan.entries] }, { localRevision: true });
    store.applyUpdate({ sessionUpdate: "plan", entries: [], plan } as never);
    expect(useSessionStore.getState().plan).toEqual({ entries: [] });
    expect(useSessionStore.getState().planRevisionDirty).toBe(false);
  });

  it("计划审批重放去重，并按 requestId 解除", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    const update = {
      sessionUpdate: "plan_approval_request",
      requestId: "r-1",
      sessionId: "A",
      toolCallId: "tc-1",
      planContent: "# Plan",
      __sessionId: "A",
    } as never;
    store.applyUpdate(update);
    store.applyUpdate(update);
    expect(useSessionStore.getState().transcripts.A.planApprovals).toHaveLength(1);
    store.applyUpdate({
      sessionUpdate: "plan_approval_resolved",
      requestId: "r-1",
      __sessionId: "A",
    } as never);
    expect(useSessionStore.getState().planApproval).toBeNull();
  });

  it.each(["A", "B"])("实时计划审批从路由归属恢复 sessionId：%s", (target) => {
    const store = useSessionStore.getState();
    store.setSession("A");
    // subscribeAgentEvents removes the envelope sessionId before forwarding
    // the live update. Its authoritative attribution is __sessionId.
    store.applyUpdate({
      sessionUpdate: "plan_approval_request",
      requestId: `live-${target}`,
      toolCallId: "exit-plan-live",
      planContent: "# Await approval before creating the file",
      __sessionId: target,
    } as never);
    expect(useSessionStore.getState().transcripts[target].planApprovals[0])
      .toMatchObject({ sessionId: target, requestId: `live-${target}` });
    if (target === "B") {
      expect(useSessionStore.getState().planApproval).toBeNull();
      store.setSession("B");
    }
    // ChatView requires this identity to render the formal approval actions.
    expect(useSessionStore.getState().planApproval?.sessionId).toBe(target);
  });

  it("计划审批采用事件路由的会话归属，不采用冲突的负载字段", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.applyUpdate({
      sessionUpdate: "plan_approval_request",
      requestId: "routed-B",
      sessionId: "A",
      toolCallId: "exit-plan-B",
      __sessionId: "B",
    } as never);
    expect(useSessionStore.getState().planApproval).toBeNull();
    store.setSession("B");
    expect(useSessionStore.getState().planApproval)
      .toMatchObject({ sessionId: "B", requestId: "routed-B" });
  });

  it("本地计划修订跟随会话缓存，初始化不标脏且丢弃缓存会清理", () => {
    const store = useSessionStore.getState();
    const plan = { entries: [{ content: "本地步骤", priority: "medium", status: "pending" }] } as const;
    store.setSession("A");
    store.setPlan({ entries: [...plan.entries] });
    expect(useSessionStore.getState().planRevisionDirty).toBe(false);
    store.setPlan({ entries: [...plan.entries] }, { localRevision: true });
    expect(useSessionStore.getState().planRevisionDirty).toBe(true);
    store.setSession("B");
    expect(useSessionStore.getState().planRevisionDirty).toBe(false);
    expect(useSessionStore.getState().transcripts.A.planRevisionDirty).toBe(true);
    store.setSession("A");
    expect(useSessionStore.getState().planRevisionDirty).toBe(true);
    store.dropSessionCache("A");
    expect(useSessionStore.getState().planRevisionDirty).toBe(false);
    expect(useSessionStore.getState().transcripts.A).toBeUndefined();
  });

  it("晚到计划同步确认只清除所属会话的同一修订", () => {
    const store = useSessionStore.getState();
    const first = { entries: [{ content: "修订一", priority: "medium", status: "pending" }] } as const;
    const second = { entries: [{ content: "修订二", priority: "high", status: "pending" }] } as const;
    const submitted = { entries: [...first.entries] };
    const latest = { entries: [...second.entries] };
    store.setSession("A");
    store.setPlan(submitted, { localRevision: true });
    store.setPlan(latest, { localRevision: true });
    store.markPlanRevisionSynced(submitted, "A");
    expect(useSessionStore.getState().planRevisionDirty).toBe(true);
    store.setSession("B");
    store.setPlan(submitted, { localRevision: true });
    store.markPlanRevisionSynced(latest, "A");
    expect(useSessionStore.getState().transcripts.A.planRevisionDirty).toBe(false);
    expect(useSessionStore.getState().planRevisionDirty).toBe(true);
  });

  it("切离再切回保留本地 pushUser 的用户消息", () => {
    useSessionStore.getState().setSession("A");
    useSessionStore.getState().pushUser("北京天气怎么样");
    expect(useSessionStore.getState().messages[0].role).toBe("user");

    useSessionStore.getState().setSession("B");
    expect(useSessionStore.getState().messages).toEqual([]);

    useSessionStore.getState().setSession("A");
    expect(useSessionStore.getState().messages[0].role).toBe("user");
    expect(textOf(0)).toBe("北京天气怎么样");
  });

  it("pushUser 保留附件并去重", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("请优化", ["/tmp/方案.docx", "/tmp/方案.docx"]);
    expect(useSessionStore.getState().messages[0].attachments).toEqual(["/tmp/方案.docx"]);
  });

  it("后台续发只写入目标会话，不污染当前会话", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("A 的历史");
    s.setSession("B");
    s.pushUser("B 的历史");

    s.pushUser("排队续发", ["/tmp/续发.docx"], "A");
    s.startStreaming("A");

    const state = useSessionStore.getState();
    expect(state.sessionId).toBe("B");
    expect(state.streaming).toBe(false);
    expect(state.messages).toHaveLength(1);
    expect(userMessageTextForTest(state.messages[0])).toBe("B 的历史");
    expect(state.transcripts.A.messages.map((message) => message.role)).toEqual([
      "user", "user", "assistant",
    ]);
    expect(userMessageTextForTest(state.transcripts.A.messages[1])).toBe("排队续发");
    expect(state.transcripts.A.messages[1].attachments).toEqual(["/tmp/续发.docx"]);
    expect(state.transcripts.A.streamingMessageId).not.toBeNull();
  });

  it("对异常超长的流式输出设置界面累积上限", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate(chunk("x".repeat(2_000_100), "A"));
    const message = useSessionStore.getState().messages[0];
    const text = message.parts[0] as { kind: "text"; text: string };
    expect(text.text.length).toBeLessThanOrEqual(2_000_000);
    expect(text.text).toContain("输出过大");
  });

  it("在合并多块流式内容时就限制中间字符串大小", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate({
      sessionUpdate: "agent_message_chunk",
      content: [
        { type: "text", text: "a".repeat(1_500_000) },
        { type: "text", text: "b".repeat(1_500_000) },
        { type: "text", text: "c".repeat(1_500_000) },
      ],
      __sessionId: "A",
    } as unknown as Parameters<typeof s.applyUpdate>[0]);

    const message = useSessionStore.getState().messages[0];
    const text = message.parts[0] as { kind: "text"; text: string };
    expect(text.text.length).toBeLessThanOrEqual(2_000_000);
    expect(text.text).toContain("输出过大");
    expect(text.text).not.toContain("c");
  });

  it("保留每次模型生成标识，避免把工具前分析和最终答案合并", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "I should inspect the project." },
      _meta: { streamStartMs: 100 },
      __sessionId: "A",
    } as never);
    s.applyUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "read-1",
      title: "Read project",
      kind: "read_file",
      status: "completed",
      content: [],
      _meta: { streamStartMs: 100 },
      __sessionId: "A",
    } as never);
    s.applyUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "这是最终答案。" },
      _meta: { streamStartMs: 200 },
      __sessionId: "A",
    } as never);

    expect(useSessionStore.getState().messages[0].parts).toMatchObject([
      { kind: "text", text: "I should inspect the project.", streamId: "100" },
      { kind: "tool_call", streamId: "100" },
      { kind: "text", text: "这是最终答案。", streamId: "200" },
    ]);
  });

  it("将模型提供的标准 reasoning 事件保存为思考过程", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "structured reasoning" },
      _meta: { streamStartMs: 100 },
      __sessionId: "A",
    } as never);
    s.applyUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "final answer" },
      _meta: { streamStartMs: 100 },
      __sessionId: "A",
    } as never);

    expect(useSessionStore.getState().messages[0].parts).toEqual([
      { kind: "thought", text: "structured reasoning", streamId: "100" },
      { kind: "text", text: "final answer", streamId: "100" },
    ]);
  });

  it("历史回放按 promptIndex 恢复用户文本、附件和轮次边界", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate(userChunk({
      type: "text",
      text: "<system-reminder>hidden</system-reminder>\n\nraw body"
        + "\n\n附件（图片已作为多模态内容附加；其他文件请使用 read_file 读取）：\n- @/tmp/方案.docx",
      _meta: {
        displayText: "请优化方案",
        echoAgentAttachments: ["/tmp/方案.docx"],
        echoAgentReplyQuotes: ["原回复第一行\n原回复第二行", "另一个片段"],
      },
    }, "A", 1));
    s.applyUpdate(userChunk({
      type: "image",
      data: "AAAA",
      mimeType: "image/png",
      uri: "/tmp/架构图.png",
    }, "A", 1));
    s.applyUpdate(chunk("第一轮回答", "A"));
    s.applyUpdate(userChunk({ type: "text", text: "第二轮问题\n\n> 手动输入的引用" }, "A", 2));
    s.applyUpdate(chunk("第二轮回答", "A"));
    s.applyUpdate({
      sessionUpdate: "turn_completed",
      __sessionId: "A",
    } as unknown as Parameters<typeof s.applyUpdate>[0]);

    const messages = useSessionStore.getState().messages;
    expect(messages.map((message) => message.role)).toEqual([
      "user", "assistant", "user", "assistant",
    ]);
    expect(userMessageTextForTest(messages[0])).toBe("请优化方案");
    expect(messages[0].agentText).toBe(
      "<system-reminder>hidden</system-reminder>\n\nraw body",
    );
    expect(messages[0].attachments).toEqual(["/tmp/方案.docx", "/tmp/架构图.png"]);
    expect(messages[0].replyQuotes).toEqual(["原回复第一行\n原回复第二行", "另一个片段"]);
    expect(userMessageTextForTest(messages[2])).toBe("第二轮问题\n\n> 手动输入的引用");
    expect(messages[2].replyQuotes).toBeUndefined();
    expect(messages[1].complete).toBe(true);
    expect(messages[3].complete).toBe(true);
    expect(useSessionStore.getState().streaming).toBe(false);
  });

  it("历史引用按原始位置恢复侧边来源，忽略无效内容并保留空正文", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate(userChunk({
      type: "text",
      text: "请参考引用内容。",
      _meta: {
        displayText: "",
        echoAgentReplyQuotes: ["主会话选区", "", "侧边回复\n第二行", "另一段"],
        echoDesktopSideChatQuoteIndices: [2, 3],
      },
    }, "A", 1));
    const [message] = useSessionStore.getState().messages;
    expect(userMessageTextForTest(message)).toBe("");
    expect(message.replyQuotes).toEqual([
      "主会话选区", { source: "sideChat", text: "侧边回复\n第二行" }, { source: "sideChat", text: "另一段" },
    ]);
  });

  it("实时 user_message_chunk 与乐观消息合并，不产生重复气泡", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("请分析文档", [], "A", "请分析文档\n\n> 引用内容", undefined, ["引用内容"]);
    s.startStreaming();
    s.applyUpdate(userChunk({
      type: "text",
      text: "模型实际文本",
      _meta: {
        displayText: "请分析文档",
        echoAgentAttachments: ["/tmp/report.docx"],
        echoAgentReplyQuotes: ["引用内容"],
      },
    }, "A", 7));

    const messages = useSessionStore.getState().messages;
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("user");
    expect(messages[0].promptIndex).toBe(7);
    expect(messages[0].attachments).toEqual(["/tmp/report.docx"]);
    expect(messages[0].replyQuotes).toEqual(["引用内容"]);
    expect(messages[1].role).toBe("assistant");
  });

  it("旧会话回放可从附件文本后缀恢复文档", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate(userChunk({
      type: "text",
      text: "请检查\n\n附件（图片已作为多模态内容附加；其他文件请使用 read_file 读取）：\n- @/tmp/旧方案.docx",
    }, "A", 1));
    const message = useSessionStore.getState().messages[0];
    expect(userMessageTextForTest(message)).toBe("请检查");
    expect(message.attachments).toEqual(["/tmp/旧方案.docx"]);
  });

  it("历史回放不展示 hideFromScrollback 内部消息", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "internal wake-up" },
      _meta: { promptIndex: 1, hideFromScrollback: true },
      __sessionId: "A",
    } as unknown as Parameters<typeof s.applyUpdate>[0]);
    expect(useSessionStore.getState().messages).toEqual([]);
  });

  it("流式中切走:后台 update 累积进旧会话 transcript,不污染当前", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("q");
    s.startStreaming();
    s.applyUpdate(chunk("part1", "A"));
    expect(useSessionStore.getState().streaming).toBe(true);

    s.setSession("B"); // 切走,A 后台继续
    expect(useSessionStore.getState().messages).toEqual([]);
    expect(useSessionStore.getState().streaming).toBe(false);

    // 后台 chunk 带 __sessionId=A → 进 transcripts[A],绝不能进 B。
    useSessionStore.getState().applyUpdate(chunk("part2", "A"));
    expect(useSessionStore.getState().messages).toEqual([]); // B 仍空
    const a = useSessionStore.getState().transcripts["A"];
    const asst = a.messages.find((m) => m.role === "assistant")!;
    expect(
      asst.parts
        .filter((p) => p.kind === "text")
        .map((p) => (p as { text: string }).text)
        .join(""),
    ).toBe("part1part2");
    expect(a.streamingMessageId).not.toBeNull(); // A 仍在流
  });

  it("后台 complete 路由进旧会话,切回看到完整且已结束", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("q");
    s.startStreaming();
    s.applyUpdate(chunk("answer", "A"));
    s.setSession("B");
    s.markComplete(complete("A", 42)); // A 在后台结束

    const a = useSessionStore.getState().transcripts["A"];
    expect(a.streamingMessageId).toBeNull();
    expect(a.messages.find((m) => m.role === "assistant")!.complete).toBe(true);
    expect(a.usage.totalTokens).toBe(42);

    s.setSession("A"); // 切回
    expect(textOf(1)).toBe("answer");
    expect(useSessionStore.getState().streaming).toBe(false);
    expect(useSessionStore.getState().usage.totalTokens).toBe(42);
  });

  it("prompt_complete 保留取消触发器、分类和错误详情", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.startStreaming();
    s.applyUpdate(chunk("partial", "A"));
    s.markComplete({
      sessionId: "A",
      promptId: "p-1",
      stopReason: "cancelled",
      cancelTrigger: "permission",
      cancellationCategory: "PermissionRejected",
      agentResult: "permission denied",
    });

    const assistant = useSessionStore.getState().messages[0];
    expect(assistant).toMatchObject({
      complete: true,
      stopReason: "cancelled",
      cancelTrigger: "permission",
      cancellationCategory: "PermissionRejected",
      agentResult: "permission denied",
    });
  });

  it("F08 重载后只有精确的并入回执可以清理对应待核对行", () => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "running");
    const paused = { status: "paused", recovery: "uncertain", text: "补充", createdAt: 1 } as const;
    useMessageQueueStore.setState({ queues: { A: [
      { ...paused, id: "b", promptId: "B" }, { ...paused, id: "c", promptId: "C" },
    ] } });
    store.absorbSendNow("A", "B", "previous");
    store.absorbSendNow("A", "B", "previous");
    expect(useMessageQueueStore.getState().getQueue("A")).toEqual([{ ...paused, id: "c", promptId: "C" }]);
    expect(useSessionStore.getState().streaming).toBe(true);
    expect(useSessionStore.getState().messages[0].promptId).toBe("running");
    useMessageQueueStore.getState().clear("A");
  });

  it("F08 原回合结束后，新目标回合吸收同一条补充，不得启动后续队列", () => {
    const store = useSessionStore.getState();
    const queue = useMessageQueueStore.getState();
    store.setSession("task");
    store.startStreaming("task", "A");
    queue.claimById("task", queue.enqueue("task", "补充"), "B");
    queue.enqueue("task", "后续");
    store.requestSendNow("B");
    store.markComplete({ sessionId: "task", promptId: "A", stopReason: "end_turn" });
    expect(store.absorbSendNow("task", "B", "goal-next")).toBeUndefined();
    expect(useSessionStore.getState().sendNowPending).toBe(false);
    expect(useSessionStore.getState().messages).toMatchObject([{ promptId: "goal-next", complete: false }]);
    expect(queue.getQueue("task")).toMatchObject([{ text: "后续", status: "paused" }]);
    queue.clear("task");
  });

  it.each(["reject", "confirm", "early"] as const)("F08 跨目标并入与停止交错，已吸收的消息不再待发（%s）", outcome => {
    const store = useSessionStore.getState();
    const queue = useMessageQueueStore.getState();
    store.setSession("task");
    store.startStreaming("task", "A");
    queue.claimById("task", queue.enqueue("task", "补充"), "B");
    store.requestSendNow("B");
    if (outcome !== "early") store.markComplete({ sessionId: "task", promptId: "A", stopReason: "end_turn" });
    const request = store.requestControl("task", "stop", "B");
    store.absorbSendNow("task", "B", "goal-summary-123");
    expect(sessionControlReceiptState("task", request)).toBe("pending");
    if (outcome === "reject") {
      store.rejectControl("task", "stop");
      expect(useSessionStore.getState().streaming).toBe(true);
      const { messages, streamingMessageId } = useSessionStore.getState();
      expect(messages.find(message => message.id === streamingMessageId)?.promptId).toBe("goal-summary-123");
    } else {
      store.confirmControl("task", "stop");
      expect(useSessionStore.getState().streaming).toBe(false);
      expect(sessionControlReceiptState("task", request)).toBe("confirmed");
    }
    expect(useSessionStore.getState().sendNowPending).toBe(false);
    expect(queue.getQueue("task")).toEqual([]);
  });

  it.each(["pause", "stop"] as const)("F08 并入回执先于 %s 确认时，控制权跟随原回合且不越过新回合", action => {
    const store = useSessionStore.getState();
    store.setSession("task");
    store.startStreaming("task", "A");
    store.requestSendNow("B");
    const request = store.requestControl("task", action, "B");
    store.absorbSendNow("task", "B", "A");
    expect(sessionControlReceiptState("task", request)).toBe("pending");
    store.confirmControl("task", action);
    expect(useSessionStore.getState().control?.promptId).toBe("A");
    expect(sessionControlReceiptState("task", request)).toBe("confirmed");
    store.startStreaming("task", "C");
    expect(sessionControlReceiptState("task", request)).toBeUndefined();
  });

  it("sendNow 在旧轮取消和新轮开始之间保持运行态", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("原任务");
    s.startStreaming(undefined, "prompt-old");
    s.applyUpdate(chunk("请选择 1/2/3", "A"));
    s.requestSendNow("prompt-new");

    s.markComplete({
      sessionId: "A",
      promptId: "prompt-old",
      stopReason: "cancelled",
      cancelTrigger: "send_now",
    });

    const handoff = useSessionStore.getState();
    expect(handoff.streaming).toBe(true);
    expect(handoff.sendNowPending).toBe(true);
    expect(handoff.streamingMessageId).toBeNull();
    expect(handoff.messages[1]).toMatchObject({
      promptId: "prompt-old",
      complete: true,
      cancelTrigger: "send_now",
    });

    s.applyUpdate(userChunk({ type: "text", text: "2" }, "A", 2));
    const replacement = useSessionStore.getState();
    expect(replacement.messages.map((message) => message.role)).toEqual([
      "user", "assistant", "user", "assistant",
    ]);
    expect(replacement.messages[3]).toMatchObject({
      promptId: "prompt-new",
      complete: false,
    });
    expect(replacement.sendNowPending).toBe(false);
    expect(replacement.streaming).toBe(true);
  });

  it("sendNow 旧轮的迟到重复终态不会关闭新轮", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("原任务");
    s.startStreaming(undefined, "prompt-old");
    s.applyUpdate(chunk("partial", "A"));
    s.requestSendNow("prompt-new");
    s.markComplete({
      sessionId: "A",
      promptId: "prompt-old",
      stopReason: "cancelled",
      cancelTrigger: "send_now",
    });
    s.applyUpdate(userChunk({ type: "text", text: "选择 2" }, "A", 2));
    s.applyUpdate(chunk("新任务回复", "A"));

    // Durable replay for the old completion may arrive after new chunks.
    s.applyUpdate({
      sessionUpdate: "turn_completed",
      prompt_id: "prompt-old",
      stop_reason: "cancelled",
      _meta: { cancelTrigger: "send_now" },
      __sessionId: "A",
    } as never);

    expect(useSessionStore.getState().streaming).toBe(true);
    expect(useSessionStore.getState().messages[3]).toMatchObject({
      promptId: "prompt-new",
      complete: false,
    });
    // Legacy duplicate without prompt_id is equally unable to close new work.
    s.applyUpdate({
      sessionUpdate: "turn_completed",
      stop_reason: "cancelled",
      _meta: { cancelTrigger: "send_now" },
      __sessionId: "A",
    } as never);
    expect(useSessionStore.getState().streaming).toBe(true);
    s.markComplete({ sessionId: "A", promptId: "prompt-new", stopReason: "end_turn" });
    expect(useSessionStore.getState().streaming).toBe(false);
    expect(useSessionStore.getState().messages[3].complete).toBe(true);
  });

  it("sendNow 新轮 chunk 先于旧轮终态到达时仍分开两个助手消息", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("原任务");
    s.startStreaming(undefined, "prompt-old");
    s.applyUpdate(chunk("旧回复", "A"));
    s.requestSendNow("prompt-new");

    // Defensive ordering: a transport may expose the replacement chunk just
    // before the durable cancellation event for the old prompt.
    s.applyUpdate(chunk("新回复", "A"));
    let state = useSessionStore.getState();
    expect(state.messages.filter((message) => message.role === "assistant")).toHaveLength(2);
    expect(state.messages[1]).toMatchObject({ promptId: "prompt-old", complete: false });
    expect(state.messages[2]).toMatchObject({ promptId: "prompt-new", complete: false });

    s.markComplete({
      sessionId: "A",
      promptId: "prompt-old",
      stopReason: "cancelled",
      cancelTrigger: "send_now",
    });
    state = useSessionStore.getState();
    expect(state.streaming).toBe(true);
    expect(state.messages[1].complete).toBe(true);
    expect(state.messages[2]).toMatchObject({ promptId: "prompt-new", complete: false });
  });

  it("历史 turn_completed 从持久化元数据恢复终止语义", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.startStreaming();
    s.applyUpdate(chunk("partial", "A"));
    s.applyUpdate({
      sessionUpdate: "turn_completed",
      stop_reason: "cancelled",
      agent_result: "stopped by policy",
      _meta: {
        cancelTrigger: "hook",
        cancellationCategory: "HookDenied",
        agentTimestampMs: 123_456,
      },
      __sessionId: "A",
    } as never);

    expect(useSessionStore.getState().messages[0]).toMatchObject({
      complete: true,
      stopReason: "cancelled",
      cancelTrigger: "hook",
      cancellationCategory: "HookDenied",
      agentResult: "stopped by policy",
      completedAt: 123_456,
    });
  });

  it("历史失败在没有助手 chunk 时仍保留可见终止记录", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate({
      sessionUpdate: "turn_completed",
      prompt_id: "p-empty",
      stop_reason: "error",
      agent_result: "connection reset",
      __sessionId: "A",
    } as never);

    expect(useSessionStore.getState().messages).toEqual([
      expect.objectContaining({
        role: "assistant",
        parts: [],
        complete: true,
        promptId: "p-empty",
        stopReason: "error",
        agentResult: "connection reset",
      }),
    ]);
  });

  it.each([
    [false, "error decoding response body"],
    [true, "error decoding response body"],
    [false, "Messages API stream ended before message_stop"],
    [true, "Messages API stream ended before message_stop"],
  ] as const)("实时或重放的断流终态保留正文和原始原因（重放 %s，%s）", (isReplay, message) => {
    const store = useSessionStore.getState();
    store.setSession("A");
    store.startStreaming("A", "interrupted-prompt");
    store.applyUpdate(chunk("已经收到的正文", "A"));
    store.applyUpdate({
      __sessionId: "A",
      sessionUpdate: "turn_completed",
      prompt_id: "interrupted-prompt",
      stop_reason: "error",
      agent_result: JSON.stringify({ error_kind: "chat_stream_interrupted", message }),
      _meta: { isReplay },
    });
    expect(useSessionStore.getState().messages[0]).toMatchObject({
      complete: true,
      stopReason: "error",
      agentResult: JSON.stringify({ error_kind: "chat_stream_interrupted", message }),
      parts: [{ kind: "text", text: "已经收到的正文" }],
    });
  });

  it("持久终态与 prompt_complete 双轨到达时只保留一条记录", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.startStreaming();
    s.applyUpdate(chunk("partial", "A"));
    s.applyUpdate({
      sessionUpdate: "turn_completed",
      prompt_id: "p-1",
      stop_reason: "error",
      agent_result: "first detail",
      __sessionId: "A",
    } as never);
    s.markComplete({
      sessionId: "A",
      promptId: "p-1",
      stopReason: "error",
      agentResult: "final detail",
    });

    expect(useSessionStore.getState().messages).toHaveLength(1);
    expect(useSessionStore.getState().messages[0]).toMatchObject({
      promptId: "p-1",
      stopReason: "error",
      agentResult: "final detail",
    });
  });

  it("Agent 进程崩溃时终止所有前后台流并清理方案审批", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.startStreaming();
    s.applyUpdate(chunk("A partial", "A"));
    s.requestPlanApproval({
      requestId: "approval-1",
      sessionId: "A",
      toolCallId: "tool-1",
    });
    s.setSession("B");
    s.startStreaming();
    s.applyUpdate(chunk("B partial", "B"));

    s.failAllStreaming("error", "agent crashed");

    const state = useSessionStore.getState();
    expect(state.streaming).toBe(false);
    expect(state.transcripts.A.streamingMessageId).toBeNull();
    expect(state.transcripts.B.streamingMessageId).toBeNull();
    expect(state.transcripts.A.planApprovals).toEqual([]);
    expect(state.transcripts.A.messages[state.transcripts.A.messages.length - 1]?.stopReason)
      .toBe("error");
    expect(state.transcripts.B.messages[state.transcripts.B.messages.length - 1]?.stopReason)
      .toBe("error");
    expect(state.transcripts.A.messages[state.transcripts.A.messages.length - 1]?.agentResult)
      .toBe("agent crashed");
  });

  it("流式中切回(尚未 complete)→ streaming 仍为 true", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("q");
    s.startStreaming();
    s.applyUpdate(chunk("so far", "A"));
    s.setSession("B");
    s.applyUpdate(chunk(" more", "A")); // 后台累积,未 complete
    s.setSession("A"); // 切回,A 仍在流
    expect(useSessionStore.getState().streaming).toBe(true);
    expect(textOf(1)).toBe("so far more");
  });

  it("agent_send 拒绝时回滚未提交的用户消息和空助手占位", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("请不要丢失");
    s.startStreaming();
    expect(useSessionStore.getState().messages).toHaveLength(2);

    s.rollbackPendingTurn();
    expect(useSessionStore.getState().messages).toEqual([]);
    expect(useSessionStore.getState().streaming).toBe(false);
  });

  it("失败请求的原位重试会删除该轮可见尾部", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushAssistant("之前的答复");
    s.pushUser("请重试");
    s.pushAssistant("请求失败");
    const retryMessage = useSessionStore.getState().messages[1];

    s.discardMessagesFrom("A", retryMessage.id);

    expect(useSessionStore.getState().messages).toHaveLength(1);
    expect(textOf(0)).toBe("之前的答复");
  });

  it("已有流式内容时不回滚已开始的 turn", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("q");
    s.startStreaming();
    s.applyUpdate(chunk("partial", "A"));

    s.rollbackPendingTurn();
    expect(useSessionStore.getState().messages).toHaveLength(2);
    expect(textOf(1)).toBe("partial");
  });

  it("foreign update 无监听也不污染当前会话(路由到各自 transcript)", () => {
    const s = useSessionStore.getState();
    s.setSession("B");
    // 归属 X(无 transcript、无监听)→ 创建 transcripts[X],B 不变。
    s.applyUpdate(chunk("stray", "X"));
    expect(useSessionStore.getState().messages).toEqual([]);
    expect(useSessionStore.getState().transcripts["X"].messages.length).toBe(1);
  });

  it("缓存命中时屏蔽回放 update;clearReplaySuppression 后恢复", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("q");
    s.applyUpdate(chunk("real", "A"));
    s.setSession("B");
    s.setSession("A"); // 命中缓存 → suppressReplay=true
    expect(useSessionStore.getState().transcripts["A"].suppressReplay).toBe(
      true,
    );

    // 回放重发的历史 chunk 必须被丢弃,不能合并/重复。
    s.applyUpdate({ ...chunk("REPLAYED", "A"), _meta: { isReplay: true } });
    expect(textOf(1)).toBe("real");

    // load 结束后清除抑制,真正的新一轮 update 才能进入。
    s.clearReplaySuppression("A");
    s.applyUpdate(chunk("LIVE", "A"));
    expect(textOf(1)).toBe("realLIVE");
  });

  it("恢复游标只应用增量事件，并按事件 ID 去除晚到的重复通知", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate({ ...chunk("已显示", "A"), _meta: { promptId: "first", eventId: "A-1" } });
    s.applyUpdate({
      __sessionId: "A", sessionUpdate: "turn_completed", prompt_id: "first", stop_reason: "end_turn",
      _meta: { eventId: "A-2" },
    });
    expect(useSessionStore.getState().transcripts.A.completionCursor).toBe("A-2");
    s.beginHistoryReplay("A");
    const meta = { promptId: "second", promptIndex: 1, eventId: "A-3" };
    s.applyUpdate({ ...chunk("已显示", "A"), _meta: { promptId: "first", eventId: "A-1", isReplay: true } });
    s.applyUpdate({ ...chunk("恢复后接上", "A"), _meta: { ...meta, isReplay: true, desktopCatchup: true } });
    s.finishHistoryReplay("A");
    expect(s.adoptRecoveredTurn("A", "second")).toBe(true);
    s.applyUpdate({ ...chunk("恢复后接上", "A"), _meta: meta });
    expect(useSessionStore.getState().messages.map(userMessageTextForTest)).toEqual(["已显示", "恢复后接上"]);
    expect(useSessionStore.getState().streaming).toBe(true);
  });

  it("回放只把记忆来源关联到对应回复，不开启另一轮任务", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate({ ...chunk("旧回复", "A"), _meta: { promptId: "first" } });
    s.applyUpdate({
      __sessionId: "A", sessionUpdate: "turn_completed", prompt_id: "first", stop_reason: "end_turn",
    });
    s.startStreaming("A", "second");
    s.applyUpdate({
      __sessionId: "A", sessionUpdate: "memory_context_used",
      sources: ["global/MEMORY.md", "workspace/decision.md", "workspace/decision.md"],
      _meta: { promptId: "first", eventId: "A-73", isReplay: true },
    });
    const state = useSessionStore.getState();
    expect(state.messages.find(message => message.promptId === "first")?.memorySources)
      .toEqual(["global/MEMORY.md", "workspace/decision.md"]);
    expect(state.messages.find(message => message.id === state.streamingMessageId)?.promptId).toBe("second");
  });

  it.each(["completed", "failed"] as const)("历史回放先关闭假运行状态，迟到的 %s 回执替换临时标记", status => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "生成99乘法表" },
      _meta: { promptIndex: 3, isReplay: true },
      __sessionId: "A",
    } as never);
    s.applyUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "write-plan",
      title: "Write plan.md",
      kind: "edit",
      status: "in_progress",
      content: [{ type: "text", text: "已开始准备内容" }],
      _meta: { promptIndex: 3, isReplay: true },
      __sessionId: "A",
    } as never);

    expect(useSessionStore.getState().streaming).toBe(true);
    const replayMessages = useSessionStore.getState().messages;
    expect(replayMessages[replayMessages.length - 1]).toMatchObject({
      role: "assistant",
      complete: false,
      replayed: true,
    });

    s.finalizeIncompleteReplay("A");

    const finalizedMessages = useSessionStore.getState().messages;
    const assistant = finalizedMessages[finalizedMessages.length - 1];
    expect(useSessionStore.getState().streaming).toBe(false);
    expect(assistant).toMatchObject({
      complete: true,
      stopReason: "cancelled",
      cancellationCategory: "session_replay_incomplete",
    });
    expect(assistant?.parts[0]).toMatchObject({
      kind: "tool_call",
      toolCall: { status: "failed", failureCode: "replay_result_missing" },
    });

    s.applyUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "write-plan",
      status,
      ...(status === "failed" ? { rawOutput: { desktopToolFailure: "permission_denied" } } : {}),
      __sessionId: "A",
    });

    const updatedMessages = useSessionStore.getState().messages;
    const updated = updatedMessages[updatedMessages.length - 1]?.parts[0];
    if (updated?.kind !== "tool_call") throw new Error("缺少更新后的工具记录");
    expect(updated.toolCall.status).toBe(status);
    expect(updated.toolCall.failureCode).toBe(status === "failed" ? "permission_denied" : undefined);
    expect(updated.toolCall.content).toEqual([{ type: "text", text: "已开始准备内容" }]);
    expect(toolExecutionState(updated.toolCall, true).state).toBe(status);
  });

  it("清理并重试不完整的历史时保留当前审批，已关闭的审批不会复活", () => {
    const s = useSessionStore.getState();
    const id = "incomplete-plan";
    const currentApproval = { sessionId: id, requestId: "parked", toolCallId: "plan-tool", planContent: "等待批准" };
    s.setSession(id);
    s.beginHistoryReplay(id);
    s.applyUpdate({ ...chunk("不完整的历史回复", id), _meta: { isReplay: true } });
    s.finishHistoryReplay(id, false);
    s.requestPlanApproval(currentApproval);
    s.dismissPlanApproval("closed", id);

    s.finalizeIncompleteReplay(id);
    expect(useSessionStore.getState().streaming).toBe(false);
    expect(useSessionStore.getState().planApproval).toEqual(currentApproval);

    s.beginHistoryReplay(id);
    try {
      expect(useSessionStore.getState().messages).toEqual([]);
      s.requestPlanApproval({ ...currentApproval, requestId: "closed" });
      expect(useSessionStore.getState().transcripts[id].planApprovals).toEqual([currentApproval]);
      expect(useSessionStore.getState().planApproval).toEqual(currentApproval);
    } finally {
      s.finishHistoryReplay(id);
    }
  });

  it("已完成会话的历史回放缺少结束事件时不再显示生成中或误报取消", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "思考过程" },
      _meta: { isReplay: true },
      __sessionId: "A",
    } as never);
    s.applyUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "你好！我是 Echo。" },
      _meta: { isReplay: true },
      __sessionId: "A",
    } as never);

    expect(useSessionStore.getState().streaming).toBe(true);
    s.finalizeIncompleteReplay("A", true);

    const state = useSessionStore.getState();
    const assistant = state.messages[state.messages.length - 1];
    expect(state.streaming).toBe(false);
    expect(state.streamingMessageId).toBeNull();
    expect(assistant).toMatchObject({ complete: true, stopReason: "end_turn" });
    expect(assistant.cancellationCategory).toBeUndefined();
    expect(assistant.agentResult).toBeUndefined();
    expect(assistant.parts.some((part) => part.kind === "text" && part.text === "你好！我是 Echo。"))
      .toBe(true);
  });

  it("重放的 turn_completed 直接结束历史回复的生成态", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "你好！我是 Echo。" },
      _meta: { isReplay: true },
      __sessionId: "A",
    } as never);
    s.applyUpdate({
      sessionUpdate: "turn_completed",
      prompt_id: "prompt-1",
      stop_reason: "end_turn",
      _meta: { isReplay: true },
      __sessionId: "A",
    } as never);

    const state = useSessionStore.getState();
    expect(state.streaming).toBe(false);
    expect(state.messages[state.messages.length - 1]).toMatchObject({
      complete: true,
      stopReason: "end_turn",
    });
  });

  it("旧会话只有回复正文而没有完成状态时静默结束历史生成态", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "已有回复" },
      _meta: { isReplay: true },
      __sessionId: "A",
    } as never);

    s.finalizeIncompleteReplay("A");

    const state = useSessionStore.getState();
    expect(state.streaming).toBe(false);
    expect(state.messages[state.messages.length - 1]).toMatchObject({ complete: true });
    expect(state.messages[state.messages.length - 1].stopReason).toBeUndefined();
  });

  it("历史收尾不会误停缓存中的真实后台运行", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("正在执行的任务");
    s.startStreaming("A", "live-prompt");
    s.applyUpdate(chunk("正在修改", "A"));

    s.finalizeIncompleteReplay("A");

    expect(useSessionStore.getState().streaming).toBe(true);
    const liveMessages = useSessionStore.getState().messages;
    expect(liveMessages[liveMessages.length - 1]).toMatchObject({
      complete: false,
      promptId: "live-prompt",
    });
  });

  it("stopStreaming 保留已流出内容并清 streaming 标志", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("q");
    s.startStreaming();
    s.applyUpdate(chunk("partial", "A"));
    expect(useSessionStore.getState().streaming).toBe(true);

    s.stopStreaming();
    expect(useSessionStore.getState().streaming).toBe(false);
    expect(useSessionStore.getState().streamingMessageId).toBeNull();
    // 已流出的文本保留,且该 assistant 消息被标记 complete。
    expect(textOf(1)).toBe("partial");
    expect(useSessionStore.getState().messages[1].complete).toBe(true);
    expect(useSessionStore.getState().messages[1].startedAt).toEqual(expect.any(Number));
    expect(useSessionStore.getState().messages[1].completedAt).toEqual(expect.any(Number));
    expect(useSessionStore.getState().messages[1].stopReason).toBe("cancelled");
  });

  it("错误提示不伪造终态，流式只由真实生命周期事件结束", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.startStreaming();
    s.applyUpdate(chunk("still running", "A"));

    s.setError("停止请求失败");

    expect(useSessionStore.getState().error).toBe("停止请求失败");
    expect(useSessionStore.getState().streaming).toBe(true);
    expect(useSessionStore.getState().messages[0].complete).toBe(false);
  });

  it("stopStreaming 按 sessionId 终止后台会话，不污染当前会话", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("A question");
    s.startStreaming();
    s.applyUpdate(chunk("A partial", "A"));
    s.setSession("B");
    s.pushUser("B question");
    s.startStreaming();
    s.applyUpdate(chunk("B partial", "B"));

    s.stopStreaming("A");

    const state = useSessionStore.getState();
    expect(state.transcripts.A.streamingMessageId).toBeNull();
    expect(state.transcripts.B.streamingMessageId).not.toBeNull();
    expect(state.sessionId).toBe("B");
    expect(state.streaming).toBe(true);
  });

  it("dropSessionCache 后切回走空(交给回放重建)", () => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.pushUser("q");
    s.applyUpdate(chunk("x", "A"));
    s.setSession("B");
    s.dropSessionCache("A");
    expect(useSessionStore.getState().transcripts["A"]).toBeUndefined();
    s.setSession("A"); // 无缓存 → 空,不抑制
    expect(useSessionStore.getState().messages).toEqual([]);
    expect(useSessionStore.getState().transcripts["A"].suppressReplay).toBe(
      false,
    );
  });
});

describe("tool_call content 归一化 (normalizeToolCallContent)", () => {
  beforeEach(resetStore);

  /** 注入一条 tool_call update,返回生成的 ToolCallView。 */
  const applyToolCall = (content: unknown) => {
    const s = useSessionStore.getState();
    s.setSession("A");
    s.applyUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "Read foo.png",
        kind: "read_file",
        status: "completed",
        content,
        __sessionId: "A",
      } as unknown as Parameters<
        ReturnType<typeof useSessionStore.getState>["applyUpdate"]
      >[0],
    );
    const msg = useSessionStore
      .getState()
      .messages.find((m) => m.role === "assistant")!;
    const part = msg.parts.find((p) => p.kind === "tool_call")! as unknown as {
      toolCall: { content: Record<string, unknown>[] };
    };
    return part.toolCall.content;
  };

  it("ACP image content(EchoAgent read_file 读图片/PDF)→ 前端 image 块", () => {
    const out = applyToolCall([
      {
        type: "content",
        content: { type: "image", data: "aGVsbG8=", mimeType: "image/png", uri: "file:///tmp/foo.png" },
      },
    ]);
    expect(out).toEqual([
      { type: "image", data: "aGVsbG8=", mimeType: "image/png", uri: "file:///tmp/foo.png" },
    ]);
  });

  it("多页 PDF 的多个 image 块都保留顺序", () => {
    const out = applyToolCall([
      { type: "content", content: { type: "image", data: "AAAA", mimeType: "image/png" } },
      { type: "content", content: { type: "image", data: "BBBB", mimeType: "image/jpeg" } },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png", uri: undefined });
    expect(out[1].mimeType).toBe("image/jpeg");
  });

  it("resource_link 降级为 name+uri 文本,不再静默丢失", () => {
    const out = applyToolCall([
      { type: "content", content: { type: "resource_link", name: "报告", uri: "file:///tmp/r.md" } },
    ]);
    expect(out).toEqual([{ type: "text", text: "报告\nfile:///tmp/r.md" }]);
  });

  it("embedded resource 的 text 内容被提取", () => {
    const out = applyToolCall([
      { type: "content", content: { type: "resource", resource: { uri: "file:///x", text: "inline" } } },
    ]);
    expect(out).toEqual([{ type: "text", text: "inline" }]);
  });

  it("ACP diff(oldText/newText 扁平)→ 嵌套 diff.old/new", () => {
    const out = applyToolCall([
      { type: "diff", path: "a.txt", oldText: "1", newText: "2" },
    ]);
    expect(out).toEqual([{ type: "diff", diff: { path: "a.txt", old: "1", new: "2" } }]);
  });

  it("terminal → command_output 占位(保持旧行为)", () => {
    const out = applyToolCall([{ type: "terminal", terminalId: "t1" }]);
    expect(out).toEqual([{ type: "command_output", command: undefined, output: "[terminal t1]" }]);
  });

  it("工具输出块数有上限，避免恶意 MCP 卡死界面", () => {
    const out = applyToolCall(Array.from({ length: 300 }, (_, index) => ({
      type: "content",
      content: { type: "text", text: String(index) },
    })));
    expect(out).toHaveLength(256);
    expect(out[255]).toEqual({ type: "text", text: "255" });
  });
});

it("目标状态按会话隔离，清除事件不改变普通会话和流式状态", () => {
  resetStore();
  const store = useSessionStore.getState();
  store.setSession("A");
  const update = { __sessionId: "A", sessionUpdate: "goal_updated", goal_id: "g", status: "active", objective: "整理资料" } as const;
  store.applyUpdate({ ...update, _meta: { promptId: "goal-prompt" } });
  store.setSession("B");
  store.applyUpdate({ ...update, status: "user_paused" });
  expect(useSessionStore.getState().transcripts.A.goal?.promptId).toBe("goal-prompt");
  expect(useSessionStore.getState().transcripts.A.goal?.status).toBe("user_paused");
  expect(useSessionStore.getState().transcripts.B.goal).toBeUndefined();
  expect(useSessionStore.getState().streaming).toBe(false);
  store.applyUpdate({ ...update, status: "complete", goal_id: "old" });
  expect(useSessionStore.getState().transcripts.A.goal?.id).toBe("g");
  store.applyUpdate({ ...update, status: "cleared", goal_id: "", objective: "" });
  expect(useSessionStore.getState().transcripts.A.goal).toBeUndefined();
});
