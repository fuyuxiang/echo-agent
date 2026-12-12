import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { subscribeAgentEvents } from "../agent-client";
import { useSessionStore } from "@/stores/session-store";
import { usePermissionStore } from "@/stores/permission-store";
import { MessageItem } from "@/components/MessageItem";
import { PermissionInlineCard } from "@/components/PermissionDialog";
import { ThemeProvider } from "@/components/ThemeProvider";
import type { AcpSessionUpdate, PermissionRequest } from "../types";
import fixture from "./fixtures/acp-wire.json";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  useSessionStore.setState(useSessionStore.getInitialState());
  usePermissionStore.getState().clearAll();
  vi.mocked(invoke).mockResolvedValue({ permissions: [], questions: [], folderTrustRequests: [], planApprovals: [] });
});

it("Rust 序列化的权限请求经真实审批卡把选项回传给对应的原生请求", async () => {
  let deliver!: (payload: PermissionRequest) => void;
  vi.mocked(listen).mockImplementation(async (event, handler) => {
    expect(event).toBe("agent://permission");
    deliver = payload => handler({ event, id: 1, payload } as Parameters<typeof handler>[0]);
    return () => {};
  });
  const options = fixture.permission.options.map<PermissionRequest["options"][number]>(({ kind, ...option }) => {
    if (kind !== "allow" && kind !== "deny") throw new Error(`Unexpected wire permission option ${kind}`);
    return { ...option, kind };
  });
  const request = { ...fixture.permission, options } satisfies PermissionRequest;
  vi.mocked(invoke).mockResolvedValue(true);
  const stop = await subscribeAgentEvents({ onPermission: usePermissionStore.getState().request });
  try {
    deliver({ ...request, requestId: "unrelated", sessionId: "other-session" });
    deliver(request);
    render(<PermissionInlineCard sessionId={request.sessionId} />);
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "允许一次" })).not.toBeInTheDocument());
    expect(invoke).toHaveBeenCalledExactlyOnceWith("agent_resolve_permission", {
      requestId: "wire-permission", optionId: "allow-wire", cancelled: false,
    });
    expect(usePermissionStore.getState().queues["other-session"]).toMatchObject([{ requestId: "unrelated" }]);
  } finally { stop(); }
});

it("由 Rust ACP 与 Tauri 序列化校验的事件经过真实客户端、Store 和消息 UI", async () => {
  const events = new Map<string, (payload: unknown) => void>();
  const unlisten = vi.fn();
  vi.mocked(listen).mockImplementation(async (name, handler) => {
    events.set(name, payload => handler({ payload } as never));
    return unlisten;
  });
  const store = useSessionStore.getState();
  store.setSession("wire-session");
  store.startStreaming("wire-session", "wire-prompt");
  store.setSession("foreground");
  const stop = await subscribeAgentEvents({ onUpdate: store.applyUpdate, onComplete: store.markComplete });
  try {
    for (const update of fixture.updates) events.get("agent://update")!(update);
    expect(useSessionStore.getState().messages).toEqual([]);
    const live = useSessionStore.getState().transcripts["wire-session"];
    const tool = live.messages.flatMap(m => m.parts).find(p => p.kind === "tool_call");
    expect(tool).toMatchObject({ kind: "tool_call", toolCall: {
      toolCallId: "wire-tool", kind: "other", status: "completed",
      rawInput: { path: "/工作区/文件 说明.md" },
      content: [{ type: "text", text: "读取结果" }, { type: "diff", diff: { path: "文件 说明.md", old: "", new: "新文件正文" } }],
    } });
    expect(live.plan?.entries).toEqual([{ content: "核验中文文件", priority: "high", status: "completed" }]);
    events.get("agent://complete")!(fixture.complete);
    const completed = useSessionStore.getState().transcripts["wire-session"];
    expect(completed.streamingMessageId).toBeNull();
    render(<ThemeProvider><MessageItem message={completed.messages[0]} streaming={false} /></ThemeProvider>);
    expect(screen.getByText("完成中文分析")).toBeVisible();
    store.startStreaming("wire-session", "failed-prompt");
    events.get("agent://complete")!(fixture.failure);
    expect(useSessionStore.getState().transcripts["wire-session"].messages.slice(-1)[0]).toMatchObject({
      complete: true, stopReason: "cancelled", cancellationCategory: "HookDenied", agentResult: "策略拒绝",
    });
    expect(useSessionStore.getState().sessionId).toBe("foreground");
  } finally { stop(); }
  expect(unlisten).toHaveBeenCalledTimes(2);
});

it("当前 ACP 类型拒绝旧数组 chunk 和嵌套 tool delta，旧 type 输入仍显式兼容", () => {
  const wire: AcpSessionUpdate = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "当前格式" } };
  // @ts-expect-error ACP ContentChunk contains one block, never a block array.
  const invalidChunk: AcpSessionUpdate = { sessionUpdate: "agent_message_chunk", content: [{ type: "text", text: "旧数组" }] };
  // @ts-expect-error ACP ToolCallUpdateFields are flattened, never nested in update.
  const invalidDelta: AcpSessionUpdate = { sessionUpdate: "tool_call_update", toolCallId: "t", update: { status: "completed" } };
  void invalidChunk; void invalidDelta;
  const store = useSessionStore.getState();
  store.setSession("compat");
  store.applyUpdate(wire);
  store.applyUpdate({ type: "agent_message_chunk", content: [{ type: "text", text: "旧数据" }] });
  expect(useSessionStore.getState().messages[0].parts).toEqual([{ kind: "text", text: "当前格式旧数据" }]);
});
