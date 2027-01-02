import { create } from "zustand";
import { parseReceipt, type Receipt as GenUIReceipt } from "@/components/genui/protocol";
import { documentProgressFromRawOutput, type DocumentProgress } from "@/lib/document-progress";
import { REPLAY_RESULT_MISSING } from "@/lib/tool-execution-state";
import type {
  Plan,
  PlanUpdate,
  PromptComplete,
  SessionUpdate,
  ToolCallContent,
  ToolCallUpdate,
  UsageUpdate,
} from "@/lib/types";
import {
  ATTACHMENTS_META_KEY,
  normalizeAttachmentPaths,
  parseLegacyAttachmentPrompt,
  stripAttachmentTransportContext,
  stripInjectedUserContext,
  replayReplyQuotes,
  type ReplyQuote,
} from "@/lib/user-message";
import {
  persistSessionControl,
  readPersistedSessionControl,
  type SessionControl,
  type SessionControlAction,
} from "@/lib/session-control";
import { isFailedTurn, terminalSessionStatus } from "@/lib/turn-status";
import { readTurnIdentity, validPromptIndex, type ExecutionTurn } from "@/lib/execution-turn";
import { documentVerificationFromRawOutput, officeReceiptFromRawOutput, type DocumentExportReceipt, type DocumentVerificationReceipt } from "@/lib/document-export";
import { knowledgeToolContent } from "@/lib/knowledge-tool-output";
import { liveInfoToolContent } from "@/lib/live-info-tool-output";
import { readMessageTimestamp } from "@/lib/message-time";
import { settleQueuedPrompt, useMessageQueueStore, type WithdrawnDraft } from "./message-queue-store";

/**
 * A single chat message in the transcript the UI renders.
 *
 * `assistant` messages accumulate `agent_message_chunk` text deltas and may
 * carry tool-call cards interleaved with text. We model the body as an
 * ordered list of "parts" so streaming stays in order.
 */
export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  parts: MessagePart[];
  /** Local paths attached to a user prompt, in selection order. */
  attachments?: string[];
  replyQuotes?: ReplyQuote[];
  /** Exact model-facing prompt before Runtime execution. Hidden expert/project
   * context may differ from the visible text and must survive regeneration. */
  agentText?: string;
  /** ACP prompt index used to merge replayed text/image chunks into one turn. */
  promptIndex?: number;
  continuationOf?: string;
  /** Stable terminal id used to deduplicate live and durable completion rails. */
  promptId?: string;
  /** A local rejection can precede the user echo. Retry only its own outbox row. */
  retryQueueItemId?: string;
  /** Native execution boundary, including internal background follow-ups. */
  execution?: ExecutionTurn;
  /** Source identities from the memory context that Runtime assembled for this turn. */
  memorySources?: string[];
  /** False while the assistant is still streaming this message. */
  complete: boolean;
  /** Original Runtime event times for the message action bars. */
  sentAt?: number;
  endedAt?: number;
  /** Local wall-clock metadata for live turns. Historical replay may omit it. */
  startedAt?: number;
  completedAt?: number;
  /** Local receipt time of an accepted live progress event; never replay time. */
  lastActivityAt?: number;
  modelRetry?: { attempt: number; maxRetries?: number; kind?: string; statusCode?: number; nextAttemptAt?: number };
  modelStatusCode?: number;
  /** True only for an assistant reconstructed from durable history replay.
   *  This lets the UI close a truncated historical tail without cancelling a
   *  genuinely live turn that is still running in the background. */
  replayed?: boolean;
  /** Terminal reason when the bridge supplied one (for cancelled/error UX). */
  stopReason?: string;
  cancelTrigger?: string;
  cancellationCategory?: string;
  agentResult?: string;
}

/** Optional producer metadata. Unmarked ACP message text remains public. */
export type AssistantMessagePhase = "commentary" | "partial_answer" | "final_answer";
interface ExecutionPartMetadata {
  streamId?: string;
  /** Snapshot of the real active plan entry, never a generated UI plan. */
  stageTitle?: string;
}
export type MessagePart = (
  | { kind: "text"; text: string; phase?: AssistantMessagePhase }
  | { kind: "thought"; text: string }
  | { kind: "tool_call"; toolCall: ToolCallView }
) & ExecutionPartMetadata;

/** A tool-call card rendered inline. Mirrors a subset of ToolCallUpdate. */
export interface ToolCallView {
  widgetReceipt?: GenUIReceipt;
  completedAt?: number;
  /** Immutable link from a native background admission to its launching tool. */
  backgroundTask?: { id: string; description?: string };
  /** Runtime tool identity and event times used to verify sequential retries. */
  toolName?: string;
  startedAt?: number;
  finishedAt?: number;
  documentProgress?: DocumentProgress;
  toolCallId: string;
  title: string;
  kind: string;
  status: "in_progress" | "completed" | "failed";
  content: ToolCallContent[];
  rawInput?: unknown;
  failureCode?: string;
  approvalWaitMs?: number;
  mcpError?: string;
  /** Native Office receipt derived from the Runtime's trusted MCP rawOutput. */
  officeReceipt?: DocumentExportReceipt;
  documentVerification?: DocumentVerificationReceipt;
}

interface Usage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export type AgentMode = "default" | "ask" | "plan" | "browser_use" | "computer_use";

/** One parked `echo.agent/exit_plan_mode` reverse request. */
export interface PlanApprovalRequest {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  planContent?: string;
}

/**
 * Per-session transcript — the single source of truth.
 *
 * Historically the store kept ONE global `messages`/`streamingMessageId` and
 * wiped them on every session switch, which lost the locally-optimistic user
 * bubbles and had nowhere to accumulate a session that kept streaming in the
 * background after the user switched away. Now every session owns its own
 * transcript, and the top-level `messages`/`streaming`/`usage`/`plan` fields
 * are just a *mirror* of the currently-focused session's transcript (so every
 * existing reader keeps working unchanged).
 *
 * `suppressReplay` is set when we switch back to a session we already have a
 * cached transcript for. Only historical events are suppressed; live updates
 * must keep arriving while a history request is in flight.
 */
export interface SessionTranscript {
  messages: ChatMessage[];
  /** Unmatched immutable source links. Notifications can overtake tool cards;
   * consume these on registration, without creating another task lifecycle. */
  pendingBackgroundTasks?: { toolCallId: string; task: NonNullable<ToolCallView["backgroundTask"]> }[];
  /** Non-null while this session has an in-flight assistant message. Doubles
   *  as the per-session "is streaming" flag. */
  streamingMessageId: string | null;
  /** A replacement prompt accepted by the desktop while the previous turn is
   *  being cancelled atomically. It becomes the next streaming assistant as
   *  soon as the runtime echoes the replacement turn. */
  pendingSendNowPromptId: string | null;
  /** A goal can absorb the replacement. Retain its owner's public result
   * until we know whether ownership actually changed. */
  sendNowOwner?: {
    promptId: string;
    completion?: PromptComplete;
    /** The IPC receipt and the streamed goal notifications use separate channels. */
    absorbedBy?: string;
    successorCompletion?: PromptComplete;
    /** Only until the replacement is admitted or rejected on either channel. */
    withdrawn?: WithdrawnDraft;
  };
  /** Empty successful bubbles are removed. Late errors still need an owner. */
  lastSettledPromptId?: string;
  usage: Usage;
  goal?: { id: string; promptId?: string; objective: string; status: string; tokenBudget?: number };
  plan: Plan | null;
  /** Active stage for this turn; older plans remain available for editing. */
  executionStageTitle?: string;
  /** Local plan edits awaiting submission. Lives with the cached transcript. */
  planRevisionDirty?: boolean;
  /** Authoritative mode from ACP CurrentModeUpdate. */
  planMode: boolean;
  /** Full authoritative mode, including Browser Use and Computer Use. */
  agentMode?: AgentMode;
  /** Ordered, replayable approvals owned by this session. */
  planApprovals: PlanApprovalRequest[];
  /** Bounded tombstones fence delayed live events and pending snapshots. */
  closedPlanApprovalRequestIds?: string[];
  /** Completion identity survives removal of an empty assistant placeholder. */
  completedPromptIds?: string[];
  /** Fence delayed updates from turns removed by an acknowledged edit. */
  replacedPromptIds?: string[];
  /** Durable boundary usable only while this transcript projection is retained. */
  completionCursor?: string;
  /** Only this Runtime actor can reuse the current in-memory projection. */
  residentSession?: { id: string; generation: number };
  /** Public completion effects (queue/status) run once, even after durable completion. */
  handledPromptCompletionIds?: string[];
  /** An admitted background turn is waiting for its canonical user echo.
   * Older runtimes do not attach promptId to that first echo. */
  awaitingUserEchoPromptId?: string;
  suppressReplay: boolean;
  incompleteReplay?: boolean;
  /** Prompt ids whose pause/stop was explicitly resumed. Late duplicate
   * terminal events for these turns must not re-arm the control state. */
  dismissedControlPromptIds: string[];
  /** Session-scoped pause/stop barrier. While present, late live chunks cannot
   * recreate a streaming assistant after the user ended the turn. */
  control?: SessionControl;
}

interface SessionState {
  /** Currently focused session. Top-level mirrors below reflect this one. */
  sessionId: string | null;
  /** Per-session transcripts (single source of truth). */
  transcripts: Record<string, SessionTranscript>;

  // --- mirrors of transcripts[sessionId] (read by the UI) ---
  messages: ChatMessage[];
  /** True between `agent_send` and `agent://complete` for the focused session. */
  streaming: boolean;
  /** True during the short cancel-and-replace hand-off between two turns. */
  sendNowPending: boolean;
  /** Last assistant message id being streamed in the focused session. */
  streamingMessageId: string | null;
  usage: Usage;
  plan: Plan | null;
  planRevisionDirty: boolean;
  planApproval: PlanApprovalRequest | null;
  /** Focused session's pause/stop state. Kept outside ChatView so navigation
   * and background automation cannot discard or overwrite it. */
  control?: SessionControl;

  error: string | null;
  runtimeErrorContext: { sessionId: string; promptId: string } | null;
  /** Plan mode on/off — mirror of the focused session's authoritative mode. */
  planMode: boolean;
  /** Full authoritative Runtime mode for the focused session. */
  agentMode: AgentMode;

  // --- lifecycle ---
  setSession: (id: string | null) => void;
  reset: () => void;
  /** Start an assistant placeholder in a specific transcript. Defaults to the
   *  focused conversation for ordinary composer sends. */
  startStreaming: (sessionId?: string, promptId?: string) => void;
  /** Keep the current assistant attached while Runtime atomically replaces it. */
  requestSendNow: (promptId: string, sessionId?: string, withdrawn?: WithdrawnDraft) => void;
  /** Roll back a replacement rejected without a public completion. */
  rejectSendNow: (promptId: string, sessionId?: string) => void;
  absorbSendNow: (sessionId: string, promptId: string, ownerPromptId: string) => PromptComplete | undefined;
  retireSuperseded: (sessionId: string, promptId: string, replacementPromptId: string, restorePrevious?: boolean) => boolean;
  /** Finalize metadata; return whether this is a new completion of the current turn. */
  markComplete: (p: PromptComplete, retryQueueItemId?: string) => boolean;
  /** End a background turn without claiming the later public completion. */
  finalizeTurn: (p: PromptComplete) => boolean;
  /** Arm a pause/stop barrier before sending the native cancel notification. */
  requestControl: (
    sessionId: string,
    action: SessionControlAction,
    promptId?: string,
  ) => SessionControl;
  /** Finalize an accepted control request locally; prompt_complete may follow. */
  confirmControl: (sessionId: string, action: SessionControlAction) => void;
  /** Roll back the barrier when the native request could not be sent. */
  rejectControl: (sessionId: string, action: SessionControlAction) => void;
  /** Explicitly restore a paused/stopped session for a future turn. */
  resumeSession: (sessionId: string) => void;
  /** Reinstate the exact control barrier when optimistic prompt admission is
   *  rejected by the native runtime. */
  restoreControl: (sessionId: string, control: SessionControl) => void;
  /** Finalize every in-flight transcript after a process-wide agent failure. */
  failAllStreaming: (reason?: string, agentResult?: string) => void;
  setError: (e: string | null, runtimeContext?: { sessionId: string; promptId: string }) => void;
  /** Stop a session's stream locally (cancel button): keep any text already
   *  streamed, mark the in-flight message complete, and clear its streaming
   *  flag. Defaults to the focused session. Does NOT talk to the backend. */
  stopStreaming: (sessionId?: string) => void;
  /** Drop the cached transcript for deletion or history reload. History-only
   *  reloads keep live approvals and their dismissal records. */
  dropSessionCache: (id: string, options?: { preservePlanInteractions?: boolean }) => void;
  /** Re-enable replay ingestion for a session once its agentLoadSession call
   *  has finished (so a *new* turn's updates aren't suppressed). */
  clearReplaySuppression: (id?: string) => void;
  /** Begin/end the one owned native replay; refocusing must not fence its tail. */
  beginHistoryReplay: (id: string) => void;
  finishHistoryReplay: (id: string, successful?: boolean, resident?: SessionTranscript["residentSession"]) => void;
  adoptRecoveredTurn: (id: string, promptId: string) => boolean;
  /** Finish only a replay-created, unterminated historical tail after
   *  agentLoadSession returns. A process exit can leave the durable log at a
   *  tool_call with no turn_completed event; that must not look live forever.
   *  A persisted completed status confirms the turn ended normally even when
   *  the replay omitted its terminal update. */
  finalizeIncompleteReplay: (id?: string, knownCompleted?: boolean) => void;

