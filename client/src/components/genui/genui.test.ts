import { describe, expect, it } from "vitest";
import { evaluate, parseReceipt, publicState, referenceText, type Receipt } from "./protocol";
import { useSessionStore } from "@/stores/session-store";
import { partitionAssistantParts } from "@/lib/execution-process";

const receipt: Receipt = {
  schemaVersion: 1,
  title: "参数",
  mode: "sandbox",
  widgetId: "018dd56c-13a8-7ffd-9f51-c997bfac12d6",
  revision: 1,
  toolCallId: "call-1",
  promptId: "user-1",
  fallbackText: "摘要",
};
describe("GenUI", () => {
  it.each(["echo", "task"])("ingests compact receipts in %s without duplicate process rows", (session) => {
    useSessionStore.setState(useSessionStore.getInitialState());
    const store = useSessionStore.getState();
    store.setSession(session);
    const event = {
      __sessionId: session,
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "render_ui",
      kind: "other",
      status: "completed",
      rawOutput: { echoGenUI: receipt },
      _meta: { "echo.agent/tool": { version: 1, name: "render_ui" }, isReplay: session === "task" },
    };
    store.applyUpdate(event as never);
    store.applyUpdate(event as never);
    const [message] = useSessionStore.getState().messages;
    expect(message.parts).toHaveLength(1);
    expect(message.parts[0]).toMatchObject({ kind: "tool_call", toolCall: { widgetReceipt: receipt } });
    const groups = partitionAssistantParts(message.parts, { includePublicProgress: session === "echo" });
    expect(groups.processParts).toHaveLength(0);
  });
  it("rejects lookalike results and mismatched calls", () => {
    const output = { echoGenUI: receipt };
    expect(parseReceipt(output, "other", "call-1")).toBeUndefined();
    expect(parseReceipt(output, "render_ui", "other")).toBeUndefined();
    expect(parseReceipt({ echoGenUI: { ...receipt, revision: 0 } }, "render_ui", "call-1")).toBeUndefined();
  });
  it("evaluates data only, handles undefined math and lazy conditions", () => {
    expect(evaluate(["if", ["gt", "$x", 2], ["mul", 3, ["add", 2, "$x"]], ["bad"]], { x: 4 })).toBe(18);
    expect(evaluate(["div", 1, 0], {})).toBeNull();
    expect(evaluate("$constructor", {})).toBe("");
    expect(() => evaluate(["exec", "abc"], {})).toThrow();
  });
  it("shares a snapshot on demand, keeping widget-only state local", () => {
    const state = { modelContent: { count: 4 }, privateContent: { value: "internal" } };
    const record = {
      receipt,
      state,
      stateVersion: 2,
      spec: { ...receipt, mode: "sandbox" as const, content: "<p>source</p>" },
    };
    const text = referenceText(record);
    expect(text).toContain('"count":4');
    expect(text).not.toMatch(/internal|source/);
    expect(referenceText(record, "", true)).toContain("source");
    expect(publicState({ title: "ok", password: "no" })).toEqual({ title: "ok" });
  });
});
