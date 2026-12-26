/**
 * Subagent live runtime store — 对齐 EchoAgent `team-runtime` / `getSubagentList`。
 *
 * Receives `agent://subagent` events forwarded by bridge.rs from both the live
 * and durable replay rails. Maintains a per-parent-session map of active and
 * completed subagents with task provenance, progress and final evidence.
 */
import { create } from "zustand";
import type { SubagentLiveEvent } from "@/lib/types";

export interface SubagentRuntime {
  /** Subagent id (= child session id). */
  id: string;
  /** Child session id (may differ on resume). */
  childSessionId?: string;
  /** Parent prompt/turn that created the child. */
  parentPromptId?: string;
  /** Human-readable description / task title. */
  description: string;
  /** Agent type ("general-purpose", "explore", etc.). */
  subagentType?: string;
  model?: string;
  persona?: string;
  role?: string;
  effectiveContextSource?: string;
  contextNormalized?: boolean;
  capabilityMode?: string;
  resumedFrom?: string;
  workflowRunId?: string;
  /** "running" | "completed" | "failed" | "cancelled". */
  status: string;
  /** Elapsed wall-clock time in ms. */
  durationMs?: number;
  /** Completed turns. */
  turnCount?: number;
  /** Total tool calls. */
  toolCallCount?: number;
  /** Tokens used. */
  tokensUsed?: number;
  /** Context window capacity in tokens. */
  contextWindowTokens?: number;
  /** Context usage percentage (0-100). */
  contextUsagePct?: number;
  /** Distinct tool names called. */
  toolsUsed?: string[];
  errorCount?: number;
  /** Error message (finished only). */
  error?: string;
  /** Final output (finished only). */
  output?: string;
  /** Durable ordering metadata. */
  occurredAt?: number;
  isReplay?: boolean;
}

interface SubagentState {
  /** parentSessionId → subagentId → runtime (insertion-ordered via Map). */
  bySession: Record<string, Record<string, SubagentRuntime>>;
  /** Apply a agent://subagent event (spawned/progress/finished). */
  applyEvent: (e: SubagentLiveEvent) => void;
  /** Get all subagents for a session, ordered by insertion (running first). */
  getForSession: (sessionId: string | null) => SubagentRuntime[];
  /** Remove finished subagents for a session (cleanup after dismissal). */
  clearFinished: (sessionId: string) => void;
  /** Remove projections for conversation turns replaced by an acknowledged edit. */
  removePrompts: (sessionId: string, promptIds: string[]) => void;
  /** Drop all subagents for a session (deletion or before authoritative replay). */
  clearSession: (sessionId: string) => void;
}

export const useSubagentStore = create<SubagentState>((set, get) => ({
  bySession: {},

  applyEvent: (e) =>
    set((s) => {
      const sessionMap = s.bySession[e.sessionId] ?? {};
      const prev = sessionMap[e.subagentId];
      // Late spawn or progress events can fill gaps in a finished record.
      // The finish owns any fields it already supplied, including zero counts.
      const terminal = prev && prev.status !== "running" && e.phase !== "finished" ? prev : undefined;
      const preferred = terminal ?? e;
      const fallback = terminal ? e : prev;
      const next: SubagentRuntime = {
        id: e.subagentId,
        childSessionId: preferred.childSessionId ?? fallback?.childSessionId,
        parentPromptId: preferred.parentPromptId ?? fallback?.parentPromptId,
        description: (terminal?.description || e.description) ?? prev?.description ?? "",
        subagentType: preferred.subagentType ?? fallback?.subagentType,
        model: preferred.model ?? fallback?.model,
        persona: preferred.persona ?? fallback?.persona,
        role: preferred.role ?? fallback?.role,
        effectiveContextSource: preferred.effectiveContextSource ?? fallback?.effectiveContextSource,
        contextNormalized: preferred.contextNormalized ?? fallback?.contextNormalized,
        capabilityMode: preferred.capabilityMode ?? fallback?.capabilityMode,
        resumedFrom: preferred.resumedFrom ?? fallback?.resumedFrom,
        workflowRunId: preferred.workflowRunId ?? fallback?.workflowRunId,
        status: preferred.status ?? fallback?.status ?? "running",
        durationMs: preferred.durationMs ?? fallback?.durationMs,
        turnCount: preferred.turnCount ?? fallback?.turnCount,
        toolCallCount: preferred.toolCallCount ?? fallback?.toolCallCount,
        tokensUsed: preferred.tokensUsed ?? fallback?.tokensUsed,
        contextWindowTokens: preferred.contextWindowTokens ?? fallback?.contextWindowTokens,
        contextUsagePct: preferred.contextUsagePct ?? fallback?.contextUsagePct,
        toolsUsed: preferred.toolsUsed ?? fallback?.toolsUsed,
        errorCount: preferred.errorCount ?? fallback?.errorCount,
        error: preferred.error ?? fallback?.error,
        output: preferred.output ?? fallback?.output,
        occurredAt: preferred.occurredAt ?? fallback?.occurredAt,
        // Native live events omit this flag. Their source is still known.
        isReplay: preferred.isReplay === true,
      };
      return {
        bySession: {
          ...s.bySession,
          [e.sessionId]: { ...sessionMap, [e.subagentId]: next },
        },
      };
    }),

  getForSession: (sessionId) => {
    if (!sessionId) return [];
    const map = get().bySession[sessionId];
    if (!map) return [];
    // Sort: running first, then by insertion order.
    return Object.values(map).sort((a, b) => {
      const aRunning = a.status === "running" ? 0 : 1;
      const bRunning = b.status === "running" ? 0 : 1;
      return aRunning - bRunning;
    });
  },

  clearFinished: (sessionId) =>
    set((s) => {
      const map = s.bySession[sessionId];
      if (!map) return s;
      const filtered: Record<string, SubagentRuntime> = {};
      for (const [id, rt] of Object.entries(map)) {
        if (rt.status === "running") filtered[id] = rt;
      }
      return { bySession: { ...s.bySession, [sessionId]: filtered } };
    }),

  removePrompts: (sessionId, promptIds) =>
    set((state) => {
      const subagents = state.bySession[sessionId];
      if (!subagents) return state;
      const remaining = Object.entries(subagents).filter(([, subagent]) =>
        !subagent.parentPromptId || !promptIds.includes(subagent.parentPromptId));
      if (remaining.length === Object.keys(subagents).length) return state;
      return { bySession: { ...state.bySession, [sessionId]: Object.fromEntries(remaining) } };
    }),

  clearSession: (sessionId) =>
    set((s) => {
      if (!s.bySession[sessionId]) return s;
      const next = { ...s.bySession };
      delete next[sessionId];
      return { bySession: next };
    }),
}));