  // --- transcript ops ---
  /** Append a user message (sent optimistically before the round-trip). */
  pushUser: (
    text: string,
    attachments?: string[],
    sessionId?: string,
    agentText?: string,
    continuationOf?: string,
    replyQuotes?: ReplyQuote[],
  ) => void;
  /** Remove the most recent optimistic user message and its empty assistant
   *  placeholder when `agent_send` rejects before the turn starts. */
  rollbackPendingTurn: () => void;
  /** Remove only the edit's placeholder if Runtime has not echoed a revised user message. */
  rejectPendingEdit: (sessionId: string, promptId: string) => boolean;
  /** Remove a visible turn before retrying a request that the Runtime never
   * accepted and therefore cannot expose as a rewindable conversation turn. */
  discardMessagesFrom: (sessionId: string, messageId: string) => void;
  /** Append an assistant message (for preview mode simulation). */
  pushAssistant: (text: string) => void;
  /** Apply a streamed session/update from the backend. The update is routed
   *  to the transcript it belongs to (`__sessionId`, falling back to the
   *  focused session) so background sessions keep accumulating. */
  /** Return true only when the routed transcript accepted a state change. */
  applyUpdate: (u: SessionUpdate & { __sessionId?: string }) => boolean;
  /** Bulk-replace the focused session's messages (history load fallback). */
  setMessages: (msgs: ChatMessage[]) => void;
  /** Replace a plan; only explicit local revisions need submission. */
  setPlan: (plan: Plan | null, options?: { sessionId?: string; localRevision?: boolean }) => void;
  /** Clear only the submitted revision, preserving edits made during the ACK. */
  markPlanRevisionSynced: (plan: Plan, sessionId?: string) => void;
  /** Apply an authoritative mode value to a session (focused by default). */
  setPlanMode: (enabled: boolean, sessionId?: string) => void;
  setAgentMode: (mode: AgentMode, sessionId?: string) => void;
  requestPlanApproval: (request: PlanApprovalRequest) => void;
  dismissPlanApproval: (requestId: string, sessionId?: string) => void;
}

let seq = 0;
const nextId = () => `m${Date.now()}_${seq++}`;

const EMPTY_TRANSCRIPT: SessionTranscript = {
  messages: [],
  streamingMessageId: null,
  pendingSendNowPromptId: null,
  usage: {},
  plan: null,
  planMode: false,
  agentMode: "default",
  planApprovals: [],
  closedPlanApprovalRequestIds: [],
  completedPromptIds: [],
  handledPromptCompletionIds: [],
  suppressReplay: false,
  dismissedControlPromptIds: [],
};

const MAX_MESSAGE_TEXT_CHARS = 2_000_000;
const MAX_TOOL_CONTENT_BLOCKS = 256;
const MAX_TOOL_TEXT_CHARS = 1_000_000;
const MAX_TOOL_DIFF_CHARS = 1_000_000;
const MAX_TOOL_IMAGE_BASE64_CHARS = 16 * 1024 * 1024;
const MAX_PENDING_BACKGROUND_TASK_SOURCES = 256;
const TRUNCATED_OUTPUT_MARKER = "\n\n… 输出过大，已停止在界面中继续累积 …";
const REPLAY_RESULT_MISSING_NOTE = "历史记录缺少这项操作的完成回执。";

function boundedString(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}

function mcpErrorFromRawOutput(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || !("type" in value) || value.type !== "MCP") return;
  const output = "output" in value ? value.output : undefined;
  if (!output || typeof output !== "object" || !("Error" in output)) return;
  return boundedString(output.Error, MAX_TOOL_TEXT_CHARS).trim() || undefined;
}

function toolFailureCode(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || !("desktopToolFailure" in value)) return;
  const code = value.desktopToolFailure;
  if (typeof code === "string" && /^[a-z_]{1,40}$/.test(code)) return code;
}

function boundedRawInput(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    const encoded = JSON.stringify(value);
    if (!encoded || encoded.length <= 256_000) return value;
    return {
      truncated: true,
      preview: encoded.slice(0, 64_000),
      message: "工具参数过大，仅显示前 64,000 个字符",
    };
  } catch {
    return "(工具参数无法显示)";
  }
}

function toolNameFromMeta(meta: Record<string, unknown> | undefined): string | undefined {
  const identity = meta?.["echo.agent/tool"];
  if (!identity || typeof identity !== "object") return undefined;
  const value = identity as Record<string, unknown>;
  return value.version === 1 && typeof value.name === "string" && value.name.trim()
    ? boundedString(value.name,4_096) : undefined;
}

/**
 * Normalize ACP wire-format `ToolCallContent[]` into the shape the frontend
 * `ToolCallCard` expects.
 *
 * ACP (agent-client-protocol-schema 0.11.x) serializes content as:
 *   - text:  { type: "content", content: { type: "text", text: "…" } }
 *   - image: { type: "content", content: { type: "image", data, mimeType, uri? } }
 *   - link:  { type: "content", content: { type: "resource_link", name, uri } }
 *   - diff:  { type: "diff", path, oldText, newText }
 *   - term:  { type: "terminal", terminalId }
 *
 * The frontend expects:
 *   - text:  { type: "text", text: "…" }
 *   - image: { type: "image", data, mimeType, uri? }
 *   - diff:  { type: "diff", diff: { path, old, new } }
 *   - cmd:   { type: "command_output", command?, output }
 *
 * Variants we don't model (audio, embedded resources) degrade to a text
 * fallback carrying their name/uri instead of silently vanishing.
 */
export function normalizeToolCallContent(raw: unknown): ToolCallContent[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[]).slice(0, MAX_TOOL_CONTENT_BLOCKS).map((rawItem) => {
    const item = rawItem && typeof rawItem === "object"
      ? rawItem as Record<string, unknown>
      : {};
    const t = item.type as string;

    // ACP wraps text/images/etc inside { type:"content", content: ContentBlock }.
    if (t === "content") {
      const inner = item.content as Record<string, unknown> | undefined;
      if (inner?.type === "text") {
        return { type: "text" as const, text: boundedString(inner.text, MAX_TOOL_TEXT_CHARS) };
      }
      // EchoAgent's read_file returns ImageContent for image/PDF files
      // (acp_conversion.rs): base64 `data` + `mimeType` (+ optional `uri`).
      if (inner?.type === "image") {
        return {
          type: "image" as const,
          data: boundedString(inner.data, MAX_TOOL_IMAGE_BASE64_CHARS),
          mimeType: boundedString(inner.mimeType, 128) || "image/png",
          uri: typeof inner.uri === "string" ? boundedString(inner.uri, 4_096) : undefined,
        };
      }
      // resource_link carries a human name + URI — degrade to text so the
      // card still shows something useful.
      if (inner?.type === "resource_link") {
        const name = boundedString(inner.name, 4_096);
        const uri = boundedString(inner.uri, 4_096);
        return { type: "text" as const, text: boundedString(uri ? `${name}\n${uri}` : name, MAX_TOOL_TEXT_CHARS) };
      }
      // Embedded resource with inline text — surface the text.
      if (inner?.type === "resource") {
        const res = inner.resource as Record<string, unknown> | undefined;
        if (res && typeof res.text === "string") {
          return { type: "text" as const, text: boundedString(res.text, MAX_TOOL_TEXT_CHARS) };
        }
        return { type: "text" as const, text: "(binary resource)" };
      }
      return { type: "text" as const, text: "" };
    }

    // ACP diff uses flat oldText/newText; frontend expects nested diff.old/new.
    if (t === "diff") {
      const diff = item.diff && typeof item.diff === "object"
        ? item.diff as Record<string, unknown>
        : {};
      return {
        type: "diff" as const,
        diff: {
          path: boundedString(diff.path ?? item.path, 4_096),
          old: boundedString(diff.old ?? item.oldText, MAX_TOOL_DIFF_CHARS),
          new: boundedString(diff.new ?? item.newText, MAX_TOOL_DIFF_CHARS),
        },
      };
    }

    // ACP terminal → frontend command_output placeholder.
    if (t === "terminal") {
      return {
        type: "command_output" as const,
        command: undefined,
        output: `[terminal ${boundedString(item.terminalId, 4_096)}]`,
      };
    }

    if (t === "text") {
      return { type: "text" as const, text: boundedString(item.text, MAX_TOOL_TEXT_CHARS) };
    }
    if (t === "image") {
      return {
        type: "image" as const,
        data: boundedString(item.data, MAX_TOOL_IMAGE_BASE64_CHARS),
        mimeType: boundedString(item.mimeType, 128) || "image/png",
        uri: typeof item.uri === "string" ? boundedString(item.uri, 4_096) : undefined,
      };
    }
    if (t === "command_output") {
      return {
        type: "command_output" as const,
        command: typeof item.command === "string" ? boundedString(item.command, 16_384) : undefined,
        output: boundedString(item.output, MAX_TOOL_TEXT_CHARS),
        exitCode: typeof item.exitCode === "number" || item.exitCode === null
          ? item.exitCode
          : undefined,
      };
    }
    return { type: "text" as const, text: "(不支持的工具输出类型)" };
  });
}

function messageIndexById(messages: ChatMessage[], id?: string | null): number {
  if (!id) return -1;
  const last = messages.length - 1;
  return messages[last]?.id === id ? last : messages.findIndex(message => message.id === id);
}

function latestAssistantPromptId(messages: ChatMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === "assistant") return messages[index].promptId;
  }
  return undefined;
}

function ensureStreamingAssistant(
  messages: ChatMessage[],
  streamingMessageId: string | null,
  promptId?: string,
  replayed = false,
): { messages: ChatMessage[]; id: string; index: number } {
  // Native turns can supply their prompt identity after the first chunk.
  // Bind it to the existing bubble instead of splitting one reply in two.
  if (streamingMessageId) {
    const idx = messageIndexById(messages, streamingMessageId);
    if (
      idx !== -1
      && !messages[idx].complete
      && (!promptId || !messages[idx].promptId || messages[idx].promptId === promptId)
    ) {
      if (promptId && !messages[idx].promptId) {
        const identified = [...messages];
        identified[idx] = { ...messages[idx], promptId };
        return { messages: identified, id: streamingMessageId, index: idx };
      }
      return { messages, id: streamingMessageId, index: idx };
    }
  }
  const id = nextId();
  const replayStartedAt = replayed && promptId ? messages.find(message => message.role === "user" && message.promptId === promptId)?.sentAt : undefined;
  const asst: ChatMessage = {
    id,
    role: "assistant",
    parts: [],
    ...(promptId ? { promptId } : {}),
    complete: false,
    ...(replayed ? { replayed: true, startedAt: replayStartedAt } : { startedAt: Date.now() }),
  };
  return { messages: [...messages, asst], id, index: messages.length };
}

function activeStageMetadata(title?: string): { stageTitle?: string } {
  return title ? { stageTitle: title } : {};
}

function appendText(
  msg: ChatMessage,
  kind: "text" | "thought",
  delta: string,
  streamId?: string,
  metadata: { phase?: AssistantMessagePhase; stageTitle?: string } = {},
): ChatMessage {
  const parts = [...msg.parts];
  const last = parts[parts.length - 1];
  if (kind === "text" && !metadata.phase) {
    // Tool chunks can interleave with text in the same model generation.
    const previousText = last?.kind === "text" && last.streamId === streamId ? last
      : streamId ? [...parts].reverse().find(part => part.kind === "text" && part.streamId === streamId) : undefined;
    if (previousText?.kind === "text" && previousText.phase) metadata = { ...metadata, phase: previousText.phase };
  }
  if (last && last.kind === kind && last.streamId === streamId
    && (kind !== "text" || last.kind === "text" && last.phase === metadata.phase)
    && last.stageTitle === metadata.stageTitle) {
    if (last.text.endsWith(TRUNCATED_OUTPUT_MARKER)) return msg;
    const available = MAX_MESSAGE_TEXT_CHARS - last.text.length - TRUNCATED_OUTPUT_MARKER.length;
    const text = delta.length <= Math.max(0, available)
      ? last.text + delta
      : last.text + delta.slice(0, Math.max(0, available)) + TRUNCATED_OUTPUT_MARKER;
    parts[parts.length - 1] = { ...last, text };
  } else {
    const available = MAX_MESSAGE_TEXT_CHARS - TRUNCATED_OUTPUT_MARKER.length;
    const text = delta.length <= available
      ? delta
      : delta.slice(0, available) + TRUNCATED_OUTPUT_MARKER;
    parts.push({ kind, text, ...(streamId ? { streamId } : {}), ...metadata } as MessagePart);
  }
  return { ...msg, parts };
}

function userMessageText(message: ChatMessage): string {
  return message.parts
    .filter((part): part is Extract<MessagePart, { kind: "text" }> => part.kind === "text")
    .map((part) => part.text)
    .join("\n");
}

function mergePaths(existing: string[] | undefined, incoming: string[]): string[] {
  return [...new Set([...(existing ?? []), ...incoming])];
}

interface CompletionMetadata {
  modelStatusCode?: number;
  promptId?: string;
  retryQueueItemId?: string;
  stopReason?: string;
  cancelTrigger?: string;
  cancellationCategory?: string;
  agentResult?: string;
  completedAt?: number;
}

/** Capture before either terminal rail releases the prompt id from the outbox. */
function failedQueueItemId(sessionId: string | null, promptId: string, stopReason: string) {
  if (!sessionId || !promptId || !isFailedTurn(stopReason)) return;
  return useMessageQueueStore.getState().getQueue(sessionId)
    .find(row => row.promptId === promptId)?.id;
}

function restoreWithdrawnDraft(sessionId: string, before: SessionTranscript | undefined, promptId: string, reason: string) {
  const withdrawn = before?.sendNowOwner?.withdrawn;
  if (withdrawn && before?.pendingSendNowPromptId === promptId && isFailedTurn(reason)) {
    useMessageQueueStore.getState().restoreUnsent(sessionId, withdrawn.draft, withdrawn.prior);
  }
}

function rememberRecentId(ids: string[] = [], id?: string): string[] {
  return !id || ids.includes(id) ? ids : [...ids, id].slice(-256);
}

function completeStreamingAssistant(
  transcript: SessionTranscript,
  completion: CompletionMetadata = {},
): SessionTranscript {
  // Both the durable and public completion rails must fence delayed chunks.
  // Public queue/status effects have a separate once-only ledger because the
  // durable event may arrive first without dispatching those effects.
  if (completion.promptId) {
    transcript = {
      ...transcript,
      completedPromptIds: rememberRecentId(transcript.completedPromptIds, completion.promptId),
    };
  }
  const completedAt = completion.completedAt ?? Date.now();
  const preserveEmptyTerminal = Boolean(
    completion.stopReason
      && completion.cancelTrigger !== "send_now"
      && (completion.stopReason !== "end_turn" || completion.cancellationCategory),
  );
  const agentResult = completion.agentResult;
  const terminalMetadata = {
    ...(completion.promptId ? { promptId: completion.promptId } : {}),
    ...(completion.retryQueueItemId ? { retryQueueItemId: completion.retryQueueItemId } : {}),
    ...(completion.stopReason ? { stopReason: completion.stopReason } : {}),
    ...(completion.cancelTrigger ? { cancelTrigger: completion.cancelTrigger } : {}),
    ...(completion.cancellationCategory
      ? { cancellationCategory: completion.cancellationCategory }
      : {}),
    ...(agentResult ? { agentResult } : {}),
    ...(completion.modelStatusCode !== undefined ? { modelStatusCode: completion.modelStatusCode } : {}),
    ...(completion.completedAt != null ? { endedAt: completion.completedAt } : {}),
  };
  const activeIndex = transcript.streamingMessageId
    ? transcript.messages.findIndex((message) => message.id === transcript.streamingMessageId)
    : -1;
  let targetIndex = activeIndex;

  // The bridge can deliver both live `prompt_complete` and durable
  // `turn_completed` notifications. Match by prompt id before touching the
  // currently-streaming bubble: a late duplicate for the superseded turn must
  // never close the replacement turn that has already started.
  if (completion.promptId) {
    const matchingIncomplete = transcript.messages.findIndex(
      (message) =>
        message.role === "assistant"
        && !message.complete
        && message.promptId === completion.promptId,
    );
    if (matchingIncomplete !== -1) {
      targetIndex = matchingIncomplete;
    } else {
      let matchingCompleted = -1;
      for (let index = transcript.messages.length - 1; index >= 0; index -= 1) {
        const message = transcript.messages[index];
        if (
          message.role === "assistant"
          && message.complete
          && message.promptId === completion.promptId
        ) {
          matchingCompleted = index;
          break;
        }
      }
      if (matchingCompleted !== -1) {
        const messages = [...transcript.messages];
        messages[matchingCompleted] = {
          ...messages[matchingCompleted],
          ...terminalMetadata,
          modelRetry: undefined,
          ...(completion.completedAt != null ? { completedAt } : {}),
        };
        return { ...transcript, messages };
      }

      const active = activeIndex >= 0 ? transcript.messages[activeIndex] : undefined;
      if (active?.promptId && active.promptId !== completion.promptId) {
        targetIndex = -1;
      }
    }
  } else if (
    completion.cancelTrigger === "send_now"
    && !transcript.pendingSendNowPromptId
    && activeIndex >= 0
    && transcript.messages[activeIndex].promptId
  ) {
    // A legacy durable cancellation may omit promptId. Once the replacement
    // has an identified active bubble, that cancellation necessarily belongs
    // to the superseded turn. Complete an older unfinished bubble if present;
    // otherwise treat it as a duplicate instead of closing the replacement.
    targetIndex = -1;
    for (let index = activeIndex - 1; index >= 0; index -= 1) {
      const message = transcript.messages[index];
      if (message.role === "assistant" && !message.complete) {
        targetIndex = index;
        break;
      }
    }
  }

  if (targetIndex < 0) {
    if (!preserveEmptyTerminal) return transcript;
    return {
      ...transcript,
      messages: [
        ...transcript.messages,
        {
          id: nextId(),
          role: "assistant",
          parts: [],
          complete: true,
          ...terminalMetadata,
          ...(completion.completedAt != null ? { completedAt } : {}),
        },
      ],
    };
  }

  const targetId = transcript.messages[targetIndex].id;
  const targetPromptId = transcript.messages[targetIndex].promptId;
  if (!completion.promptId && targetPromptId) {
    transcript = {
      ...transcript,
      completedPromptIds: rememberRecentId(transcript.completedPromptIds, targetPromptId),
    };
  }
  const completedMessage: ChatMessage = {
    ...transcript.messages[targetIndex],
    complete: true,
    modelRetry: undefined,
    ...terminalMetadata,
    ...(completion.completedAt != null || (!transcript.messages[targetIndex].replayed
      && transcript.messages[targetIndex].startedAt != null) ? { completedAt } : {}),
  };
  const messages = [...transcript.messages];
  if (completedMessage.parts.length === 0 && !preserveEmptyTerminal) {
    messages.splice(targetIndex, 1);
  } else {
    messages[targetIndex] = completedMessage;
  }
  return {
    ...transcript,
    messages,
    streamingMessageId:
      transcript.streamingMessageId === targetId ? null : transcript.streamingMessageId,
  };
}

interface ReplayedUserChunk {
  text: string;
  agentText?: string;
  replyQuotes?: ReplyQuote[];
  attachments: string[];
  promptIndex?: number;
  sentAt?: number;
  hasText: boolean;
  hidden: boolean;
  continuationOf?: string;
}

function hasUserContent(chunk: ReplayedUserChunk): boolean {
  return Boolean(chunk.text || chunk.attachments.length || chunk.replyQuotes?.length);
}

/** Normalize one ACP UserMessageChunk, including pre-metadata legacy prompts. */
function normalizeUserChunk(update: Record<string, unknown>): ReplayedUserChunk {
  const content = (update.content ?? {}) as Record<string, unknown>;
  const contentMeta = (content._meta ?? {}) as Record<string, unknown>;
  const chunkMeta = (update._meta ?? {}) as Record<string, unknown>;
  const promptIndexValue = chunkMeta.promptIndex ?? chunkMeta.prompt_index;
  const promptIndex = typeof promptIndexValue === "number" ? promptIndexValue : undefined;
  const sentAt = readMessageTimestamp(chunkMeta.agentTimestampMs);
  const hidden = chunkMeta.hideFromScrollback === true || chunkMeta.hide_from_scrollback === true;
  const continuationOf = boundedString(contentMeta.desktopContinuationOf, 256) || undefined;
  const structuredAttachments = normalizeAttachmentPaths(contentMeta[ATTACHMENTS_META_KEY]);
  const imagePath = content.type === "image" && typeof content.uri === "string"
    ? [content.uri]
    : [];

  if (content.type !== "text") {
    return {
      text: "",
      agentText: undefined,
      attachments: mergePaths(structuredAttachments, imagePath),
      promptIndex,
      sentAt,
      hasText: false,
      hidden,
    };
  }

  const rawText = typeof content.text === "string" ? content.text : "";
  const displayText = typeof contentMeta.displayText === "string"
    ? stripInjectedUserContext(contentMeta.displayText)
    : undefined;
  const legacy = parseLegacyAttachmentPrompt(rawText);
  const transport = stripAttachmentTransportContext(rawText);
  const visibleText = displayText ?? legacy.text;
  const replyQuotes = replayReplyQuotes(contentMeta);
  return {
    text: visibleText,
    ...(replyQuotes.length ? { replyQuotes } : {}),
    agentText: transport.text && transport.text !== visibleText ? transport.text : undefined,
    attachments: mergePaths(structuredAttachments, legacy.attachments),
    promptIndex,
    sentAt,
    hasText: true,
    hidden,
    continuationOf,
  };
}

function applyUserChunk(transcript: SessionTranscript, chunk: ReplayedUserChunk, promptId?: string, isReplay = false): SessionTranscript {
  const messages = [...transcript.messages];

  // A prompt may replay as text followed by one or more image blocks. Merge
  // every block carrying the same promptIndex into the already-created turn.
  if (chunk.promptIndex !== undefined) {
    const matchingIndex = messages.findIndex(
      (message) => message.role === "user" && message.promptIndex === chunk.promptIndex,
    );
    if (matchingIndex !== -1) {
      const current = messages[matchingIndex];
      const nextText = chunk.hasText && chunk.text && userMessageText(current) !== chunk.text
        ? [...current.parts, { kind: "text" as const, text: chunk.text }]
        : current.parts;
      messages[matchingIndex] = {
        ...current,
        ...(promptId ? { promptId } : {}),
        parts: nextText,
        agentText: chunk.agentText ?? current.agentText,
        ...(chunk.replyQuotes ? { replyQuotes: chunk.replyQuotes } : {}),
        continuationOf: chunk.continuationOf ?? current.continuationOf,
        attachments: mergePaths(current.attachments, chunk.attachments),
        sentAt: current.sentAt ?? chunk.sentAt,
      };
      return { ...transcript, messages };
    }
  }

  // Live sends are inserted optimistically just before an empty assistant
  // placeholder. Reconcile the ACP echo with that message instead of adding a
  // duplicate bubble; structured replay metadata enriches it with attachments.
  const placeholderIndex = transcript.streamingMessageId
    ? messages.findIndex((message) => message.id === transcript.streamingMessageId)
    : -1;
  const optimisticIndex = placeholderIndex > 0 ? placeholderIndex - 1 : -1;
  const optimistic = optimisticIndex >= 0 ? messages[optimisticIndex] : undefined;
  if (
    !transcript.pendingSendNowPromptId
    &&
    optimistic?.role === "user"
    && (!optimistic.promptId || optimistic.promptId === promptId)
    && optimistic.promptIndex === undefined
    && (!chunk.hasText || userMessageText(optimistic) === chunk.text)
  ) {
    messages[optimisticIndex] = {
      ...optimistic,
      ...(promptId ? { promptId } : {}),
      promptIndex: chunk.promptIndex,
      agentText: chunk.agentText ?? optimistic.agentText,
      ...(chunk.replyQuotes ? { replyQuotes: chunk.replyQuotes } : {}),
      continuationOf: chunk.continuationOf ?? optimistic.continuationOf,
      attachments: mergePaths(optimistic.attachments, chunk.attachments),
      sentAt: optimistic.sentAt ?? chunk.sentAt,
    };
    return { ...transcript, messages };
  }

  const user: ChatMessage = {
    id: nextId(),
    role: "user",
    parts: chunk.text ? [{ kind: "text", text: chunk.text }] : [],
    agentText: chunk.agentText,
    ...(chunk.replyQuotes ? { replyQuotes: chunk.replyQuotes } : {}),
    ...(chunk.continuationOf ? { continuationOf: chunk.continuationOf } : {}),
    attachments: chunk.attachments,
    promptIndex: chunk.promptIndex,
    sentAt: chunk.sentAt,
    ...(promptId ? { promptId } : {}),
    complete: true,
  };
  // Background admission arrives before the canonical user echo. Keep its
  // identified placeholder active (and stoppable) with the user before it.
  const placeholder = messages[placeholderIndex];
  const admittedEcho = promptId
    ? placeholder?.promptId === promptId
    : !isReplay && Boolean(transcript.awaitingUserEchoPromptId)
      && transcript.awaitingUserEchoPromptId === placeholder?.promptId;
  if (placeholder && admittedEcho && !placeholder.complete) {
    messages.splice(placeholderIndex, 0, user);
    return { ...transcript, messages, awaitingUserEchoPromptId: undefined };
  }
  // A native admission may overtake the preceding terminal ACK. Retire the
  // spinner without manufacturing success; legacy history keeps its fallback.
  const active = messages.find(message => message.id === transcript.streamingMessageId);
  const completed = !isReplay && promptId && active?.promptId && active.promptId !== promptId
    ? { ...transcript, messages, streamingMessageId: null }
    : completeStreamingAssistant({ ...transcript, messages });
  return { ...completed, messages: [...completed.messages, user], executionStageTitle: undefined };
}

function applyEditedUserChunk(
  transcript: SessionTranscript,
  chunk: ReplayedUserChunk,
  promptId: string,
  sourcePromptId: string,
): SessionTranscript | undefined {
  const source = transcript.messages.findIndex(message => message.role === "user"
    && message.promptIndex === chunk.promptIndex && message.promptId === sourcePromptId);
  if (source < 0) return undefined;
  const removed = transcript.messages.slice(source);
  const replacement = removed.find(message => message.role === "assistant" && message.promptId === promptId);
  const control = transcript.control?.promptId === promptId ? transcript.control : undefined;
  const replacedPromptIds = removed.reduce((ids, message) => message.promptId !== promptId
    ? rememberRecentId(ids, message.promptId) : ids, transcript.replacedPromptIds);
  const cut: SessionTranscript = {
    ...transcript,
    messages: transcript.messages.slice(0, source),
    streamingMessageId: null,
    awaitingUserEchoPromptId: undefined,
    plan: null,
    planRevisionDirty: false,
    planApprovals: [],
    executionStageTitle: undefined,
    completionCursor: undefined,
    pendingBackgroundTasks: undefined,
    replacedPromptIds,
    control,
  };
  const edited = applyUserChunk(cut, chunk, promptId);
  if (replacement && (replacement.complete || control)) {
    return { ...edited, messages: [...edited.messages, replacement] };
  }
  if (control || transcript.completedPromptIds?.includes(promptId)) return edited;
  const next = replacement
    ? { messages: [...edited.messages, replacement], id: replacement.id }
    : ensureStreamingAssistant(edited.messages, null, promptId);
  return { ...edited, messages: next.messages, streamingMessageId: next.id };
}

/** Turn an admitted send-now hand-off into the next assistant placeholder. */
function activatePendingSendNow(transcript: SessionTranscript): SessionTranscript {
  const promptId = transcript.pendingSendNowPromptId;
  if (!promptId) return transcript;
  const { messages, id } = ensureStreamingAssistant(
    transcript.messages,
    transcript.streamingMessageId,
    promptId,
  );
  return {
    ...transcript,
    messages,
    streamingMessageId: id,
    pendingSendNowPromptId: null,
  };
}

/** Close the visible turn after a pause/stop request was accepted. Keep even an
 * empty terminal: continuation needs its prompt identity before any output.
 * The control barrier prevents late chunks from reopening this transcript. */
function finalizeControlledTranscript(
  transcript: SessionTranscript,
  control: SessionControl,
): SessionTranscript {
  const completedAt = Date.now();
  const messages = transcript.messages
    .map((message) =>
      message.id === transcript.streamingMessageId
        ? {
            ...message,
            complete: true,
            stopReason: "cancelled",
            cancelTrigger: control.action,
            ...(message.startedAt != null ? { completedAt } : {}),
          }
        : message
    );
  return {
    ...transcript,
    control,
    messages,
    streamingMessageId: null,
    pendingSendNowPromptId: null,
    planApprovals: [],
  };
}

function rememberDismissedControlPrompt(transcript: SessionTranscript): string[] {
  const promptId = transcript.control?.promptId;
  if (!promptId || transcript.dismissedControlPromptIds.includes(promptId)) {
    return transcript.dismissedControlPromptIds;
  }
  return [...transcript.dismissedControlPromptIds, promptId].slice(-32);
}

function upsertToolCall(msg: ChatMessage, tc: ToolCallView, streamId?: string, stageTitle?: string): ChatMessage {
  const parts = [...msg.parts];
  const idx = parts.findIndex(
    (p) => p.kind === "tool_call" && p.toolCall.toolCallId === tc.toolCallId
  );
  if (idx === -1) {
    parts.push({ kind: "tool_call", toolCall: tc, ...(streamId ? { streamId } : {}), ...activeStageMetadata(stageTitle) });
  } else {
    const current = parts[idx];
    parts[idx] = {
      ...current,
      kind: "tool_call",
      toolCall: { ...tc, backgroundTask: tc.backgroundTask ?? (current.kind === "tool_call" ? current.toolCall.backgroundTask : undefined), startedAt: current.kind === "tool_call" ? current.toolCall.startedAt ?? tc.startedAt : tc.startedAt,
        toolName: tc.toolName ?? (current.kind === "tool_call" ? current.toolCall.toolName : undefined) },
      ...(current.streamId || streamId ? { streamId: current.streamId ?? streamId } : {}),
    };
  }
  return { ...msg, parts };
}

/** Derive the top-level mirror fields from a (possibly null) transcript. */
function mirrorOf(t: SessionTranscript | undefined) {
  return {
    messages: t?.messages ?? [],
    streamingMessageId: t?.streamingMessageId ?? null,
    streaming: !t?.control && (
      (t?.streamingMessageId ?? null) != null
      || (t?.pendingSendNowPromptId ?? null) != null
    ),
    sendNowPending: (t?.pendingSendNowPromptId ?? null) != null,
    usage: t?.usage ?? {},
    plan: t?.plan ?? null,
    planRevisionDirty: t?.planRevisionDirty ?? false,
    planMode: t?.planMode ?? false,
    agentMode: t?.agentMode ?? (t?.planMode ? "plan" : "default"),
    planApproval: t?.planApprovals?.[0] ?? null,
    control: t?.control,
  };
}

// A pending stop names both B and A. When B is absorbed, only that exact
// request may follow A. Dropping the caller also drops the association.
const absorbedControls = new WeakMap<SessionControl, SessionControl>();

export const useSessionStore = create<SessionState>((set, get) => {
  // Identity belongs to the cached projection, not the selected page or the
  // transport subscription. Weak ownership releases the ledger on cache drop;
  // no high-water mark may discard valid out-of-order events.
  const eventLedgers = new WeakMap<SessionTranscript, Set<string>>();
  // Loading an empty history must not manufacture a transcript. Keep replay
  // ownership separate from the projection, including while focus changes.
  const historyReplays = new Set<string>();
  const rememberEvent = (transcript: SessionTranscript, id: string) => {
    let ledger = eventLedgers.get(transcript);
    if (!ledger) eventLedgers.set(transcript, ledger = new Set());
    ledger.add(id);
  };
  /**
   * Apply a pure reducer to one session's transcript and, if that session is
   * the focused one, refresh the top-level mirror in the same `set` call so
   * readers never see a half-updated pair.
   */
  const applyToTranscript = (
    sid: string | null,
    reducer: (t: SessionTranscript) => SessionTranscript,
  ) =>
    set((s) => {
      if (!sid) return s; // nowhere to route — drop
      const prev = s.transcripts[sid] ?? {
        ...EMPTY_TRANSCRIPT,
        control: readPersistedSessionControl(sid),
      };
      let next = reducer(prev);
      if (next === prev) return s;
      if (!next.pendingSendNowPromptId && next.sendNowOwner) next = { ...next, sendNowOwner: undefined };
      const ledger = eventLedgers.get(prev);
      if (ledger) eventLedgers.set(next, ledger);
      const transcripts = { ...s.transcripts, [sid]: next };
      // If we mutated the focused session, keep the mirror in lock-step.
      if (sid === s.sessionId) {
        return { transcripts, ...mirrorOf(next) };
      }
      return { transcripts };
    });

  const completeTurn = (p: PromptComplete, source: "public" | "fallback" | "deferred", retryQueueItemId?: string): boolean => {
    const publicCompletion = source === "public";
    // Route by the complete's own sessionId so a background session finishing
    // after we switched away finalizes ITS transcript (clearing its streaming
    // flag) instead of clobbering the focused one.
    const target = (p as { sessionId?: string }).sessionId ?? get().sessionId;
    const targetTranscript = target ? get().transcripts[target] : undefined;
    if (p.promptId && targetTranscript?.replacedPromptIds?.includes(p.promptId)) return false;
    const requested = targetTranscript?.control;
    const requestedAction = p.stopReason === "cancelled" ? requested?.action : undefined;
    const activeMessage = targetTranscript?.messages.find(
      (message) => message.id === targetTranscript.streamingMessageId,
    );
    const activePromptId = targetTranscript?.pendingSendNowPromptId ?? activeMessage?.promptId;
    const isDismissedControl = !!p.promptId
      && !!targetTranscript?.dismissedControlPromptIds.includes(p.promptId);
    const targetsOlderTurn = !!p.promptId && !!activePromptId && p.promptId !== activePromptId;
    // A deferred owner already closed its message and settled its own queue
    // row. Only the session control and usage effects were waiting on B.
    const alreadyHandled = source !== "deferred" && !!p.promptId
      && !!targetTranscript?.handledPromptCompletionIds?.includes(p.promptId);
    // A scheduler fallback must never overwrite the richer public outcome.
    if (!publicCompletion && alreadyHandled) return false;
    const unscopedReplacementCompletion = !p.promptId && p.cancelTrigger === "send_now"
      && !!activePromptId && !targetTranscript?.pendingSendNowPromptId;
    const preserveCurrentControl = isDismissedControl || targetsOlderTurn || alreadyHandled
      || unscopedReplacementCompletion;
    const status = terminalSessionStatus(p);
    const terminalAction = preserveCurrentControl || status === "failed"
      ? undefined
      : p.cancelTrigger === "pause" || p.cancelTrigger === "stop"
        ? p.cancelTrigger
        : requestedAction ?? (status === "stopped" ? "stop" : undefined);
    if (target && !preserveCurrentControl) {
      if (terminalAction) {
        persistSessionControl(target, {
          action: terminalAction,
          phase: terminalAction === "pause" ? "paused" : "stopped",
          ...(p.promptId ? { promptId: p.promptId } : {}),
          requestedAt: requested?.requestedAt ?? Date.now(),
        });
      } else if (p.cancelTrigger !== "send_now") {
        persistSessionControl(target);
      }
    }
    applyToTranscript(target, (t) => {
      // Durable history may already contain the more precise terminal reason.
      const completed = !publicCompletion && p.promptId && t.completedPromptIds?.includes(p.promptId)
        ? t
        : completeStreamingAssistant(t, {
            promptId: p.promptId,
            retryQueueItemId: retryQueueItemId ?? failedQueueItemId(target, p.promptId, p.stopReason),
            stopReason: p.stopReason,
            cancelTrigger: p.cancelTrigger,
            cancellationCategory: p.cancellationCategory,
            agentResult: p.agentResult,
            modelStatusCode: p.modelStatusCode,
          });
      const control: SessionControl | undefined = preserveCurrentControl
        ? completed.control
        : terminalAction
          ? {
              action: terminalAction,
              phase: terminalAction === "pause" ? "paused" : "stopped",
              ...(p.promptId ? { promptId: p.promptId } : {}),
              requestedAt: requested?.requestedAt ?? Date.now(),
            }
          : p.cancelTrigger === "send_now"
            ? completed.control
            : undefined;
      const preservePendingSendNow = preserveCurrentControl
        || (p.stopReason === "cancelled" && p.cancelTrigger === "send_now");
      const deferOwner = publicCompletion && targetsOlderTurn && !alreadyHandled
        && t.pendingSendNowPromptId && t.sendNowOwner
        && p.cancelTrigger !== "send_now";
      let owner = t.sendNowOwner;
      if (deferOwner && owner) {
        if (owner.promptId === p.promptId) owner = { ...owner, completion: p };
        else if (owner.absorbedBy === p.promptId || readTurnIdentity(undefined, p.promptId).origin === "goal"
          || activeMessage?.promptId === p.promptId) {
          owner = { ...owner, successorCompletion: p };
        }
      }
      return {
        ...completed,
        control,
        sendNowOwner: owner,
        lastSettledPromptId: preserveCurrentControl ? t.lastSettledPromptId : p.promptId || activeMessage?.promptId,
        pendingSendNowPromptId: preservePendingSendNow
          ? completed.pendingSendNowPromptId
          : null,
        usage: preserveCurrentControl ? t.usage : { ...t.usage, ...p.usage },
        handledPromptCompletionIds: publicCompletion
          ? rememberRecentId(t.handledPromptCompletionIds, p.promptId)
          : t.handledPromptCompletionIds,
      };
    });
    if (target && !preserveCurrentControl) restoreWithdrawnDraft(target, targetTranscript, p.promptId, p.stopReason);
    return !preserveCurrentControl;
  };

  return {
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
    error: null, runtimeErrorContext: null,
    planMode: false,
    agentMode: "default",

    setSession: (id) =>
      set((s) => {
        // Switching focus never destroys transcripts. If we have a cached
        // transcript for the target, it's the truth: arm replay suppression
        // so agentLoadSession's re-streamed history can't merge/overwrite it,
        // and mirror it (streaming stays true if it was mid-stream). If we
        // don't (first open / after restart), seed an empty, non-suppressed
        // transcript that the upcoming replay will fill.
        const hasCache =
          id != null && Object.prototype.hasOwnProperty.call(s.transcripts, id);
        let transcripts = s.transcripts;
        if (id != null && !hasCache) {
          transcripts = {
            ...s.transcripts,
            [id]: {
              ...EMPTY_TRANSCRIPT,
              control: readPersistedSessionControl(id),
            },
          };
        } else if (id != null && hasCache) {
          const t = s.transcripts[id];
          // Mode acknowledgements can seed a new session before it is focused.
          // Metadata alone is not cached history: suppressing that empty
          // transcript would discard every live chunk of its first turn.
          // A second visit may join a partially delivered history request.
          // Its remaining events still belong to the original replay owner.
          const suppressReplay = historyReplays.has(id) ? t.suppressReplay : t.messages.length > 0;
          if (t.suppressReplay !== suppressReplay) {
            const next = { ...t, suppressReplay };
            const ledger = eventLedgers.get(t);
            if (ledger) eventLedgers.set(next, ledger);
            transcripts = {
              ...s.transcripts,
              [id]: next,
            };
          }
        }
        const focused = id != null ? transcripts[id] : undefined;
        return {
          sessionId: id,
          transcripts,
          ...mirrorOf(focused),
          error: null, runtimeErrorContext: null,
        };
      }),

    reset: () =>
      set(() => ({
        sessionId: null,
        // Keep transcripts (so a stray background stream can still land and a
        // later refocus restores it); just clear the focused mirror.
        ...mirrorOf(undefined),
        error: null, runtimeErrorContext: null,
      })),

    startStreaming: (sessionId, promptId) => {
      // Optimistically insert an empty assistant placeholder so the avatar +
      // "preparing" loading row appears immediately after the user message,
      // instead of a blank gap until the first streamed chunk arrives.
      const sid = sessionId ?? get().sessionId;
      if (!sid) return;
      // A new prompt is an explicit user action to continue this session.
      persistSessionControl(sid);
      applyToTranscript(sid, (t) => {
        const id = nextId();
        const placeholder: ChatMessage = {
          id,
          role: "assistant",
          parts: [],
          ...(promptId ? { promptId } : {}),
          complete: false,
          startedAt: Date.now(),
        };
        return {
          ...t,
          dismissedControlPromptIds: rememberDismissedControlPrompt(t),
          control: undefined,
          lastSettledPromptId: undefined,
          executionStageTitle: undefined,
          streamingMessageId: id,
          awaitingUserEchoPromptId: promptId && t.messages[t.messages.length - 1]?.role !== "user"
            ? promptId : undefined,
          messages: [...t.messages, placeholder],
        };
      });
      // A background schedule must not dismiss the focused conversation's
      // error banner. Clear it only when that conversation starts a new turn.
      if (get().sessionId === sid) set({ error: null, runtimeErrorContext: null });
    },

    requestSendNow: (promptId, sessionId, withdrawn) => {
      const sid = sessionId ?? get().sessionId;
      if (!sid || !promptId) return;
      applyToTranscript(sid, (t) => {
        const owner = t.messages.find(message => message.id === t.streamingMessageId)?.promptId;
        return { ...t, pendingSendNowPromptId: promptId, sendNowOwner: owner ? { promptId: owner, withdrawn } : undefined };
      });
      set({ error: null, runtimeErrorContext: null });
    },

    retireSuperseded: (sessionId, promptId, replacementPromptId, restorePrevious = false) => {
      const t = get().transcripts[sessionId];
      if (!promptId || !replacementPromptId || promptId === replacementPromptId || !t) return false;
      const queue = useMessageQueueStore.getState();
      if (!restorePrevious && queue.getQueue(sessionId).some(row =>
        row.promptId === promptId && row.recovery === "uncertain")) {
        // A stop acknowledgement can close the bubble before this receipt.
        queue.settleSending(sessionId, "consume", promptId);
      }
      if (t.completedPromptIds?.includes(promptId)) return false;
      if (t.pendingSendNowPromptId && t.pendingSendNowPromptId !== replacementPromptId
        && !(restorePrevious && t.sendNowOwner?.promptId === promptId
          && t.handledPromptCompletionIds?.includes(replacementPromptId))) return false;
      const index = t.messages.findIndex(message => message.role === "assistant" && !message.complete && message.promptId === promptId);
      if (index === -1) return false;
      applyToTranscript(sessionId, current => {
        // The optimistic user bubble can survive a withdrawn submission without
        // a native echo. A later same-text replacement must not inherit it.
        const user = current.messages[index - 1];
        if (user?.role === "user" && !user.promptId && user.promptIndex === undefined
          && current.awaitingUserEchoPromptId !== promptId) {
          const messages = [...current.messages];
          messages[index - 1] = { ...user, promptId };
          current = { ...current, messages };
        }
        return {
          ...completeStreamingAssistant(current, { promptId, stopReason: "cancelled", cancelTrigger: "send_now" }),
          handledPromptCompletionIds: rememberRecentId(current.handledPromptCompletionIds, promptId),
        };
      });
      // The old preparation never reached the actor. On a pre-execution
      // rejection retain its exact draft and position, without auto-sending it.
      if (restorePrevious) queue.holdSending(sessionId, promptId, false);
      else queue.settleSending(sessionId, "consume", promptId);
      return true;
    },

    absorbSendNow: (sessionId, promptId, receiptOwner) => {
      const t = get().transcripts[sessionId];
      if (!promptId || !receiptOwner || promptId === receiptOwner) return;
      const queue = useMessageQueueStore.getState();
      if (!t?.pendingSendNowPromptId) {
        // A reloaded renderer can have just the persisted outbox. An exact
        // receipt retires that row but cannot authorize any queue advancement.
        if (queue.getQueue(sessionId).some(row => row.promptId === promptId && row.recovery === "uncertain")) {
          queue.settleSending(sessionId, "consume", promptId);
        }
        return;
      }
      if (t.pendingSendNowPromptId !== promptId || !t.sendNowOwner) return;
      const previous = t.sendNowOwner;
      const active = t.messages[messageIndexById(t.messages, t.streamingMessageId)]?.promptId;
      const successor = previous.successorCompletion;
      // A delayed receipt may name the outgoing round after a new goal has
      // already produced output. Its older success cannot advance the queue.
      const nextGoal = active && active !== previous.promptId && readTurnIdentity(undefined, active).origin === "goal"
        ? active : successor?.promptId;
      const ownerPromptId = receiptOwner === previous.promptId && nextGoal ? nextGoal : receiptOwner;
      const changedOwner = previous.promptId !== ownerPromptId;
      if (changedOwner) {
        if (t.control && t.control.promptId !== promptId || t.replacedPromptIds?.includes(ownerPromptId)
          || t.handledPromptCompletionIds?.includes(ownerPromptId) && successor?.promptId !== ownerPromptId) return;
        // A can still be streaming when C acknowledges B. Do not retire A
        // or transfer control based on a receipt for an unrelated prompt.
        if (!t.completedPromptIds?.includes(previous.promptId)) {
          if (readTurnIdentity(undefined, ownerPromptId).origin === "goal" || active === ownerPromptId
            || successor?.promptId === ownerPromptId) {
            applyToTranscript(sessionId, current => ({
              ...current, sendNowOwner: { ...previous, absorbedBy: ownerPromptId },
            }));
          }
          return;
        }
        if (active && active !== ownerPromptId) return;
      }
      const deferred = changedOwner
        ? successor?.promptId === ownerPromptId ? successor : undefined
        : t.control ? undefined : previous.completion;
      let control = t.control;
      if (control?.promptId === promptId) {
        const transferred = { ...control, promptId: ownerPromptId };
        absorbedControls.set(control, transferred);
        control = transferred;
      }
      // A stop request for the merged prompt follows its actual owner. Install
      // the new stream in the same update, even if the stop is later rejected.
      const stream = changedOwner && !deferred && !active && !t.completedPromptIds?.includes(ownerPromptId)
        ? ensureStreamingAssistant(t.messages, t.streamingMessageId, ownerPromptId) : undefined;
      applyToTranscript(sessionId, current => ({
        ...current,
        ...(stream ? { messages: stream.messages, streamingMessageId: stream.id } : {}),
        control,
        pendingSendNowPromptId: null,
        // Fence delayed B events without inventing a successful B turn.
        completedPromptIds: rememberRecentId(current.completedPromptIds, promptId),
        // Once C takes over, a public A arriving after its durable terminal
        // may still enrich A's bubble, never overwrite C's status or usage.
        handledPromptCompletionIds: rememberRecentId(changedOwner
          ? rememberRecentId(current.handledPromptCompletionIds, previous.promptId)
          : current.handledPromptCompletionIds, promptId),
      }));
      queue.settleSending(sessionId, "consume", promptId);
      if (changedOwner) queue.pauseQueued(sessionId);
      if (deferred && completeTurn(deferred, "deferred")) return deferred;
    },

    rejectSendNow: (promptId, sessionId) => {
      const sid = sessionId ?? get().sessionId;
      if (!sid) return;
      const previous = get().transcripts[sid];
      if (previous?.pendingSendNowPromptId !== promptId) return;
      applyToTranscript(sid, t => ({ ...t, pendingSendNowPromptId: null }));
      restoreWithdrawnDraft(sid, previous, promptId, "error");
    },

    requestControl: (sessionId, action, promptId) => {
      const control: SessionControl = {
        action,
        phase: action === "pause" ? "pausing" : "stopping",
        ...(promptId ? { promptId } : {}),
        requestedAt: Date.now(),
      };
      applyToTranscript(sessionId, (transcript) => ({
        ...transcript,
        control,
      }));
      set({ error: null, runtimeErrorContext: null });
      return control;
    },

    confirmControl: (sessionId, action) => {
      const transcript = get().transcripts[sessionId];
      const current = transcript?.control;
      // A terminal event may have won the race and cleared this request.
      if (!current || current.action !== action) return;
      const stable: SessionControl = {
        ...current,
        phase: action === "pause" ? "paused" : "stopped",
      };
      persistSessionControl(sessionId, stable);
      // A receipt can arrive before the outgoing goal closes. Once stopped,
      // its merged input is already accounted for and must not be offered again.
      if (transcript.pendingSendNowPromptId && transcript.sendNowOwner?.absorbedBy
        && current.promptId === transcript.pendingSendNowPromptId) {
        useMessageQueueStore.getState().settleSending(sessionId, "consume", current.promptId);
      }
      applyToTranscript(sessionId, (transcript) =>
        transcript.control?.action === action
          ? finalizeControlledTranscript(transcript, stable)
          : transcript
      );
    },

    rejectControl: (sessionId, action) => {
      const current = get().transcripts[sessionId]?.control;
      if (!current || current.action !== action) return;
      persistSessionControl(sessionId);
      applyToTranscript(sessionId, (transcript) => ({
        ...transcript,
        control: undefined,
      }));
    },

    resumeSession: (sessionId) => {
      // An unfocused background session may only have a persisted control.
      // Read and retire its prompt fence before removing it from storage.
      applyToTranscript(sessionId, (transcript) =>
        transcript.control
          ? {
              ...transcript,
              dismissedControlPromptIds: rememberDismissedControlPrompt(transcript),
              control: undefined,
            }
          : transcript
      );
      persistSessionControl(sessionId);
    },

    restoreControl: (sessionId, control) => {
      persistSessionControl(sessionId, control);
      applyToTranscript(sessionId, (transcript) => ({
        ...transcript,
        control,
      }));
    },

    rollbackPendingTurn: () => {
      const sid = get().sessionId;
      if (!sid) return;
      applyToTranscript(sid, (t) => {
        const placeholderIndex = t.messages.findIndex(
          (message) => message.id === t.streamingMessageId,
        );
        if (placeholderIndex < 0) return t;
        const placeholder = t.messages[placeholderIndex];
        if (placeholder.parts.length > 0) return t;
        const messages = [...t.messages];
        messages.splice(placeholderIndex, 1);
        const previous = messages[placeholderIndex - 1];
        if (previous?.role === "user") messages.splice(placeholderIndex - 1, 1);
        return { ...t, messages, streamingMessageId: null };
      });
    },

    rejectPendingEdit: (sessionId, promptId) => {
      let rejected = false;
      applyToTranscript(sessionId, transcript => {
        const active = transcript.messages[messageIndexById(transcript.messages, transcript.streamingMessageId)];
        if (active?.promptId !== promptId || active.parts.length
          || transcript.messages.some(message => message.role === "user" && message.promptId === promptId)) return transcript;
        rejected = true;
        return {
          ...transcript,
          messages: transcript.messages.filter(message => message.id !== active.id),
          streamingMessageId: null,
          awaitingUserEchoPromptId: undefined,
        };
      });
      return rejected;
    },

    discardMessagesFrom: (sessionId, messageId) => {
      applyToTranscript(sessionId, (transcript) => {
        const index = transcript.messages.findIndex((message) => message.id === messageId);
        if (index < 0) return transcript;
        return {
          ...transcript,
          messages: transcript.messages.slice(0, index),
          streamingMessageId: null,
          pendingSendNowPromptId: null,
          planApprovals: [],
        };
      });
    },

    markComplete: (p, retryQueueItemId) => completeTurn(p, "public", retryQueueItemId),
    finalizeTurn: (p) => completeTurn(p, "fallback"),

    failAllStreaming: (reason = "error", agentResult) =>
      set((state) => {
        let changed = false;
        const transcripts: Record<string, SessionTranscript> = Object.fromEntries(
          Object.entries(state.transcripts).map(([sessionId, transcript]) => {
            if (
              !transcript.streamingMessageId
              && !transcript.pendingSendNowPromptId
              && transcript.planApprovals.length === 0
            ) {
              return [sessionId, transcript];
            }
            changed = true;
            const next = {
              ...completeStreamingAssistant(transcript, {
                stopReason: reason,
                agentResult,
              }),
              pendingSendNowPromptId: null,
              sendNowOwner: undefined,
              planApprovals: [],
            };
            const ledger = eventLedgers.get(transcript);
            if (ledger) eventLedgers.set(next, ledger);
            return [sessionId, next];
          }),
        );
        if (!changed) return state;
        const focused = state.sessionId ? transcripts[state.sessionId] : undefined;
        return { transcripts, ...mirrorOf(focused) };
      }),

    // A banner is presentation state, not a lifecycle signal. Callers must use
    // markComplete/failAllStreaming/stopStreaming for an actual turn boundary;
    // otherwise a failed cancel request or an early turn-error notification
    // would incorrectly kill a stream that is still owned by the agent.
    setError: (error, runtimeContext) => set({
      error,
      runtimeErrorContext: error ? runtimeContext ?? null : null,
    }),

    stopStreaming: (sessionId) => {
      // Cancel button: keep whatever already streamed, just close the turn.
      const sid = sessionId ?? get().sessionId;
      if (!sid) {
        set({ error: null, runtimeErrorContext: null });
        return;
      }
      applyToTranscript(sid, (t) => {
        if (t.streamingMessageId == null && t.pendingSendNowPromptId == null) return t;
        const completedAt = Date.now();
        const messages = t.messages
          .map((m) =>
            m.id === t.streamingMessageId
              ? {
                  ...m,
                  complete: true,
                  stopReason: "cancelled",
                  ...(m.startedAt != null ? { completedAt } : {}),
                }
              : m
          )
          .filter(
            (m) => !(m.id === t.streamingMessageId && m.parts.length === 0)
          );
        return {
          ...t,
          messages,
          streamingMessageId: null,
          pendingSendNowPromptId: null,
        };
      });
    },

    dropSessionCache: (id, options) =>
      set((s) => {
        if (!Object.prototype.hasOwnProperty.call(s.transcripts, id)) return {};
        const cached = s.transcripts[id];
        const transcripts = { ...s.transcripts };
        const retained = options?.preservePlanInteractions && (cached.planApprovals.length || cached.closedPlanApprovalRequestIds?.length)
          ? {
            ...EMPTY_TRANSCRIPT,
            control: readPersistedSessionControl(id),
            planApprovals: cached.planApprovals,
            closedPlanApprovalRequestIds: cached.closedPlanApprovalRequestIds,
          }
          : undefined;
        if (retained) transcripts[id] = retained;
        else delete transcripts[id];
        if (id === s.sessionId) {
          return { transcripts, ...mirrorOf(retained) };
        }
        return { transcripts };
      }),

    beginHistoryReplay: (id) => {
      historyReplays.add(id);
      const cached = get().transcripts[id];
      if (cached?.incompleteReplay && !cached.pendingSendNowPromptId) {
        const active = cached.messages.find(message => message.id === cached.streamingMessageId);
        // A failed cold replay is visible until retry, but is not a complete
        // cache. An admitted live turn still owns its existing projection.
        if (!active || active.replayed) get().dropSessionCache(id, { preservePlanInteractions: true });
      }
      if (!get().transcripts[id]) return;
      applyToTranscript(id, (t) => ({
        ...t,
        suppressReplay: t.messages.length > 0,
      }));
    },

    finishHistoryReplay: (id, successful = true, resident) => {
      historyReplays.delete(id);
      const cached = get().transcripts[id];
      if (!cached) return;
      const incompleteReplay = cached.incompleteReplay || (!successful && !cached.suppressReplay && cached.messages.length > 0);
      if (cached.suppressReplay || cached.incompleteReplay !== incompleteReplay || cached.residentSession || resident) {
        applyToTranscript(id, t => ({ ...t, suppressReplay: false, incompleteReplay, residentSession: resident }));
      }
    },

    adoptRecoveredTurn: (id, promptId) => {
      let adopted = false;
      applyToTranscript(id, transcript => {
        if (transcript.control || transcript.completedPromptIds?.includes(promptId)
          || transcript.messages.some(message => message.role === "assistant" && message.promptId === promptId && message.complete)) {
          return transcript;
        }
        const active = transcript.messages.find(message => message.id === transcript.streamingMessageId);
        if (active?.promptId && active.promptId !== promptId && !active.replayed) return transcript;
        const stream = ensureStreamingAssistant(transcript.messages, transcript.streamingMessageId, promptId);
        adopted = true;
        return {
          ...transcript,
          streamingMessageId: stream.id,
          messages: stream.messages.map(message => message.id === stream.id && message.replayed
            ? { ...message, replayed: false } : message),
        };
      });
      return adopted;
    },

    clearReplaySuppression: (id) => {
      const target = id ?? get().sessionId;
      if (!target) return;
      applyToTranscript(target, (t) =>
        t.suppressReplay ? { ...t, suppressReplay: false } : t
      );
    },

    finalizeIncompleteReplay: (id, knownCompleted = false) => {
      const target = id ?? get().sessionId;
      if (!target) return;
      applyToTranscript(target, (transcript) => {
        const activeId = transcript.streamingMessageId;
        if (!activeId) return transcript;
        const active = transcript.messages.find((message) => message.id === activeId);
        // Cached live turns do not have replayed=true. Never terminate them:
        // they may still be producing updates while the user changes pages.
        if (!active?.replayed) return transcript;
        const hasUnfinishedTool = active.parts.some(
          (part) => part.kind === "tool_call" && part.toolCall.status === "in_progress",
        );
        const hasVisibleReply = active.parts.some(
          (part) => part.kind === "text" && part.text.trim().length > 0,
        );
        const messages = transcript.messages.map((message) => {
          if (message.id !== activeId) return message;
          const parts = message.parts.map((part) => {
            if (part.kind !== "tool_call" || part.toolCall.status !== "in_progress") {
              return part;
            }
            return {
              ...part,
              toolCall: {
                ...part.toolCall,
                status: "failed" as const,
                failureCode: REPLAY_RESULT_MISSING,
                content: [
                  ...part.toolCall.content,
                  {
                    type: "text" as const,
                    text: REPLAY_RESULT_MISSING_NOTE,
                  },
                ],
              },
            };
          });
          return {
            ...message,
            parts,
            complete: true,
            ...(knownCompleted ? { stopReason: "end_turn" } : {}),
            ...(!knownCompleted && (!hasVisibleReply || hasUnfinishedTool)
              ? {
                  stopReason: "cancelled",
                  cancellationCategory: "session_replay_incomplete",
                  agentResult: "上次执行在应用退出或 Runtime 中断前未留下完成事件，已结束历史恢复中的假运行状态。",
                }
              : {}),
          };
        });
        return {
          ...transcript,
          messages,
          streamingMessageId: null,
          pendingSendNowPromptId: null,
        };
      });
    },

    pushUser: (text, attachments = [], sessionId, agentText, continuationOf, replyQuotes) => {
      const sid = sessionId ?? get().sessionId;
      if (!sid) return;
      applyToTranscript(sid, (t) => ({
        ...t,
        messages: [
          ...t.messages,
          {
            id: nextId(),
            role: "user",
            parts: [{ kind: "text", text }],
            attachments: normalizeAttachmentPaths(attachments),
            ...(replyQuotes?.length ? { replyQuotes: [...replyQuotes] } : {}),
            ...(agentText && agentText !== text ? { agentText } : {}),
            ...(continuationOf ? { continuationOf } : {}),
            complete: true,
          },
        ],
      }));
    },

    pushAssistant: (text) => {
      const sid = get().sessionId;
      if (!sid) return;
      applyToTranscript(sid, (t) => ({
        ...t,
        streamingMessageId: null,
        pendingSendNowPromptId: null,
        messages: [
          ...t.messages,
          {
            id: nextId(),
            role: "assistant",
            parts: [{ kind: "text", text }],
            complete: true,
          },
        ],
      }));
    },

    applyUpdate: (u) => {
      // Route into the transcript this update belongs to. No attribution and
      // no focused session → nowhere to put it, drop (don't pollute).
      const target = (u as { __sessionId?: string }).__sessionId ?? get().sessionId;
      if (!target) return false;
      const previousTranscript = get().transcripts[target];

      // ACP's SessionUpdate uses `sessionUpdate` as the tag field (not `type`).
      // Some updates may use `type` (older path); accept both.
      const t = ((u as { sessionUpdate?: string }).sessionUpdate ??
        (u as { type?: string }).type) as string;

      // Replay-suppression gate: when we refocused a cached transcript, the
      // history EchoAgent re-streams must NOT touch the message stream (it would
      // merge turns / overwrite usage). Usage/plan are also part of the cache,
      // so suppress them too during replay.
      const REPLAY_SUPPRESSED = new Set([
        "user_message_chunk",
        "agent_message_chunk",
        "agent_thought_chunk",
        "tool_call",
        "tool_call_update",
        "usage_update",
        "plan",
        "goal_updated",
        "turn_completed",
      ]);
      const CONTROL_SUPPRESSED = new Set([
        "user_message_chunk",
        "agent_message_chunk",
        "agent_thought_chunk",
        "tool_call",
        "tool_call_update",
        "usage_update",
        "plan",
        "plan_approval_request",
        "model_retry",
      ]);
      const updateMeta = (u as unknown as { _meta?: Record<string, unknown> })._meta;
      const eventId = typeof updateMeta?.eventId === "string" && updateMeta.eventId.length <= 4096
        ? updateMeta.eventId : undefined;
      const isReplay = updateMeta?.isReplay === true;
      const isCatchup = isReplay && updateMeta?.desktopCatchup === true;
      const toolTimestamp = typeof updateMeta?.agentTimestampMs === "number" && Number.isFinite(updateMeta.agentTimestampMs)
        ? updateMeta.agentTimestampMs : isReplay ? undefined : Date.now();
      const toolName = toolNameFromMeta(updateMeta);
      const streamId = typeof updateMeta?.streamStartMs === "number"
        && Number.isFinite(updateMeta.streamStartMs)
        ? String(updateMeta.streamStartMs)
        : typeof updateMeta?.streamStartMs === "string" && updateMeta.streamStartMs
          ? updateMeta.streamStartMs
          : undefined;
      const updatePromptId = typeof updateMeta?.promptId === "string"
        ? updateMeta.promptId
        : undefined;
      const turnIdentity = readTurnIdentity(updateMeta, updatePromptId);

      const applySessionUpdate = (tr: SessionTranscript): SessionTranscript => {
        if (!isReplay && updatePromptId && tr.replacedPromptIds?.includes(updatePromptId)) return tr;
        if (!isReplay && t === "user_message_chunk" && updatePromptId) {
          const edit = updateMeta?.desktopEditedFrom as { sourcePromptIndex?: unknown; sourcePromptId?: unknown } | undefined;
          if (validPromptIndex(edit?.sourcePromptIndex) && typeof edit?.sourcePromptId === "string") {
            const chunk = normalizeUserChunk(u as unknown as Record<string, unknown>);
            if (!chunk.hidden && chunk.promptIndex === edit.sourcePromptIndex && hasUserContent(chunk)) {
              const edited = applyEditedUserChunk(tr, chunk, updatePromptId, edit.sourcePromptId);
              if (edited) return edited;
              // A delayed admission must never merge with a different user
              // message that subsequently reused the removed prompt's index.
              if (tr.messages.some(message => message.role === "user"
                && message.promptIndex === chunk.promptIndex && message.promptId !== updatePromptId)) return tr;
            }
          }
        }
        // Admission can race Pause: keep this turn's canonical identity and
        // transport context even after its visible stream has been fenced.
        // Never append messages, resume work or accept another prompt's echo.
        if (!isReplay && tr.control?.promptId && t === "user_message_chunk"
          && updatePromptId === tr.control.promptId) {
          const chunk = normalizeUserChunk(u as unknown as Record<string, unknown>);
          const userIndex = tr.messages.map((message) => message.role).lastIndexOf("user");
          const user = tr.messages[userIndex];
          if (chunk.hidden || chunk.promptIndex === undefined || !Number.isInteger(chunk.promptIndex)
            || chunk.promptIndex < 0 || !user
            || user.promptId && user.promptId !== updatePromptId
            || user.promptIndex !== undefined && user.promptIndex !== chunk.promptIndex
            || !tr.messages.slice(userIndex + 1).some((message) => message.role === "assistant"
              && message.promptId === updatePromptId)) return tr;
          const messages = [...tr.messages];
          messages[userIndex] = { ...user, promptIndex: chunk.promptIndex, promptId: updatePromptId,
            agentText: chunk.agentText ?? user.agentText,
            ...(chunk.replyQuotes ? { replyQuotes: chunk.replyQuotes } : {}),
            attachments: mergePaths(user.attachments, chunk.attachments),
            sentAt: user.sentAt ?? chunk.sentAt };
          return { ...tr, messages };
        }
        if (isReplay && !isCatchup && tr.suppressReplay && REPLAY_SUPPRESSED.has(t)) {
          // The cached projection already represents this replay prefix. Keep
          // its ids fenced after the load ends as well (late duplicate delivery).
          if (eventId) rememberEvent(tr, eventId);
          return tr;
        }
        // History is never admission of a locally pending replacement. Keep
        // its identity and spinner until Runtime accepts that exact live turn.
        if (isReplay && tr.pendingSendNowPromptId && CONTROL_SUPPRESSED.has(t)) return tr;
        if (isCatchup && updatePromptId && tr.completedPromptIds?.includes(updatePromptId)
          && CONTROL_SUPPRESSED.has(t) && t !== "tool_call_update") return tr;
        const activeMessage = tr.messages[messageIndexById(tr.messages, tr.streamingMessageId)];
        const activePromptId = tr.pendingSendNowPromptId ?? activeMessage?.promptId;
        const activeIndex = activeMessage?.promptIndex;
        const nativeAdmission = t === "user_message_chunk"
          && !tr.pendingSendNowPromptId
          && turnIdentity.promptIndex !== undefined && (activeIndex === undefined || turnIdentity.promptIndex > activeIndex);
        if (!isReplay && updatePromptId && CONTROL_SUPPRESSED.has(t) && t !== "tool_call_update"
          && (tr.completedPromptIds?.includes(updatePromptId)
            || activePromptId && activePromptId !== updatePromptId && !nativeAdmission)) return tr;
        if (
          !isReplay
          && updatePromptId
          && tr.dismissedControlPromptIds.includes(updatePromptId)
          && CONTROL_SUPPRESSED.has(t)
        ) {
          return tr;
        }
        // Pause/stop is a session-level event fence. EchoAgent can still have
        // already-buffered live updates in the renderer queue after cancel;
        // those must never recreate a streaming message. Historical replay is
        // allowed so reopening a controlled session can still show its history.
        if (tr.control && !isReplay && CONTROL_SUPPRESSED.has(t)) return tr;
        if (updatePromptId && ["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "plan"].includes(t)
          && latestAssistantPromptId(tr.messages) !== updatePromptId) {
          tr = { ...tr, executionStageTitle: undefined };
        }

        // Extract text delta from a content field that may be a single
        // TextContent object ({type:"text",text:"..."}) OR an array of them.
        const extractDelta = (content: unknown): string => {
          if (!content) return "";
          if (Array.isArray(content)) {
            // Cap while extracting, before allocating a joined intermediate.
            // A malformed/provider-controlled update may contain an enormous
            // number of blocks or many multi-megabyte strings; appendText's
            // final cap alone would be too late to avoid the temporary spike.
            const chunks: string[] = [];
            let remaining = MAX_MESSAGE_TEXT_CHARS;
            for (const block of content.slice(0, MAX_TOOL_CONTENT_BLOCKS)) {
              if (remaining === 0) break;
              const text = boundedString(
                (block as { text?: unknown } | null)?.text,
                remaining,
              );
              if (!text) continue;
              chunks.push(text);
              remaining -= text.length;
            }
            return chunks.join("");
          }
          return boundedString(
            (content as { text?: unknown }).text,
            MAX_MESSAGE_TEXT_CHARS,
          );
        };

        switch (t) {
          case "model_retry": {
            if (isReplay || !updatePromptId || activeMessage?.promptId !== updatePromptId || activeMessage.complete) return tr;
            const raw = u as { attempt?: unknown; maxRetries?: unknown; kind?: unknown; statusCode?: unknown; backoffMs?: unknown };
            if (typeof raw.attempt !== "number" || !Number.isSafeInteger(raw.attempt) || raw.attempt < 1) return tr;
            const maxRetries = typeof raw.maxRetries === "number" && Number.isSafeInteger(raw.maxRetries)
              && raw.maxRetries >= raw.attempt ? raw.maxRetries : undefined;
            const messages = tr.messages.slice();
            const index = messageIndexById(messages, tr.streamingMessageId);
            const retryStartedAt = readMessageTimestamp(updateMeta?.agentTimestampMs) ?? Date.now();
            messages[index] = { ...activeMessage, modelRetry: {
              attempt: raw.attempt, maxRetries, kind: boundedString(raw.kind, 40),
              statusCode: Number.isInteger(raw.statusCode) ? Number(raw.statusCode) : undefined,
              nextAttemptAt: typeof raw.backoffMs === "number" && raw.backoffMs >= 0 && raw.backoffMs <= 300_000
                ? retryStartedAt + raw.backoffMs : undefined,
            } };
            return { ...tr, messages };
          }
          case "user_message_chunk": {
            const chunk = normalizeUserChunk(u as unknown as Record<string, unknown>);
            if (chunk.hidden) {
              // Preserve the native boundary without exposing model-only input.
              // A newer admission retires the old spinner; only its own terminal
              // ACK may mark the older message complete.
              if (!updatePromptId) return tr;
              const existing = tr.messages.find(message => message.role === "assistant" && message.promptId === updatePromptId);
              if (existing) return { ...tr };
              const { messages, id } = ensureStreamingAssistant(tr.messages, null, updatePromptId, isReplay);
              return { ...tr, messages, streamingMessageId: id, executionStageTitle: undefined };
            }
            if (!hasUserContent(chunk)) return tr;
            return activatePendingSendNow(applyUserChunk(tr, chunk, updatePromptId, isReplay));
          }
          case "task_backgrounded": {
            const raw = u as unknown as Record<string, unknown>;
            const id = boundedString(raw.task_id ?? raw.taskId, 4_096);
            const toolCallId = boundedString(raw.tool_call_id ?? raw.toolCallId, 4_096);
            if (!id || !toolCallId) return tr;
            const description = boundedString(raw.description ?? raw.monitor_description, 240) || undefined;
            const pending = tr.pendingBackgroundTasks ?? [];
            const previous = pending.find(source => source.toolCallId === toolCallId);
            const task = previous
              ? previous.task.id === id && !previous.task.description && description
                ? { id, description } : previous.task
              : { id, description };
            let changed = false;
            let matched = false;
            const messages = tr.messages.map(message => {
              const parts = message.parts.map(part => {
                if (part.kind !== "tool_call" || part.toolCall.toolCallId !== toolCallId) return part;
                matched = true;
                const current = part.toolCall.backgroundTask;
                if (current && (current.id !== task.id || current.description || !task.description)) return part;
                changed = true;
                return { ...part, toolCall: { ...part.toolCall, backgroundTask: task } };
              });
              return changed && parts.some((part, index) => part !== message.parts[index]) ? { ...message, parts } : message;
            });
            if (matched) return changed || previous ? {
              ...tr, messages,
              ...(previous ? { pendingBackgroundTasks: pending.filter(source => source !== previous) } : {}),
            } : tr;
            if (previous?.task === task) return tr;
            return { ...tr, pendingBackgroundTasks: [
              ...pending.filter(source => source !== previous), { toolCallId, task },
            ].slice(-MAX_PENDING_BACKGROUND_TASK_SOURCES) };
          }
          case "agent_message_chunk": {
            const delta = extractDelta((u as { content?: unknown }).content);
            if (!delta) return tr;
            const content = (u as { content?: { _meta?: Record<string, unknown> } }).content;
            const rawPhase = content?._meta?.phase ?? updateMeta?.phase;
            const phase: AssistantMessagePhase | undefined = rawPhase === "commentary"
              || rawPhase === "partial_answer" || rawPhase === "final_answer" ? rawPhase : undefined;
            const { messages, id, index } = ensureStreamingAssistant(
              tr.messages,
              tr.streamingMessageId,
              tr.pendingSendNowPromptId ?? updatePromptId,
              isReplay,
            );
            const nextMessages = messages === tr.messages ? messages.slice() : messages;
            nextMessages[index] = appendText({ ...messages[index], modelRetry: undefined }, "text", delta, streamId, {
              ...(phase ? { phase } : {}),
              ...activeStageMetadata(tr.executionStageTitle),
            });
            return {
              ...tr,
              messages: nextMessages,
              streamingMessageId: id,
              pendingSendNowPromptId: null,
            };
          }
          case "agent_thought_chunk": {
            const delta = extractDelta((u as { content?: unknown }).content);
            if (!delta) return tr;
            const { messages, id, index } = ensureStreamingAssistant(
              tr.messages,
              tr.streamingMessageId,
              tr.pendingSendNowPromptId ?? updatePromptId,
              isReplay,
            );
            const nextMessages = messages === tr.messages ? messages.slice() : messages;
            nextMessages[index] = appendText({ ...messages[index], modelRetry: undefined }, "thought", delta, streamId, activeStageMetadata(tr.executionStageTitle));
            return {
              ...tr,
              messages: nextMessages,
              streamingMessageId: id,
              pendingSendNowPromptId: null,
            };
          }
          case "tool_call": {
            const raw = u as unknown as Record<string, unknown>;
            const { messages, id, index } = ensureStreamingAssistant(
              tr.messages,
              tr.streamingMessageId,
              tr.pendingSendNowPromptId ?? updatePromptId,
              isReplay,
            );
            // ACP omits `kind` when it's "other" and `status` when it's
            // "pending" (the defaults). Provide sensible fallbacks.
            const status = (raw.status as string) || "in_progress";
            const rawOutput = raw.rawOutput ?? raw.raw_output;
            const officeReceipt = officeReceiptFromRawOutput(rawOutput);
            const toolCallId = boundedString(raw.toolCallId ?? raw.tool_call_id, 4_096);
            const pendingSource = tr.pendingBackgroundTasks?.find(source => source.toolCallId === toolCallId);
            const view: ToolCallView = {
              toolCallId,
              ...(status === "completed" && toolName === "render_ui" ? {widgetReceipt:parseReceipt(rawOutput,toolName,toolCallId)} : {}),
              ...(pendingSource ? { backgroundTask: pendingSource.task } : {}),
              title: boundedString(raw.title, 4_096),
              kind: boundedString(raw.kind, 128) || "other",
              status: status === "completed" || status === "failed"
                ? status
                : "in_progress",
              toolName,
              startedAt: status !== "completed" && status !== "failed" ? toolTimestamp : undefined,
              finishedAt: status === "completed" || status === "failed" ? toolTimestamp : undefined,
              completedAt: status === "completed"
                ? typeof updateMeta?.agentTimestampMs === "number" ? updateMeta.agentTimestampMs : isReplay ? undefined : Date.now()
                : undefined,
              content: [
                ...(knowledgeToolContent(rawOutput) ?? liveInfoToolContent(rawOutput) ?? normalizeToolCallContent(raw.content)),
                ...(officeReceipt ? [{ type: "text" as const, text: JSON.stringify(officeReceipt) }] : []),
              ],
              rawInput: boundedRawInput(raw.rawInput ?? raw.raw_input),
              mcpError: mcpErrorFromRawOutput(rawOutput),
              failureCode: toolFailureCode(rawOutput),
              officeReceipt: officeReceipt ?? undefined,
              documentVerification: documentVerificationFromRawOutput(rawOutput) ?? undefined,
              documentProgress: documentProgressFromRawOutput(rawOutput),
            };
            const nextMessages = messages === tr.messages ? messages.slice() : messages;
            nextMessages[index] = upsertToolCall({ ...messages[index], modelRetry: undefined }, view, streamId, tr.executionStageTitle);
            return {
              ...tr,
              messages: nextMessages,
              streamingMessageId: id,
              pendingSendNowPromptId: null,
              ...(pendingSource ? { pendingBackgroundTasks: tr.pendingBackgroundTasks!.filter(source => source !== pendingSource) } : {}),
            };
          }
          case "tool_call_update": {
            // ACP serializes ToolCallUpdate with `#[serde(flatten)]` on the
            // fields struct, so status/content/etc. sit at the TOP LEVEL of
            // the JSON alongside toolCallId — there is no nested `update` key.
            const raw = u as unknown as Record<string, unknown>;
            const tcId =
              (raw.toolCallId as string) ?? (raw.tool_call_id as string);
            const deltaFields: Record<string, unknown> = {};
            const terminalStatus = raw.status === "completed" || raw.status === "failed";
            if (toolName) deltaFields.toolName = toolName;
            if (raw.kind !== undefined) deltaFields.kind = boundedString(raw.kind, 128) || "other";
            if (raw.title !== undefined) deltaFields.title = boundedString(raw.title, 4_096);
            if (raw.status !== undefined) {
              deltaFields.status = terminalStatus ? raw.status : "in_progress";
              if (raw.status === "completed") deltaFields.completedAt = typeof updateMeta?.agentTimestampMs === "number"
                ? updateMeta.agentTimestampMs : isReplay ? undefined : Date.now();
              if (terminalStatus) deltaFields.finishedAt = toolTimestamp;
            }
            if (raw.content !== undefined) deltaFields.content = raw.content;
            if (raw.rawInput !== undefined) deltaFields.rawInput = boundedRawInput(raw.rawInput);
            if (raw.raw_input !== undefined && deltaFields.rawInput === undefined)
              deltaFields.rawInput = boundedRawInput(raw.raw_input);
            if (deltaFields.content !== undefined) {
              deltaFields.content = normalizeToolCallContent(
                deltaFields.content
              );
            }
            const rawOutput = raw.rawOutput ?? raw.raw_output;
            const officeReceipt = officeReceiptFromRawOutput(rawOutput);
            const verification = documentVerificationFromRawOutput(rawOutput);
            const documentProgress = documentProgressFromRawOutput(rawOutput);
            const resultContent = knowledgeToolContent(rawOutput) ?? liveInfoToolContent(rawOutput);
            if (raw.rawOutput !== undefined || raw.raw_output !== undefined) {
              deltaFields.mcpError = mcpErrorFromRawOutput(rawOutput);
              const failureCode = toolFailureCode(rawOutput);
              if (failureCode) deltaFields.failureCode = failureCode;
            }
            const approvalWait = rawOutput && typeof rawOutput === "object" && "desktopApprovalWaitMs" in rawOutput
              ? rawOutput.desktopApprovalWaitMs : undefined;
            if (resultContent) deltaFields.content = resultContent;
            if (documentProgress) deltaFields.documentProgress = documentProgress;
            if (verification) deltaFields.documentVerification = verification;
            if (officeReceipt) {
              deltaFields.officeReceipt = officeReceipt;
              deltaFields.content = [
                ...((deltaFields.content as ToolCallContent[] | undefined) ?? []),
                { type: "text", text: JSON.stringify(officeReceipt) },
              ];
            }
            // Patch the matching tool card across the transcript (not only the
            // streaming message — a late update may target an older turn).
            let patched = false;
            const messages = tr.messages.map((m) => {
              if (updatePromptId && m.promptId && updatePromptId !== m.promptId) return m;
              const has = m.parts.some(
                (p) =>
                  p.kind === "tool_call" && p.toolCall.toolCallId === tcId
              );
              if (!has) return m;
              patched = true;
              const parts = m.parts.map((p) => {
                if (p.kind !== "tool_call") return p;
                if (p.toolCall.toolCallId !== tcId) return p;
                const prior = p.toolCall;
                const permissionTiming = typeof approvalWait === "number" && Number.isSafeInteger(approvalWait) && approvalWait >= 0
                  ? { approvalWaitMs: (prior.approvalWaitMs ?? 0) + approvalWait } : {};
                const lastBlock = prior.content[prior.content.length - 1];
                const toolCall = terminalStatus && prior.failureCode === REPLAY_RESULT_MISSING ? {
                  ...prior,
                  failureCode: undefined,
                  content: lastBlock?.type === "text" && lastBlock.text === REPLAY_RESULT_MISSING_NOTE
                    ? prior.content.slice(0, -1) : prior.content,
                } : prior;
                return {
                  ...p,
                  toolCall: { ...toolCall, ...deltaFields, ...permissionTiming,
                    startedAt: p.toolCall.startedAt ?? (deltaFields.status === "in_progress" ? toolTimestamp : undefined),
                  } as ToolCallView,
                };
              });
              return { ...m, parts };
            });
            return patched ? { ...tr, messages } : tr;
          }
          case "usage_update": {
            const uu = u as unknown as UsageUpdate;
            return { ...tr, usage: { ...tr.usage, ...uu.usage } };
          }
          case "memory_context_used": {
            const raw = (u as { sources?: unknown }).sources;
            if (!updatePromptId || !Array.isArray(raw)) return tr;
            const sources = [...new Set(raw.slice(0, 24).filter((source): source is string =>
              typeof source === "string" && source.length > 0 && source.length <= 256))];
            if (!sources.length) return tr;
            const index = tr.messages.findIndex(message => message.role === "assistant" && message.promptId === updatePromptId);
            if (index < 0) {
              if (tr.control || tr.completedPromptIds?.includes(updatePromptId)
                || activePromptId && activePromptId !== updatePromptId) return tr;
              const assistant = ensureStreamingAssistant(tr.messages, tr.streamingMessageId, updatePromptId, isReplay);
              return { ...tr, streamingMessageId: assistant.id, messages: assistant.messages.map(message =>
                message.id === assistant.id ? { ...message, memorySources: sources } : message) };
            }
            const messages = [...tr.messages];
            messages[index] = { ...messages[index], memorySources: sources };
            return { ...tr, messages };
          }
          case "goal_updated": {
            if (u.sessionUpdate !== "goal_updated") return tr;
            const { goal_id: id, status, objective } = u;
            if (typeof id !== "string" || typeof status !== "string") return tr;
            const tokenBudget = typeof u.token_budget === "number" && Number.isSafeInteger(u.token_budget) && u.token_budget > 0
              ? u.token_budget : undefined;
            if (status === "cleared" || status === "complete") {
              // Clearing removes the tracker before notification, so its ID may be empty.
              if (!tr.goal || (id ? tr.goal.id !== id : status !== "cleared")) return tr;
              return { ...tr, goal: undefined };
            }
            if (!id || typeof objective !== "string" || !objective.trim()
              || !["active", "user_paused", "back_off_paused", "no_progress_paused", "infra_paused", "blocked", "budget_limited"].includes(status)) return tr;
            const previousPrompt = tr.goal?.id === id ? tr.goal.promptId : undefined;
            const promptId = status === "active"
              ? updatePromptId ?? previousPrompt
              : previousPrompt ?? updatePromptId;
            if (tr.goal?.id === id && tr.goal.promptId === promptId && tr.goal.status === status && tr.goal.objective === objective && tr.goal.tokenBudget === tokenBudget) return tr;
            return { ...tr, goal: { id, promptId, status, objective, tokenBudget } };
          }
          case "plan": {
            const uu = u as unknown as PlanUpdate;
            // ACP serializes Plan directly beside sessionUpdate, without a
            // nested plan field. Empty entries also replace the old plan.
            const plan = Array.isArray(uu.entries)
              ? { entries: uu.entries }
              : uu.plan && Array.isArray(uu.plan.entries) ? uu.plan : null;
            const stageContent = plan?.entries.find(entry => entry.status === "in_progress")?.content;
            const executionStageTitle = typeof stageContent === "string" ? stageContent.trim().slice(0, 240) || undefined : undefined;
            // A plan can precede the first text/tool chunk of an admitted turn.
            const assistant = updatePromptId ? ensureStreamingAssistant(tr.messages, tr.streamingMessageId, updatePromptId, isReplay) : undefined;
            return { ...tr, ...(assistant ? { messages: assistant.messages, streamingMessageId: assistant.id } : {}), plan, executionStageTitle, planRevisionDirty: false };
          }
          case "current_mode_update": {
            const raw = u as unknown as Record<string, unknown>;
            const modeId = raw.currentModeId ?? raw.current_mode_id;
            const knownModes: AgentMode[] = [
              "default",
              "ask",
              "plan",
              "browser_use",
              "computer_use",
            ];
            const agentMode = typeof modeId === "string" && knownModes.includes(modeId as AgentMode)
              ? modeId as AgentMode
              : "default";
            return { ...tr, planMode: agentMode === "plan", agentMode };
          }
          case "plan_approval_request": {
            // Live event routing moves sessionId to __sessionId. Restore the
            // canonical transcript identity required by the approval UI; a
            // payload field must not override the authoritative event route.
            const request = { ...(u as unknown as PlanApprovalRequest), sessionId: target };
            const existing = tr.planApprovals ?? [];
            if (tr.closedPlanApprovalRequestIds?.includes(request.requestId)) return tr;
            if (existing.some((item) => item.requestId === request.requestId)) return tr;
            return { ...tr, planApprovals: [...existing, request], planRevisionDirty: false };
          }
          case "plan_approval_resolved": {
            const requestId = (u as unknown as { requestId?: string }).requestId;
            if (!requestId) return tr;
            return {
              ...tr,
              planApprovals: (tr.planApprovals ?? []).filter(
                (item) => item.requestId !== requestId,
              ),
              closedPlanApprovalRequestIds: rememberRecentId(tr.closedPlanApprovalRequestIds, requestId),
            };
          }
          case "turn_completed":
            {
              const raw = u as unknown as Record<string, unknown>;
              const meta = raw._meta && typeof raw._meta === "object"
                ? raw._meta as Record<string, unknown>
                : {};
              const completedAt = readMessageTimestamp(meta.agentTimestampMs);
              const promptId = boundedString(raw.prompt_id ?? raw.promptId ?? updatePromptId, 4_096);
              const targetsOlderTurn = !!promptId && !!activePromptId && promptId !== activePromptId;
              const stopReason = boundedString(raw.stop_reason ?? raw.stopReason, 128);
              const completed = completeStreamingAssistant(tr, {
                promptId,
                retryQueueItemId: isReplay ? undefined : failedQueueItemId(target, promptId, stopReason),
                stopReason,
                cancelTrigger: boundedString(meta.cancelTrigger, 128),
                cancellationCategory: boundedString(meta.cancellationCategory, 128),
                agentResult: boundedString(raw.agent_result ?? raw.agentResult, MAX_MESSAGE_TEXT_CHARS),
                modelStatusCode: typeof meta.modelStatusCode === "number" && Number.isInteger(meta.modelStatusCode)
                  && meta.modelStatusCode >= 100 && meta.modelStatusCode <= 599 ? meta.modelStatusCode : undefined,
                completedAt,
              });
              return {
                ...completed,
                pendingSendNowPromptId:
                  targetsOlderTurn || ((raw.stop_reason ?? raw.stopReason) === "cancelled"
                  && meta.cancelTrigger === "send_now")
                    ? completed.pendingSendNowPromptId
                    : null,
              };
            }
          default:
            return tr;
        }
      };
      applyToTranscript(target, tr => {
        if (eventId && eventLedgers.get(tr)?.has(eventId)) return tr;
        const previousMessage = tr.messages[messageIndexById(tr.messages, tr.streamingMessageId)];
        // The owner can keep streaming while a replacement is being prepared
        // or merged. Its scoped chunks must neither admit nor be charged to B.
        const goalProgress = tr.sendNowOwner && updatePromptId && turnIdentity.origin === "goal"
          && updatePromptId !== tr.sendNowOwner.promptId
          && !tr.control && !tr.completedPromptIds?.includes(updatePromptId)
          && (!previousMessage || previousMessage.promptId === tr.sendNowOwner?.promptId
            || previousMessage.promptId === updatePromptId)
          && (!tr.sendNowOwner.absorbedBy || tr.sendNowOwner.absorbedBy === updatePromptId)
          && (t === "agent_message_chunk" || t === "agent_thought_chunk" || t === "tool_call"
            || t === "user_message_chunk" && normalizeUserChunk(u as unknown as Record<string, unknown>).hidden);
        const ownerProgress = !isReplay && tr.pendingSendNowPromptId && tr.sendNowOwner && updatePromptId
          && updatePromptId !== tr.pendingSendNowPromptId
          && (previousMessage?.promptId === updatePromptId && t !== "user_message_chunk" || goalProgress)
          && CONTROL_SUPPRESSED.has(t);
        const input = ownerProgress ? {
          ...tr, pendingSendNowPromptId: null,
          streamingMessageId: previousMessage?.promptId === updatePromptId ? tr.streamingMessageId : null,
        } : tr;
        let next = applySessionUpdate(input);
        if (next === input) return tr;
        if (ownerProgress) next = { ...next, pendingSendNowPromptId: tr.pendingSendNowPromptId };
        if (next !== tr && eventId) rememberEvent(tr, eventId);
        if (next !== tr && eventId && t === "turn_completed") next = { ...next, completionCursor: eventId };
        if (next !== tr && updatePromptId && ["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "plan"].includes(t)) {
          const index = next.messages.findIndex(message => message.role === "assistant" && message.promptId === updatePromptId);
          if (index >= 0) {
            const message = next.messages[index];
            // Chunks may omit metadata after admission; retain known provenance.
            const execution = !updateMeta?.turnOrigin && message.execution ? message.execution
              : { origin: turnIdentity.origin, ...(turnIdentity.sourceId ? { sourceId: turnIdentity.sourceId } : {}) };
            const messages = [...next.messages];
            messages[index] = { ...message, promptIndex: turnIdentity.promptIndex ?? message.promptIndex
              ?? next.messages.find(m => m.role === "user" && m.promptId === updatePromptId)?.promptIndex, execution };
            next = { ...next, messages };
          }
        }
        if (next === tr || isReplay || !next.streamingMessageId
          || !["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"].includes(t)) return next;
        const index = messageIndexById(next.messages, next.streamingMessageId);
        // A late update to an older tool must not imply current-turn progress.
        if (index < 0 || next.messages[index].complete
          || t !== "plan" && next.messages[index] === previousMessage) return next;
        const messages = [...next.messages];
        messages[index] = { ...messages[index], lastActivityAt: Date.now() };
        return { ...next, messages };
      });
      const updated = get().transcripts[target];
      const applied = updated !== previousTranscript;
      // Optimistic pushUser/startStreaming and an IPC return value are not
      // native admission. Only live, applied progress for this exact active
      // prompt can retire its pending-send UI. Older runtimes can correlate a
      // user echo through the placeholder activated by applyUserChunk above.
      const active = updated?.messages[messageIndexById(updated.messages, updated.streamingMessageId)];
      const admittedPromptId = updatePromptId || (t === "user_message_chunk" ? active?.promptId : undefined);
      if (applied && !isReplay && admittedPromptId && !updated?.control
        && !updated?.pendingSendNowPromptId && active?.promptId === admittedPromptId && !active.complete
        && ["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"].includes(t)) {
        useMessageQueueStore.getState().acknowledgePrompt(target, admittedPromptId);
      }
      if (applied && t === "turn_completed") {
        const raw = u as unknown as Record<string, unknown>;
        const beforePromptId = previousTranscript?.pendingSendNowPromptId
          ?? previousTranscript?.messages.find(message => message.id === previousTranscript.streamingMessageId)?.promptId;
        const newlyCompleted = beforePromptId && updated?.completedPromptIds?.includes(beforePromptId)
          && !previousTranscript?.completedPromptIds?.includes(beforePromptId) ? beforePromptId : undefined;
        const promptId = boundedString(raw.prompt_id ?? raw.promptId ?? updatePromptId, 4_096) || newlyCompleted || "";
        const stopReason = boundedString(raw.stop_reason ?? raw.stopReason, 128);
        if (!isReplay) restoreWithdrawnDraft(target, previousTranscript, promptId, stopReason);
        settleQueuedPrompt({ sessionId: target, promptId, stopReason,
          cancellationCategory: boundedString(updateMeta?.cancellationCategory, 128),
          pauseWaiting: !isReplay && beforePromptId === promptId });
      }
      return applied;
    },

    setMessages: (msgs) => {
      const sid = get().sessionId;
      if (!sid) return;
      applyToTranscript(sid, (t) => ({ ...t, messages: msgs }));
    },

    setPlan: (plan, options) => {
      const sid = options?.sessionId ?? get().sessionId;
      if (!sid) return;
      applyToTranscript(sid, (t) => ({ ...t, plan, planRevisionDirty: Boolean(plan && options?.localRevision) }));
    },

    markPlanRevisionSynced: (plan, sessionId) => {
      const sid = sessionId ?? get().sessionId;
      if (!sid) return;
      applyToTranscript(sid, (t) => t.plan === plan && t.planRevisionDirty
        ? { ...t, planRevisionDirty: false }
        : t);
    },

    setPlanMode: (enabled, sessionId) => {
      const sid = sessionId ?? get().sessionId;
      if (!sid) return;
      applyToTranscript(sid, (transcript) => ({
        ...transcript,
        planMode: enabled,
        // A delayed legacy "plan disabled" notification can arrive after a
        // CurrentModeUpdate for Browser/Computer Use. Only leave `plan`; never
        // overwrite a newer authoritative non-plan mode.
        agentMode: enabled
          ? "plan"
          : transcript.agentMode === "plan"
            ? "default"
            : transcript.agentMode ?? "default",
      }));
    },

    setAgentMode: (mode, sessionId) => {
      const sid = sessionId ?? get().sessionId;
      if (!sid) return;
      applyToTranscript(sid, (transcript) => ({
        ...transcript,
        planMode: mode === "plan",
        agentMode: mode,
      }));
    },

    requestPlanApproval: (request) => {
      applyToTranscript(request.sessionId, (transcript) => {
        const pending = transcript.planApprovals ?? [];
        if (transcript.closedPlanApprovalRequestIds?.includes(request.requestId)) return transcript;
        if (pending.some((item) => item.requestId === request.requestId)) return transcript;
        return { ...transcript, planApprovals: [...pending, request], planRevisionDirty: false };
      });
    },

    dismissPlanApproval: (requestId, sessionId) => {
      const sid = sessionId ?? get().sessionId;
      if (!sid) return;
      applyToTranscript(sid, (transcript) => ({
        ...transcript,
        planApprovals: (transcript.planApprovals ?? []).filter(
          (item) => item.requestId !== requestId,
        ),
        closedPlanApprovalRequestIds: rememberRecentId(transcript.closedPlanApprovalRequestIds, requestId),
      }));
    },
  };
});

/** A successful cancel IPC may have ignored a named request for an older turn. */
export function sessionControlReceiptState(sessionId: string, request: SessionControl): "pending" | "confirmed" | undefined {
  request = absorbedControls.get(request) ?? request;
  const transcript = useSessionStore.getState().transcripts[sessionId];
  const current = transcript?.control;
  if (!transcript || !current) return;
  const activePromptId = transcript.pendingSendNowPromptId
    ?? transcript.messages[messageIndexById(transcript.messages, transcript.streamingMessageId)]?.promptId;
  if (request.promptId && activePromptId && request.promptId !== activePromptId) return;
  if (current === request) return "pending";
  // The terminal event can arrive before IPC returns and replace the pending
  // object with its stable form. Legacy terminal events may omit the prompt id.
  if (current.action === request.action && current.requestedAt === request.requestedAt
    && (!current.promptId || !request.promptId || current.promptId === request.promptId)
    && (current.phase === "paused" || current.phase === "stopped")) return "confirmed";
}

export type { ToolCallUpdate };
