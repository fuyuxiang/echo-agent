import { isRemovedModelId, withoutRemovedModels } from "./retired-models";
import { isPrivateMemoryLookup } from "./private-memory-lookup";
import { QUEUE_RECIPIENT_CHANGED, recipientMatches, type QueueRecipient } from "./queue-recipient";
import { AUTOMATION_RECORDS_CHANGED, NOTIFICATION_READ_STATE_CHANGED } from "./automation-notifications";
/**
 * agent-client — typed wrappers over the EchoAgent Tauri commands and events.
 *
 * The Rust backend (src-tauri/src/harness/commands.rs) exposes a command table that
 * drives the in-process EchoAgent agent over ACP. Streamed updates arrive as the
 * `agent://update`, `agent://permission`, `agent://complete` events, whose
 * payloads are the types in ./types.ts.
 */
import { Channel, invoke } from "@tauri-apps/api/core";
import { useContinuationStore } from "@/stores/continuation-store";
import type { ConversationEditTarget } from "@/lib/message-retry";
import { replyQuotePayload, type ReplyQuote } from "./user-message";
import { modelDisplayName } from "./model-presentation";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AgentDefaults,
  AgentEntry,
  Automation,
  AutomationUpdateEvent,
  AutomationSnapshot,
  AutomationStatus,
  McpAuthStatusEntry,
  McpAuthTriggerResult,
  McpConfigFile,
  McpConfigSaveResult,
  McpMutationResult,
  McpServerEntry,
  McpUpsertRequest,
  MemoryEntry,
  PermissionRequest,
  PermissionRule,
  PromptComplete,
  RewindExecution,
  RewindPreview,
  RewindMode,
  RewindPoint,
  RunningTask,
  SearchHit,
  SessionSearchPage,
  SessionInfoResponse,
  SessionSummary,
  SessionHistoryPage,
  SessionSummaryEvent,
  SessionUpdate,
  SessionUsage,
  SkillInfo,
  SkillInstallResult,
  SkillPackageInspection,
  SkillPackageInspectionOutcome,
  SlashCommand,
  SubagentLiveEvent,
  TurnErrorEvent,
  TurnUsageEvent,
} from "./types";

import type { QuestionRequest } from "@/stores/question-store";
import { useSessionStore, type PlanApprovalRequest } from "@/stores/session-store";
import { useSubagentStore } from "@/stores/subagent-store";
import { isUpstreamBrandedModelId } from "@/lib/model-branding";
import { preparePromptWithPersonalKnowledge } from "@/lib/knowledge-context";
import { invalidateKnowledgeTraceLoad, persistKnowledgeTrace, restoreKnowledgeTraces } from "@/lib/knowledge-traces-client";
import {
  organizationScopeIdsForSession,
  useKnowledgeStore,
  type KnowledgeSource,
} from "@/stores/knowledge-store";
import {
  organizationKnowledgeAvailability,
  useOrgSessionStore,
} from "@/stores/org-session-store";

// ---------- commands ----------

export interface AuthStatus {
  /** Opaque revision issued by the native runtime for queued prompts. */
  queueAuthority?: string;
  /** Grant-scoped, restart-stable proof of the selected model connection. */
  executionRecipient?: string;
  ready: boolean;
  /** Human-readable reason when not ready. */
  reason?: string;
  /** Model ids configured in ~/.echo-agent/config.toml (BYOK providers). */
  providers: string[];
  /** Whether Runtime acknowledged the current model configuration. */
  runtimeReady: boolean;
  /** Whether Runtime installed auth for the acknowledged model configuration. */
  runtimeAuthReady?: boolean;
  /** Whether Runtime and disk model configuration revisions match. */
  synchronized: boolean;
  /** Model ids in the last Runtime-acknowledged configuration. */
  runtimeModels: string[];
  /** When a whitelist applies, an empty catalog is authoritative. */
  modelPolicyRestricted?: boolean;
  /** Concrete configured model used by automatic model selection. */
  defaultModelId?: string;
  lastRuntimeError?: string;
}

export interface InitResult {
  /** Whether the agent initialized successfully. */
  ok: boolean;
  auth: AuthStatus;
  /** The cwd the agent bound to (echoes the input). */
  cwd: string;
  agentVersion?: string;
  /** Default model id the agent will use. */
  defaultModelId?: string;
  /** Build identity from the native binary, independent of frontend assets. */
  buildCommit: string;
  buildTime: string;
  buildCommitTime: string;
  logDir: string;
}

let runtimeGeneration = 0;

/** Capture the Runtime that owns an action before any asynchronous preparation. */
export function captureAgentRuntime(): () => boolean {
  const generation = runtimeGeneration;
  return () => generation === runtimeGeneration;
}

function requireRuntimeGeneration(generation: number) {
  if (generation !== runtimeGeneration) throw new Error("AI 引擎已更换，请恢复会话后重试");
}

/** Retire acknowledgements and replay ownership held by the previous Runtime. */
export function invalidateAgentRuntime() {
  runtimeGeneration += 1;
  invalidateAgentKnowledgeSourceSync();
  const interrupted = [...sessionLoads.keys()];
  sessionLoads.clear();
  for (const id of interrupted) useSessionStore.getState().finishHistoryReplay(id, false);
}

/**
 * Initialize the in-process EchoAgent agent. If `cwd` is omitted the backend
 * uses EchoAgent's dedicated default working directory.
 */
export async function agentInit(cwd?: string): Promise<InitResult> {
  invalidateAgentRuntime();
  return invoke<InitResult>("agent_init", { cwd: cwd ?? null });
}

export async function agentAuthStatus(): Promise<AuthStatus> {
  return invoke<AuthStatus>("agent_auth_status");
}

export function executionRecipientStatus(grantId: string, modelId: string): Promise<AuthStatus> {
  return invoke<AuthStatus>("agent_auth_status", { execution: { grantId, modelId } });
}

export interface DesktopPreferences {
  /** Keep the native process and Runtime alive when the main window closes. */
  closeToTray: boolean;
  showNotificationTaskTitle: boolean;
}

export async function desktopPreferencesGet(): Promise<DesktopPreferences> {
  return invoke<DesktopPreferences>("desktop_preferences_get");
}

export async function desktopPreferencesSave(closeToTray: boolean): Promise<DesktopPreferences> {
  const saved = await invoke<DesktopPreferences>("desktop_preferences_save", { closeToTray });
  if (typeof window !== "undefined") window.dispatchEvent(new Event("echo:desktop-preferences-changed"));
  return saved;
}

export async function desktopNotificationPreviewSave(showTaskTitle: boolean): Promise<DesktopPreferences> {
  return invoke<DesktopPreferences>("desktop_notification_preview_save", { showTaskTitle });
}

// NOTE: the backend `agent_new_session` command returns the session id as a
// bare `String` (see commands.rs agent_new_session). We type it as `string`
// here — do NOT wrap it in `{ sessionId }`, or callers destructuring
// `const { sessionId } = ...` will silently get undefined.
//
// `modelId` is passed as `_meta.modelId` to EchoAgent so the session binds to
// that model from the start (avoids the default `echo-agent-build` model whose
// sampling config has no key in a BYOK-only setup).
// `expectedPermissionMode` compares a displayed preview with native policy.
export async function agentNewSession(
  cwd: string,
  modelId?: string,
  permissionMode?: PermissionMode,
  expectedPermissionMode?: PermissionMode,
  expert?: { name: string; path: string; raw: string; modelOverride?: string },
  projectId?: string,
): Promise<string> {
  const invocation = invoke<string>("agent_new_session", {
    cwd,
    modelId: modelId ?? null,
    permissionMode: permissionMode ?? null,
    ...(expectedPermissionMode === undefined ? {} : { expectedPermissionMode }),
    ...(expert ? { expert } : {}),
    ...(projectId ? { projectId } : {}),
  });
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      // Last-resort guard only: the backend now bounds this itself at 45s and
      // reclaims a session that the Runtime finishes after the timeout, so a
      // retry adopts that session instead of creating a duplicate.
      reject(new Error("创建 Agent 会话超时（50 秒），请重试；若持续失败请完全退出后重启应用。"));
    }, 50_000);
  });
  try {
    return await Promise.race([invocation, timeout]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

/** Stable request ids make automatic directory allocation safe to retry. */
export async function agentPrepareTaskWorkspace(requestId: string): Promise<string> {
  return invoke<string>("agent_prepare_task_workspace", { requestId });
}

export interface SessionWorkspaceStatus {
  cwd: string;
  loaded?: boolean;
  status: "ready" | "missing" | "unavailable";
  message?: string | null;
  recoverable?: boolean;
}

export async function agentSessionWorkspaceStatus(sessionId: string, cwd: string): Promise<SessionWorkspaceStatus> {
  return invoke<SessionWorkspaceStatus>("agent_session_workspace_status", { sessionId, cwd });
}

// Loading replays history through agent://update and returns the runtime's
// actual session model. Never substitute the global default for this value.
interface SessionAttachment {
  modelId: string | null;
  activePromptId?: string | null;
  cursorRejected?: boolean;
  historyOnly?: boolean;
  residentSessionId?: string;
}

interface SessionLoad {
  cwd: string;
  attachment: Promise<SessionAttachment>;
  readonly promise: Promise<string | null>;
}
const sessionLoads = new Map<string, SessionLoad>();

export function agentSessionLoadInFlight(sessionId: string): boolean {
  return sessionLoads.has(sessionId);
}

export function agentLoadSession(sessionId: string, cwd: string): Promise<string | null> {
  try { return attachSession(sessionId, cwd).promise; }
  catch (error) { return Promise.reject(error); }
}

export async function agentRecoverSession(sessionId: string, cwd: string, forSend = false, options?: { forceReplay?: boolean }): Promise<SessionAttachment> {
  const attachment = await attachSession(sessionId, cwd, forSend, !options?.forceReplay && !forSend).attachment;
  // Sending can join a read-only replay started by navigation. Its replay
  // must finish before the Runtime is attached for the outgoing message.
  return forSend && attachment.historyOnly
    ? attachSession(sessionId, cwd, true).attachment
    : attachment;
}

function attachSession(sessionId: string, cwd: string, forSend = false, reuseResident = false): SessionLoad {
  const pending = sessionLoads.get(sessionId);
  if (pending) {
    if (pending.cwd !== cwd) throw new Error("会话正在加载，请使用该会话绑定的工作目录重试");
    return pending;
  }
  // Register ownership before touching stores or invoking native replay. Any
  // reentrant navigation then joins the same projection and request.
  let attached: SessionAttachment | undefined;
  const generation = runtimeGeneration;
  const attachment = Promise.resolve().then(async () => {
    requireRuntimeGeneration(generation);
    const result = await loadSessionHistory(sessionId, cwd, generation, forSend, reuseResident);
    requireRuntimeGeneration(generation);
    attached = result;
    return result;
  }).finally(() => {
    if (sessionLoads.get(sessionId)?.attachment !== attachment) return;
    sessionLoads.delete(sessionId);
    // Citations have their own request ownership. A later open must read the
    // current model from the runtime even while those citations are loading.
    // A history-only replay has no live workspace binding. The next full
    // attachment (including recovery on send) will load the citations.
    if (attached?.historyOnly) invalidateKnowledgeTraceLoad(sessionId);
    else if (attached) void restoreKnowledgeTraces(sessionId);
    const id = attached?.cursorRejected ? undefined : attached?.residentSessionId;
    useSessionStore.getState().finishHistoryReplay(sessionId, Boolean(attached), id ? { id, generation } : undefined);
  });
  let model: Promise<string | null> | undefined;
  const load: SessionLoad = {
    cwd, attachment,
    get promise() {
      return model ??= attachment.then(result => {
        if (result.historyOnly) throw new Error("请先恢复本会话的工作目录");
        return result.modelId;
      });
    },
  };
  sessionLoads.set(sessionId, load);
  return load;
}

/** Rewind invalidates the projection. An older replay must finish before the
 * cache is discarded, otherwise joining its promise would leave an empty chat. */
export async function agentReloadSession(sessionId: string, cwd: string): Promise<string | null> {
  const generation = runtimeGeneration;
  for (let pending = sessionLoads.get(sessionId); pending; pending = sessionLoads.get(sessionId)) {
    if (pending.cwd !== cwd) throw new Error("会话正在加载，请使用该会话绑定的工作目录重试");
    try {
      await pending.promise;
    } catch {
      // A failed old snapshot does not prevent reading the rewritten history.
    }
    requireRuntimeGeneration(generation);
  }
  invalidateKnowledgeTraceLoad(sessionId);
  useSessionStore.getState().dropSessionCache(sessionId);
  return agentLoadSession(sessionId, cwd);
}

async function loadSessionHistory(sessionId: string, cwd: string, generation: number, forSend: boolean, reuseResident: boolean): Promise<SessionAttachment> {
  const cached = useSessionStore.getState().transcripts[sessionId];
  const residentSessionId = reuseResident && !cached?.incompleteReplay && !cached?.pendingSendNowPromptId
    && cached?.residentSession?.generation === generation ? cached.residentSession.id : undefined;
  useSessionStore.getState().beginHistoryReplay(sessionId);
  const transcript = useSessionStore.getState().transcripts[sessionId];
  const cursor = transcript?.incompleteReplay || transcript?.pendingSendNowPromptId ? undefined : transcript?.completionCursor;
  // Only the owner of a new replay clears its derived child list. Callers
  // joining an existing request must keep the events already delivered.
  if (!cursor) useSubagentStore.getState().clearSession(sessionId);
  // A load can recreate the resident Runtime session, so any renderer-side MCP
  // acknowledgement for the previous resident instance is stale.
  invalidateAgentKnowledgeSourceSync(sessionId);
  // Share the full attachment across callers. Recovery can join an ordinary
  // load after IPC dispatch and still needs the resident turn identity.
  const recover = async (replayCursor?: string, residentId?: string) => {
    requireRuntimeGeneration(generation);
    const result = await invoke<SessionAttachment>("agent_recover_session", {
      sessionId, cwd, ...(replayCursor ? { cursor: replayCursor } : {}), ...(forSend ? { forSend } : {}),
      ...(residentId ? { residentSessionId: residentId } : {}),
    });
    requireRuntimeGeneration(generation);
    return result;
  };
  const result = await recover(cursor, cursor ? residentSessionId : undefined);
  if (cursor && result.cursorRejected) {
    // A rewind or missing record can invalidate an otherwise complete cache.
    // Rebuild the projection only if no new local turn claimed it meanwhile.
    const latest = useSessionStore.getState().transcripts[sessionId];
    const live = latest?.messages.find(message => message.id === latest.streamingMessageId);
    if (!latest?.control && !latest?.pendingSendNowPromptId && (!live || live.replayed)) {
      useSessionStore.getState().dropSessionCache(sessionId, { preservePlanInteractions: true });
      useSubagentStore.getState().clearSession(sessionId);
      return recover();
    }
  }
  return result;
}

/** A discovered working directory (EchoAgent has run sessions in it). */
export interface WorkspaceInfo {
  /** Absolute path of the working directory. */
  cwd: string;
  /** Number of sessions recorded under this cwd. */
  sessionCount: number;
  /** Title of the most recent session under this cwd (optional, for display). */
  lastTitle?: string;
}

export async function agentListSessionHistory(cursor?: string, refresh?: boolean): Promise<SessionHistoryPage> {
  return invoke<SessionHistoryPage>("agent_list_session_history", { cursor, refresh });
}

export async function agentFindSessionSummary(sessionId: string): Promise<SessionSummary | null> {
  return invoke<SessionSummary | null>("agent_find_session_summary", { sessionId });
}

export async function agentFindSessionSummaries(sessionIds: string[]): Promise<SessionSummary[]> {
  return invoke<SessionSummary[]>("agent_find_session_summaries", { sessionIds });
}

/** List working directories for the Composer's picker. */
export async function agentListWorkspaces(): Promise<WorkspaceInfo[]> {
  return invoke<WorkspaceInfo[]>("agent_list_workspaces");
}

/** Pick files in a native dialog and grant only those exact canonical files. */
export async function filesystemPickFiles(options?: {
  title?: string;
  extensions?: string[];
  multiple?: boolean;
  maxFiles?: number;
}): Promise<string[]> {
  return invoke<string[]>("filesystem_pick_files", {
    title: options?.title ?? null,
    extensions: options?.extensions ?? null,
    multiple: options?.multiple ?? null,
    maxFiles: options?.maxFiles ?? null,
  });
}

export interface AttachmentFileStat {
  inputPath: string;
  /** Canonical path returned by the native capability boundary. */
  path: string;
  sizeBytes: number;
}

export interface AttachmentStatsResult {
  files: AttachmentFileStat[];
  rejected: Array<{ path: string; reason: string }>;
}

/**
 * Validate picker/drop paths and return their real on-disk sizes before the
 * Composer reports that they were added. Paths must already have been granted
 * by a native picker, native drag event, workspace, or the managed paste store.
 */
export async function filesystemAttachmentStats(
  paths: string[],
): Promise<AttachmentStatsResult> {
  return invoke<AttachmentStatsResult>("filesystem_attachment_stats", { paths });
}

/**
 * Switch the model used by an existing session (EchoAgent's `session/set_model`).
 * May reject with `MODEL_SWITCH_INCOMPATIBLE_AGENT` if the session has turns
 * and the new model requires a different agent harness — surface that error
 * to the user (suggest starting a new session).
 */
export async function agentSetModel(sessionId: string, modelId: string): Promise<void> {
  await invoke<void>("agent_set_model", { sessionId, modelId });
}

export interface AgentKnowledgeSourcesResult {
  personalSelected: boolean;
  organizationSelected: boolean;
  personalAttached: boolean;
  organizationAttached: boolean;
}

export const KNOWLEDGE_MCP_SERVER_NAME = "echoagent_organization_memory";

export interface McpServerStatusEvent {
  sessionId: string;
  name: string;
  source: "local" | "managed" | string;
  status: "ready" | "initializing" | "unavailable" | "needsauth" | string;
  reason:
    | "transport_closed"
    | "handshake_failed"
    | "config_added"
    | "config_removed"
    | "config_changed"
    | "disabled"
    | "auth_expired"
    | "initialized"
    | "restart_succeeded"
    | "restart_failed"
    | "managed_token_refreshed"
    | string;
  detail?: string;
  tools?: unknown;
}

interface AppliedKnowledgeSources {
  key: string;
  result: AgentKnowledgeSourcesResult;
}

const appliedKnowledgeSources = new Map<string, AppliedKnowledgeSources>();

function knowledgeSourcesKey(sources: KnowledgeSource[]): string {
  return `${sources.includes("personal") ? "1" : "0"}:${sources.includes("organization") ? "1" : "0"}`;
}

function knowledgeConfigurationKey(sources: KnowledgeSource[], organizationScopeIds: string[]): string {
  const organizationIdentity = sources.includes("organization")
    ? [useOrgSessionStore.getState().boundaryRevision, organizationKnowledgeAvailability().identity]
    : "local-only";
  return `${knowledgeSourcesKey(sources)}:${organizationIdentity}:${[...organizationScopeIds].sort().join(",")}`;
}

async function organizationSelectionError(sessionId: string, organizationScopeIds: string[]): Promise<string | undefined> {
  const availability = organizationKnowledgeAvailability();
  if (!availability.available) return availability.reason;

  const allowedScopeIds = new Set(
    useOrgSessionStore.getState().session?.bootstrap?.scopes.map((scope) => scope.id) ?? [],
  );
  if (organizationScopeIds.some((scopeId) => !allowedScopeIds.has(scopeId))) {
    // A project created since bootstrap has a new scope. Only a native-owned
    // session binding with freshly checked membership may authorize that exact
    // scope; the renderer cannot add arbitrary scopes to its cached bootstrap.
    const initial = useOrgSessionStore.getState();
    try {
      const scope = await invoke<string | null>("org_project_session_scope", {
        sessionId,
        expectedGeneration: initial.session?.accountGeneration,
      });
      if (useOrgSessionStore.getState().boundaryRevision !== initial.boundaryRevision) {
        return "组织账号或权限已改变，请重新打开项目后操作";
      }
      if (scope && organizationScopeIds.length === 1 && organizationScopeIds[0] === scope) return undefined;
    } catch {
      // Missing bindings, revoked memberships and failed checks remain blocked.
    }
    return "原组织知识范围已失效，请重新选择知识范围";
  }
  return undefined;
}

/** Invalidate MCP reconciliation acknowledgements after a Runtime/session lifecycle boundary. */
export function invalidateAgentKnowledgeSourceSync(sessionId?: string): boolean {
  if (sessionId) return appliedKnowledgeSources.delete(sessionId);
  const hadEntries = appliedKnowledgeSources.size > 0;
  appliedKnowledgeSources.clear();
  return hadEntries;
}

/** Make the Runtime's MCP catalog match the task-owned source selection. */
export async function agentSetKnowledgeSources(
  sessionId: string,
  sources: KnowledgeSource[],
  organizationScopeIds: string[] = [],
): Promise<AgentKnowledgeSourcesResult> {
  const generation = runtimeGeneration;
  const personal = sources.includes("personal");
  const organization = sources.includes("organization");
  const configurationKey = knowledgeConfigurationKey(sources, organizationScopeIds);
  const expectedGeneration = useOrgSessionStore.getState().session?.accountGeneration;
  const requireCurrentBoundary = () => {
    requireRuntimeGeneration(generation);
    if (configurationKey !== knowledgeConfigurationKey(sources, organizationScopeIds)) {
      throw new Error("组织账号或权限已改变，请重新选择知识来源后重试");
    }
  };
  const organizationError = organization
    ? await organizationSelectionError(sessionId, organizationScopeIds)
    : undefined;
  requireCurrentBoundary();
  if (organizationError) {
    invalidateAgentKnowledgeSourceSync(sessionId);
    throw new Error(`组织知识库不可用：${organizationError}`);
  }
  // Any mutation attempt makes the previous acknowledgement unsafe to reuse.
  // A failed native transaction may also report that rollback failed.
  invalidateAgentKnowledgeSourceSync(sessionId);
  const result = await invoke<AgentKnowledgeSourcesResult>("agent_set_knowledge_sources", {
    sessionId,
    personal,
    organization,
    organizationScopeIds: organization ? organizationScopeIds : [],
    ...(organization && { expectedGeneration }),
  });
  requireCurrentBoundary();
  const mismatches = [
    result.personalSelected !== personal ? "个人知识选择状态" : null,
    result.organizationSelected !== organization ? "组织知识选择状态" : null,
    result.personalAttached !== personal ? "个人知识库尚未就绪" : null,
    result.organizationAttached !== organization ? "组织知识库尚未就绪" : null,
  ].filter((label): label is string => Boolean(label));
  if (mismatches.length > 0) {
    throw new Error(`Runtime 未能确认知识来源状态：${mismatches.join("、")}`);
  }
  appliedKnowledgeSources.set(sessionId, {
    key: configurationKey,
    result,
  });
  return result;
}

async function synchronizeKnowledgeSources(
  sessionId: string,
  promptId?: string,
  withdrawn?: () => boolean,
): Promise<KnowledgeSource[]> {
  const generation = runtimeGeneration;
  const store = useKnowledgeStore.getState();
  const sources = store.bindSessionSources(sessionId);
  const organizationScopeIds = organizationScopeIdsForSession(sessionId);
  const key = knowledgeConfigurationKey(sources, organizationScopeIds);
  const organizationPrerequisiteError = sources.includes("organization")
    ? await organizationSelectionError(sessionId, organizationScopeIds)
    : undefined;
  if (withdrawn?.()) return sources;
  requireRuntimeGeneration(generation);
  let result = !organizationPrerequisiteError && appliedKnowledgeSources.get(sessionId)?.key === key
    ? appliedKnowledgeSources.get(sessionId)?.result
    : undefined;
  let synchronizationError = organizationPrerequisiteError;
  if (!result && !synchronizationError) {
    try {
      result = await agentSetKnowledgeSources(sessionId, sources, organizationScopeIds);
    } catch (error) {
      synchronizationError = String(error).replace(/^Error:\s*/, "");
      console.warn("[EchoAgent] Knowledge source synchronization failed:", error);
    }
  }
  if (withdrawn?.()) return sources;
  requireRuntimeGeneration(generation);
  const unavailableLabels = [
    sources.includes("personal") && !result?.personalAttached ? "个人知识库" : null,
    sources.includes("organization") && !result?.organizationAttached ? "组织知识库" : null,
  ].filter((label): label is string => Boolean(label));
  const attachmentError = synchronizationError
    ?? (unavailableLabels.length > 0
      ? `${unavailableLabels.join("、")}尚未就绪`
      : undefined);

  if (attachmentError) {
    // Never silently broaden or narrow a user-selected knowledge boundary. A
    // failed detach may leave the previous tools resident, while a failed
    // attach would produce an ungrounded answer that looks knowledge-backed.
    invalidateAgentKnowledgeSourceSync(sessionId);
  }
  store.beginTurnTrace(
    sessionId,
    promptId,
    sources,
    sources.includes("organization")
      ? !attachmentError && result?.organizationAttached
        ? { state: "available" }
        : {
            state: "unavailable",
            message: `组织知识库不可用：${attachmentError ?? "服务尚未就绪"}`,
          }
      : undefined,
  );
  if (attachmentError) {
    if (sources.includes("personal")) {
      store.setRetrieval(sessionId, {
        state: "error",
        message: `知识工具连接失败：${attachmentError}`,
      }, promptId);
    }
    const guidance = organizationPrerequisiteError
      ? "请在组织工作台恢复登录或权限，并重新选择有效范围后再试"
      : "请重试；若持续失败，请完全退出后重启应用";
    throw new Error(
      `知识来源尚未就绪，本次消息未发送：${attachmentError}。${guidance}。`,
    );
  }
  return sources;
}

/** Validate all selected Runtime knowledge integrations before a destructive
 * conversation replacement. The subsequent send reuses this acknowledgement. */
export async function agentPrepareSend(sessionId: string, cwd: string): Promise<void> {
  const generation = runtimeGeneration;
  await synchronizeKnowledgeSources(sessionId);
  requireRuntimeGeneration(generation);
  const workspace = await agentSessionWorkspaceStatus(sessionId, cwd);
  requireRuntimeGeneration(generation);
  if (workspace?.status !== "ready" || workspace.loaded !== true) {
    throw new Error(workspace?.message || "请先恢复本任务的工作目录并重新加载会话，原回复已保留");
  }
}

export interface AssistantDocumentReading {
  modelId: string;
  revision: string;
  mode: "auto" | "text" | "layout";
}

export interface AgentTurnOptions {
  /** Renderer-only. Only the manual handoff can opt in, independent of the task title. */
  projectExecution?: { assertCurrent: () => void; onSubmitted: () => void; command?: "/read-all" };
  expectedRecipient?: QueueRecipient;
  documentReading?: AssistantDocumentReading;
  /** Only Send Now may replace an outstanding native submission. */
  previousPromptId?: string;
  mode?: "ask" | "plan" | "agent";
  continuationOf?: string;
  expectedGoalId?: string;
  editTarget?: ConversationEditTarget;
  replyQuotes?: ReplyQuote[];
}

/** Knowledge preparation may await native checkpoints, retrieval and disk I/O.
 * An organization turn must keep the identity admitted before those awaits. */
function guardKnowledgeSend(sessionId: string, promptId?: string): () => void {
  const sources = useKnowledgeStore.getState().bindSessionSources(sessionId);
  const boundary = sources.includes("organization") ? useOrgSessionStore.getState().boundaryRevision : undefined;
  return () => {
    if (boundary === undefined || boundary === useOrgSessionStore.getState().boundaryRevision) return;
    invalidateAgentKnowledgeSourceSync(sessionId);
    const message = "组织账号或权限已改变，本次消息尚未发送，请核对知识来源后重试";
    useKnowledgeStore.getState().beginTurnTrace(sessionId, promptId, sources, { state: "unavailable", message });
    throw new Error(message);
  };
}

/** Send a user prompt; streamed updates arrive via the events below. */
export function agentSend(
  sessionId: string,
  text: string,
  attachments: string[] = [],
  displayText: string = text,
  promptId?: string,
  options?: AgentTurnOptions,
): Promise<void> {
  return sendAgentPrompt({ sessionId, text, attachments, displayText, promptId, options, sendNow: false });
}

/** Atomically cancel the active turn and submit its replacement. */
export function agentSendNow(
  sessionId: string,
  text: string,
  attachments: string[] = [],
  displayText: string = text,
  promptId?: string,
  options?: AgentTurnOptions,
): Promise<void> {
  return sendAgentPrompt({ sessionId, text, attachments, displayText, promptId, options, sendNow: true });
}

interface PromptSubmission {
  phase: "preparing" | "posted" | "withdrawn";
  text: string;
  displayText: string;
  attachments: string[];
  options?: AgentTurnOptions;
}

const pendingPromptSubmissions = new Map<string, PromptSubmission>();

/** Transfer only an unsent prompt. Once posted, the native admission fence owns cancellation. */
export function supersedePromptSubmission(sessionId: string, promptId: string) {
  const submission = pendingPromptSubmissions.get(`${sessionId}\0${promptId}`);
  if (submission?.phase === "posted") return { phase: "posted" as const, promptId };
  if (submission?.phase !== "preparing") return;
  submission.phase = "withdrawn";
  const { text, displayText, attachments, options } = submission;
  return { phase: "withdrawn" as const, text, displayText, attachments, options };
}

async function sendAgentPrompt({ sessionId, text, attachments, displayText, promptId, options, sendNow }: {
  sessionId: string;
  text: string;
  attachments: string[];
  displayText: string;
  promptId?: string;
  options?: AgentTurnOptions;
  sendNow: boolean;
}): Promise<void> {
  const generation = runtimeGeneration;
  const key = promptId ? `${sessionId}\0${promptId}` : undefined;
  const submission: PromptSubmission = { phase: "preparing", text, displayText, attachments, options };
  if (key && pendingPromptSubmissions.has(key)) throw new Error("该消息正在处理，请等待当前发送结束");
  if (key) pendingPromptSubmissions.set(key, submission);
  const withdrawn = () => submission.phase === "withdrawn";
  try {
    const assertKnowledgeBoundary = guardKnowledgeSend(sessionId, promptId);
    const privateLookup = options?.documentReading || await isPrivateMemoryLookup(displayText);
    if (withdrawn()) return;
    requireRuntimeGeneration(generation);
    if (!privateLookup) assertKnowledgeBoundary();
    let promptText = text;
    if (privateLookup) {
      useKnowledgeStore.getState().beginTurnTrace(sessionId, promptId, []);
    } else {
      await synchronizeKnowledgeSources(sessionId, promptId, withdrawn);
      if (withdrawn()) return;
      requireRuntimeGeneration(generation);
      assertKnowledgeBoundary();
      ({ promptText } = await preparePromptWithPersonalKnowledge(sessionId, text, displayText, promptId, withdrawn));
      if (withdrawn()) return;
      requireRuntimeGeneration(generation);
      assertKnowledgeBoundary();
      await persistKnowledgeTrace(sessionId, promptId);
      if (withdrawn()) return;
      requireRuntimeGeneration(generation);
      assertKnowledgeBoundary();
    }
    const recipient = options?.expectedRecipient;
    if (recipient && !recipientMatches(sessionId, recipient)) throw new Error(QUEUE_RECIPIENT_CHANGED);
    // Knowledge preparation can outlive an automatic grant or a local binding.
    // Keep the last check and native dispatch in one synchronous turn.
    const projectExecution = options?.projectExecution;
    const command = projectExecution ? projectExecution.command : displayText.trim().split(/\s+/, 1)[0];
    projectExecution?.assertCurrent();
    submission.phase = "posted";
    const dispatch = invoke<void>("agent_send", {
      sessionId,
      text: promptText,
      attachments,
      displayText,
      ...(command === "/read-all" || command === "/json" ? { promptCommand: command } : {}),
      promptId: promptId ?? null,
      sendNow,
      ...(sendNow && options?.previousPromptId
        && pendingPromptSubmissions.get(`${sessionId}\0${options.previousPromptId}`)?.phase === "posted"
        ? { previousPromptId: options.previousPromptId } : {}),
      ...replyQuotePayload(options?.replyQuotes),
      ...(recipient ? { expectedRecipient: { modelId: recipient.modelId, authority: recipient.authority } } : {}),
      ...(options?.documentReading ? { documentReading: options.documentReading } : {}),
      ...(options?.mode ? { mode: options.mode } : {}),
      ...(options?.continuationOf ? { continuationOf: options.continuationOf } : {}),
      ...(options?.expectedGoalId ? { expectedGoalId: options.expectedGoalId } : {}),
      ...(options?.editTarget ? { editTarget: {
        sourcePromptIndex: options.editTarget.targetPromptIndex,
        sourcePromptId: options.editTarget.sourcePromptId,
      } } : {}),
    });
    projectExecution?.onSubmitted();
    await dispatch;
  } catch (error) {
    if (!withdrawn()) throw error;
  } finally {
    if (key) pendingPromptSubmissions.delete(key);
  }
}

export async function agentCancel(
  sessionId: string,
  cancelAction: "pause" | "stop" = "stop",
  promptId?: string,
  previousPromptId?: string,
): Promise<void> {
  const promptSubmission = (id?: string) => id ? pendingPromptSubmissions.get(`${sessionId}\0${id}`) : undefined;
  let submission = promptSubmission(promptId);
  const previous = previousPromptId === promptId ? undefined : promptSubmission(previousPromptId);
  if (previous && previous.phase !== "posted") {
    previous.phase = "withdrawn";
    previousPromptId = undefined;
  }
  let acceptEndedPrompt = false;
  if (submission && submission.phase !== "posted") {
    submission.phase = "withdrawn";
    if (!previousPromptId || previousPromptId === promptId) return;
    promptId = previousPromptId;
    submission = previous;
    previousPromptId = undefined;
    acceptEndedPrompt = true;
  }
  await invoke<void>("agent_cancel", {
    sessionId,
    cancelAction,
    promptId: promptId ?? null,
    ...(submission ? { preparingPrompt: true } : {}),
    ...(previousPromptId ? { previousPromptId, ...(previous ? { previousPromptPosted: true } : {}) } : {}),
    ...(acceptEndedPrompt ? { acceptEndedPrompt: true } : {}),
  });
}

/** Cleanly shut down the agent so `agentInit` can be called again to restart. */
export async function agentShutdown(): Promise<void> {
  invalidateAgentRuntime();
  await invoke<void>("agent_shutdown");
}

/**
 * Rename a session via EchoAgent's `echo.agent/session/rename` extension method. EchoAgent
 * writes `generated_title` + `title_is_manual=true` to summary.json and
 * broadcasts `SessionSummaryGenerated`, which we also pick up via the
 * `agent://summary` event — so callers don't strictly need to optimistically
 * update the title, but doing so avoids a flicker while the event round-trips.
 *
 * `cwd` is optional but narrows EchoAgent's on-disk session lookup.
 */
export async function agentRenameSession(
  sessionId: string,
  title: string,
  cwd?: string,
): Promise<void> {
  await invoke<void>("agent_rename_session", { sessionId, title, cwd: cwd ?? null });
}

/**
 * Delete a session's persisted history via EchoAgent's `echo.agent/session/delete`.
 * Removes the on-disk session directory; the caller should drop the sidebar
 * entry on success.
 */
export interface SessionDeleteResult {
  memorySummariesDeleted: number;
  memoryCleanupWarning?: string | null;
}

export async function agentDeleteSession(
  sessionId: string,
  cwd?: string,
): Promise<SessionDeleteResult> {
  const result = await invoke<SessionDeleteResult>("agent_delete_session", {
    sessionId,
    cwd: cwd ?? null,
  });
  const replaying = agentSessionLoadInFlight(sessionId);
  sessionLoads.delete(sessionId);
  if (replaying) useSessionStore.getState().finishHistoryReplay(sessionId);
  invalidateKnowledgeTraceLoad(sessionId);
  invalidateAgentKnowledgeSourceSync(sessionId);
  useKnowledgeStore.getState().forgetSession(sessionId);
  return result;
}

/**
 * Pin/unpin a session. EchoAgent's Summary has no pinned field, so this is
 * EchoAgent-only state stored in `~/.echo-agent/echoagent-state.json`. Returns the
 * new pinned value.
 */
export async function agentSetSessionPinned(
  sessionId: string,
  pinned: boolean,
): Promise<boolean> {
  return invoke<boolean>("agent_set_session_pinned", { sessionId, pinned });
}

/**
 * Archive/unarchive a session. EchoAgent's Summary has no archived field, so this
 * is EchoAgent-only state stored in `~/.echo-agent/echoagent-state.json`. Archived
 * sessions are hidden from the sidebar list. Returns the new archived value.
 */
export async function agentSetSessionArchived(
  sessionId: string,
  archived: boolean,
): Promise<boolean> {
  return invoke<boolean>("agent_set_session_archived", { sessionId, archived });
}

// ---------- context usage (echo.agent/session/info + echo.agent/session/usage) ----------

/**
 * Fetch the session's context-window snapshot (`echo.agent/session/info`) for the
 * composer's context-usage pill/popover. Rejects when the session isn't live
 * in the agent (e.g. an old session never loaded this launch) — callers
 * should treat that as "no data" and hide the pill.
 */
export interface PromptSuggestionResponse {
  suggestion: string | null;
  generation: number;
}

/** Read-only prediction: this command never submits a user message. */
export async function agentSuggestPrompt(sessionId: string, generation: number, model?: string): Promise<PromptSuggestionResponse> {
  return invoke<PromptSuggestionResponse>("agent_suggest_prompt", { sessionId, generation, model: model ?? null });
}

export async function agentSessionInfo(sessionId: string): Promise<SessionInfoResponse> {
  return invoke<SessionInfoResponse>("agent_session_info", { sessionId });
}

/**
 * Fetch the session's cumulative token usage (`echo.agent/session/usage`) — the
 * response wraps `PromptUsage` totals; we return the inner `usage` object.
 * Used by the context-usage popover for the average cache hit rate.
 */
export async function agentSessionUsage(sessionId: string): Promise<SessionUsage> {
  const resp = await invoke<{ usage: SessionUsage }>("agent_session_usage", { sessionId });
  return resp.usage;
}

export async function agentResolvePermission(
  requestId: string,
  outcome: { optionId?: string; cancelled?: boolean }
): Promise<boolean> {
  return invoke<boolean>("agent_resolve_permission", {
    requestId,
    optionId: outcome.optionId ?? null,
    cancelled: outcome.cancelled ?? false,
  });
}

export async function agentResolveQuestion(
  requestId: string,
  outcome: {
    /** Keyed by question text. Values are option labels (or string arrays for multi-select). */
    answers?: Record<string, string | string[]>;
    /** Per-question notes/preview, keyed by question text. Freeform uses notes. */
    annotations?: Record<string, { preview?: string; notes?: string }>;
    /** Exact AskUserQuestionExtResponse outcome. */
    outcome?: "accepted" | "cancelled" | "chat_about_this" | "skip_interview";
    /** Plan-mode partial answers (one display string per question). */
    partialAnswers?: Record<string, string>;
    cancelled?: boolean;
  }
): Promise<boolean> {
  return invoke<boolean>("agent_resolve_question", {
    requestId,
    answers: outcome.answers ?? null,
    annotations: outcome.annotations ?? null,
    partialAnswers: outcome.partialAnswers ?? null,
    outcome: outcome.outcome ?? null,
    cancelled: outcome.cancelled ?? false,
  });
}

export type PlanApprovalOutcome = "approved" | "cancelled" | "abandoned";

/** Resolve the exact parked exit-plan request; true is the only successful ACK. */
export async function agentResolvePlanApproval(
  requestId: string,
  outcome: PlanApprovalOutcome,
  feedback?: string,
): Promise<boolean> {
  return invoke<boolean>("agent_resolve_plan_approval", {
    requestId,
    outcome,
    feedback: feedback ?? null,
  });
}

// ---------- provider config (BYOK) ----------

export type ProviderKind =
  | "anthropic"
  | "openai"
  | "minimax"
  | "deepseek"
  | "qwen"
  | "custom"
  | "custom_anthropic";

/** API wire protocol. Mirrors EchoAgent's ApiBackend enum (snake_case). */
export type ApiBackend = "chat_completions" | "responses" | "messages";

/** HTTP auth header style. Mirrors EchoAgent's AuthScheme enum (snake_case). */
export type AuthScheme = "bearer" | "x_api_key";
export type ProviderSource = "personal" | "organization" | "legacy";

/**
 * One connection/auth profile — written to `[model_providers.<id>]`. A single
 * provider holds one api_key / base_url shared by every model that references
 * it via `providerId`.
 */
export interface ModelProviderEntry {
  /** Stable id derived from providerKind (e.g. "openai", "custom-2"). */
  id: string;
  providerKind: ProviderKind;
  label?: string;
  /** Masked "••••" when read back; the real secret when saving. */
  apiKey?: string;
  baseUrl?: string;
  /** Explicit approval to send a personal connection over plaintext HTTP. */
  allowInsecureHttp?: boolean;
  apiBackend?: ApiBackend;
  authScheme?: AuthScheme;
  /** Max context window in tokens, shared by all referencing models. */
  contextWindow?: number;
  source?: ProviderSource;
  managed?: boolean;
  credentialConfigured?: boolean;
  syncedAt?: number;
  organizationProvider?: string;
}

/**
 * One model catalog entry — written to `[model.<modelId>]` with a
 * `model_provider = "<providerId>"` reference. Carries only model-specific
 * fields; connection config lives on the provider.
 */
export interface ModelEntry {
  /** Stable local catalog key used by sessions and selectors. */
  modelId: string;
  /** Exact upstream model slug sent in requests. */
  remoteModelId?: string;
  /** References a ModelProviderEntry.id. */
  providerId: string;
  /** Human-readable display name (EchoAgent's `name` field). */
  name?: string;
  /** Per-model context-window override (wins over the provider's value). */
  contextWindow?: number;
  /** Per-model maximum response length, stored as max_completion_tokens. */
  maxOutputTokens?: number;
  /** Explicitly remove a saved maximum response length; omitted values keep it. */
  clearMaxOutputTokens?: boolean;
  /** Model-specific declarations to update. Omitted capabilities retain their existing configuration. */
  capabilityOverrides?: ModelCapabilities;
  managed?: boolean;
}

export type ModelReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelCapabilities {
  tools?: boolean;
  images?: boolean;
  reasoning?: boolean;
  reasoningEffort?: ModelReasoningEffort;
  reasoningEfforts?: ModelReasoningEffort[];
  clearReasoningEffort?: boolean;
}

/** Result of providers_list: every provider + every model, joined by providerId. */
export interface ProviderListModel {
  providers: ModelProviderEntry[];
  models: ModelEntry[];
  /** Explicit model or connection declarations keyed by local model ID. */
  modelCapabilities?: Record<string, ModelCapabilities>;
  providerCapabilities?: Record<string, ModelCapabilities>;
}

/**
 * Convenience: flatten the joined list back into per-model option rows for
 * pickers that only need { id, label }. Each model is joined with its
 * provider so consumers keep using a flat array.
 */
export interface ModelOptionRow {
  id: string;
  label: string;
  remoteModelId?: string;
  providerKind: ProviderKind;
  providerId: string;
  providerLabel?: string;
  source?: ProviderSource;
  insecureHttp?: boolean;
}

/**
 * Restrict model options to the Runtime's effective catalog.
 *
 * `config.toml`'s `[models]` filters (`allowed_models`, `hidden_models`,
 * `disabled_models`) are applied inside the Runtime, so a model configured on
 * disk may legitimately not be selectable. The backend refuses those on send,
 * so offering them in the picker would produce an avoidable error.
 *
 * An empty `runtimeModels` means the catalog has not been read yet (init in
 * flight); the disk list is returned unchanged so the picker does not blank out.
 */
export function filterModelsByRuntimeCatalog(
  options: ModelOptionRow[],
  runtimeModels: string[],
  modelPolicyRestricted = false,
): ModelOptionRow[] {
  // Upstream-branded ids never belong in the picker, including on the
  // mismatch fallback below — they come from the embedded Runtime's bundled
  // catalog, not from a connection the user configured, so selecting one
  // cannot succeed. See `model-branding`.
  const selectable = options.filter((option) => !isUpstreamBrandedModelId(option.id) && !isRemovedModelId(option.id));
  if (!modelPolicyRestricted && runtimeModels.length === 0) return selectable;
  const catalog = new Set(runtimeModels);
  const allowed = selectable.filter((option) => catalog.has(option.id));
  // Never hand back an empty picker on an unexpected id mismatch — a visible
  // list that errors on send beats a list with nothing in it.
  return modelPolicyRestricted || allowed.length > 0 ? allowed : selectable;
}

/** Flatten a ProviderListModel into per-model rows (id + label + provider). */
export function flattenModels(list: ProviderListModel): ModelOptionRow[] {
  const available = withoutRemovedModels(list);
  return available.models.map((m) => {
    const provider = available.providers.find((p) => p.id === m.providerId);
    return {
      id: m.modelId,
      label: modelDisplayName({ id: m.modelId, label: m.name, remoteModelId: m.remoteModelId }),
      remoteModelId: m.remoteModelId ?? m.modelId,
      providerKind: (provider?.providerKind ?? "custom") as ProviderKind,
      providerId: m.providerId,
      providerLabel: provider?.label || m.providerId,
      source: provider?.source,
      insecureHttp: provider?.baseUrl?.toLowerCase().startsWith("http://") ?? false,
    };
  });
}

export async function providersList(): Promise<ProviderListModel> {
  return withoutRemovedModels(await invoke<ProviderListModel>("providers_list"));
}

export async function providersSaveProvider(provider: ModelProviderEntry): Promise<void> {
  await invoke<void>("providers_save_provider", { provider });
}

export interface SaveConnectionResult {
  providerId: string;
  modelIds: string[];
}

export async function providersSaveConnection(
  provider: ModelProviderEntry,
  models: ModelEntry[],
  replaceModels = false,
): Promise<SaveConnectionResult> {
  return invoke<SaveConnectionResult>("providers_save_connection", {
    provider,
    models,
    replaceModels,
  });
}

export async function providersSaveModel(model: ModelEntry): Promise<string> {
  return invoke<string>("providers_save_model", { model });
}

export async function providersDeleteProvider(id: string, onlyIfEmpty = false): Promise<void> {
  await invoke<void>("providers_delete_provider", { id, onlyIfEmpty });
}

export async function providersDeleteModel(modelId: string): Promise<void> {
  await invoke<void>("providers_delete_model", { modelId });
}

/** One model entry returned by a provider's GET /models endpoint. */
export interface FetchedModel {
  id: string;
  ownedBy?: string;
}

/**
 * Fetch the list of available models from a provider's `/models` endpoint.
 * Works for any OpenAI-compatible endpoint and for Anthropic. The `apiKey` is
 * used only for this request — it is never persisted. Pass `baseUrl` to
 * override the provider's preset (required for `custom`).
 */
export async function providersFetchModels(
  providerKind: ProviderKind,
  apiKey: string,
  baseUrl?: string,
): Promise<FetchedModel[]> {
  return invoke<FetchedModel[]>("providers_fetch_models", {
    providerKind,
    apiKey,
    baseUrl: baseUrl ?? null,
  });
}

/** Discover models using the provider's native-side stored secret. */
export async function providersFetchModelsForProvider(providerId: string): Promise<FetchedModel[]> {
  return invoke<FetchedModel[]>("providers_fetch_models_for_provider", { providerId });
}

/** Test an unsaved draft; native code reuses the stored key when editing. */
export async function providersTestConnection(
  provider: ModelProviderEntry,
): Promise<FetchedModel[]> {
  return invoke<FetchedModel[]>("providers_test_connection", { provider });
}

/** Send a minimal real inference request for a concrete model id. */
export async function providersTestModelConnection(
  provider: ModelProviderEntry,
  modelId: string,
): Promise<void> {
  await invoke<void>("providers_test_model_connection", { provider, modelId });
}

/** Test the saved connection of a canonical catalog model. */
export async function providersTestSavedModelConnection(modelId: string): Promise<void> {
  await invoke<void>("providers_test_saved_model_connection", { modelId });
}

export interface DocumentCapabilities {
  planner: boolean;
  directVision: boolean;
  revision: string;
  recipient: string;
  source: "gateway" | "local";
  status: "unknown" | "verified" | "unsupported" | "temporary";
  checkedAt?: number | null;
  maxImages: number;
  scopedPdf: boolean;
}

export function documentCapabilities(modelId: string) {
  return invoke<DocumentCapabilities>("document_capabilities", { modelId });
}

export function probeDocumentModel(modelId: string, revision: string) {
  return invoke<DocumentCapabilities>("probe_document_model", { modelId, revision });
}

// ---------- skills (echo.agent/skills/*) ----------

/** List all skills EchoAgent has discovered (user / project / bundled scopes). */
export async function skillsList(cwd?: string, includeBuiltinCatalog = false): Promise<SkillInfo[]> {
  return invoke<SkillInfo[]>("skills_list", { cwd: cwd ?? null, ...(includeBuiltinCatalog && { includeBuiltinCatalog }) });
}

export async function skillsPreview(name: string, cwd?: string, desktopBuiltin = false): Promise<string> {
  return invoke<string>("skills_preview", { name, cwd: cwd ?? null, ...(desktopBuiltin && { desktopBuiltin }) });
}

export function setBuiltinInstalled(kind: "skill" | "expert", name: string, installed: boolean): Promise<void> {
  return invoke("desktop_builtin_set_installed", { kind, name, installed });
}

export function refineDictation(transcript: string, modelId?: string): Promise<string | null> {
  return invoke("refine_dictation", { transcript, modelId: modelId ?? null });
}

export async function enhancePrompt(draft: string, modelId: string | undefined, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return null;
  const requestId = crypto.randomUUID();
  let ready = false;
  const cancel = () => {
    if (ready) void invoke("cancel_prompt_enhancement", { requestId }).catch(() => {});
  };
  const onReady = new Channel<null>(() => {
    ready = true;
    if (signal.aborted) cancel();
  });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await invoke("enhance_prompt", { requestId, draft, modelId: modelId ?? null, onReady });
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** Add a skill path (directory or file) to `[skills].paths` and rescan. */
export async function skillsAdd(path: string, cwd?: string): Promise<void> {
  await invoke<void>("skills_add", { path, cwd: cwd ?? null });
}

/** Remove a skill path from `[skills].paths`. */
export async function skillsRemove(path: string, cwd?: string): Promise<void> {
  await invoke<void>("skills_remove", { path, cwd: cwd ?? null });
}

/** Enable or disable a skill by name (writes `[skills] disabled`). */
export async function skillsToggle(name: string, enabled: boolean, cwd?: string): Promise<void> {
  await invoke<void>("skills_toggle", { name, enabled, cwd: cwd ?? null });
}

/** Validate a folder, Markdown file, or ZIP without installing it. */
export async function skillsInspectPackage(path: string): Promise<SkillPackageInspection> {
  return invoke<SkillPackageInspection>("skills_inspect_package", { path });
}

/** Discover and inspect every independent Skill in a folder, Markdown file, or ZIP. */
export async function skillsInspectPackages(path: string): Promise<SkillPackageInspectionOutcome[]> {
  return invoke<SkillPackageInspectionOutcome[]>("skills_inspect_packages", { path });
}

/** Safely copy and atomically install/update a package under ~/.echo-agent/skills. */
export async function skillsInstallPackage(
  path: string,
  expectedSourceHash: string,
  approveHighRisk = false,
  packageRoot?: string,
): Promise<SkillInstallResult> {
  return invoke<SkillInstallResult>("skills_install_package", {
    path,
    expectedSourceHash,
    approveHighRisk,
    packageRoot: packageRoot ?? null,
  });
}

/** Remove an EchoAgent-managed package. External/project skills are never deleted. */
export async function skillsUninstallPackage(path: string): Promise<void> {
  await invoke<void>("skills_uninstall_package", { path });
}

// ---------- connectors / MCP (echo.agent/mcp/*) ----------

/** List configured MCP servers. Pass the live sessionId to enrich entries
 *  with session state (EchoAgent's list accepts it optionally). */
export async function mcpList(sessionId?: string, refresh = false): Promise<McpServerEntry[]> {
  return invoke<McpServerEntry[]>("mcp_list", { sessionId: sessionId ?? null, refresh });
}

/** Add or update an MCP server. Without a session it is persisted for the next
 *  session; with one it is also hot-applied. */
export async function mcpUpsert(
  sessionId: string | undefined,
  server: McpUpsertRequest,
): Promise<McpMutationResult> {
  return invoke<McpMutationResult>("mcp_upsert", { sessionId: sessionId ?? null, server });
}

/** Delete an MCP server by name. */
export async function mcpDelete(sessionId: string | undefined, name: string): Promise<McpMutationResult> {
  return invoke<McpMutationResult>("mcp_delete", { sessionId: sessionId ?? null, name });
}

/** Enable or disable an MCP server at runtime. */
export async function mcpToggle(
  sessionId: string | undefined,
  name: string,
  enabled: boolean,
): Promise<McpMutationResult> {
  return invoke<McpMutationResult>("mcp_toggle", { sessionId: sessionId ?? null, name, enabled });
}

/** Complete a Runtime-provided connector setup schema in a live session. */
export async function mcpSetup(
  sessionId: string,
  name: string,
  values: Record<string, string>,
): Promise<void> {
  await invoke<void>("mcp_setup", { sessionId, name, values });
}

/** Enable or disable one MCP tool in the active session. */
export async function mcpToggleTool(
  sessionId: string,
  serverName: string,
  toolName: string,
  enabled: boolean,
): Promise<void> {
  await invoke<void>("mcp_toggle_tool", { sessionId, serverName, toolName, enabled });
}

/** Resolved absolute path of the standalone mcp.json (for the editor header). */
export async function mcpConfigPath(): Promise<string> {
  return invoke<string>("mcp_config_path");
}

/** Read the standalone mcp.json (returns an empty template if missing). */
export async function mcpConfigRead(): Promise<McpConfigFile> {
  return invoke<McpConfigFile>("mcp_config_read");
}

/** Validate + write the standalone mcp.json. When a sessionId is given each
 *  server is also synced live into EchoAgent (its upsert is session-scoped). */
export async function mcpConfigSave(content: string, sessionId?: string): Promise<McpConfigSaveResult> {
  return invoke<McpConfigSaveResult>("mcp_config_save", { content, sessionId: sessionId ?? null });
}

// ---------- MCP OAuth authorization (echo.agent/mcp/auth_*) ----------

/** Kick off EchoAgent's browser OAuth flow for one MCP server. EchoAgent opens the
 *  system browser itself and the call resolves when the flow completes
 *  (status "authenticated" | "failed" | "setup_required"). */
export async function mcpAuthTrigger(
  sessionId: string,
  serverName: string,
): Promise<McpAuthTriggerResult> {
  return invoke<McpAuthTriggerResult>("mcp_auth_trigger", { sessionId, serverName });
}

/** List servers EchoAgent has flagged `needs_auth` for this session. */
export async function mcpAuthStatus(sessionId: string): Promise<McpAuthStatusEntry[]> {
  return invoke<McpAuthStatusEntry[]>("mcp_auth_status", { sessionId });
}

/** Subscribe to Runtime MCP handshake/health changes. */
export function onMcpStatusEvent(
  cb: (payload: McpServerStatusEvent) => void,
): Promise<UnlistenFn> {
  return listen<McpServerStatusEvent>("agent://mcp-status", (event) => cb(event.payload));
}

/** Open a URL in the system browser (scheme-whitelisted backend command). */
export async function openUrl(url: string): Promise<void> {
  await invoke<void>("open_url", { url });
}

/** Load a bounded avatar preview already associated with a saved session. */
export async function expertAvatar(path: string): Promise<string> {
  return invoke<string>("expert_avatar", { path });
}

/** Bind an expert to a session (EchoAgent-only state). */
export async function agentSetSessionExpert(
  sessionId: string,
  expertId: string,
  expertName: string,
  source: string,
  avatarLocal?: string,
  expertPath?: string,
  expectedRaw?: string,
): Promise<boolean> {
  return invoke<boolean>("agent_set_session_expert", { sessionId, expertId, expertName, source, avatarLocal: avatarLocal ?? null, expertPath: expertPath ?? null, expectedRaw: expectedRaw ?? null });
}

/** Remove the expert binding from a session. */
export async function agentClearSessionExpert(sessionId: string): Promise<boolean> {
  return invoke<boolean>("agent_clear_session_expert", { sessionId });
}

// ---------- experts / assistants (~/.echo-agent/agents/*.md) ----------

/** List all agent definitions visible to EchoAgent. */
export async function agentsValidateReferences(cwd: string, references: Array<{ id: string; name: string }>): Promise<void> {
  if (references.length) await invoke("agents_validate_references", { cwd, references });
}

export async function agentsList(cwd?: string, includeBuiltinCatalog = false): Promise<AgentEntry[]> {
  return invoke<AgentEntry[]>("agents_list", { cwd: cwd ?? null, ...(includeBuiltinCatalog && { includeBuiltinCatalog }) });
}

/** Fetch a single agent file's full contents. */
export async function agentsGet(path: string): Promise<string> {
  return invoke<string>("agents_get", { path });
}

/** Save an agent file (create or overwrite) to ~/.echo-agent/agents/<name>.md. */
export async function agentsSave(name: string, raw: string): Promise<AgentEntry> {
  return invoke<AgentEntry>("agents_save", { name, raw });
}

export async function projectAssetsUse(projectId: string, paths: string[], purpose?: "share", expectedRevisions?: Record<string, string>): Promise<string[]> {
  return invoke<string[]>("project_assets_use", { projectId, paths, ...(purpose ? { purpose } : {}), ...(expectedRevisions ? { expectedRevisions } : {}) });
}

/** Update one existing file; rejects stale contents while preserving file identity. */
export async function agentsUpdate(path: string, expectedRaw: string, raw: string): Promise<AgentEntry> {
  return invoke<AgentEntry>("agents_update", { path, expectedRaw, raw });
}

/** Delete an agent file by path. */
export async function agentsDelete(path: string): Promise<void> {
  await invoke<void>("agents_delete", { path });
}

/** Render a starter agent markdown body from name/description/system prompt.
 *  Optional avatar (1-20) and modelTags are written to frontmatter. */
export async function agentsTemplate(
  name: string,
  description: string,
  systemPrompt: string,
  avatar?: number,
  modelTags?: string[],
): Promise<string> {
  return invoke<string>("agents_template", {
    name,
    description,
    systemPrompt,
    avatar: avatar ?? null,
    modelTags: modelTags ?? null,
  });
}

// ---------- permission rules (~/.echo-agent/config.toml [permission]) ----------

/** List the current permission rules (allow/deny/ask) from config.toml. */
export async function permissionList(): Promise<PermissionRule[]> {
  return invoke<PermissionRule[]>("permission_list");
}

/** Replace all permission rules. Writes to config.toml atomically.
 *  NOTE: requires a EchoAgent restart to take effect. */
export async function permissionSave(rules: PermissionRule[]): Promise<void> {
  await invoke<void>("permission_save", { rules });
}

// ---------- task-scoped permission mode ----------

/** Task approval strategy: 请求批准 / 自动判断 / 本任务免审批. Wire values stay canonical. */
export type PermissionMode = "ask" | "auto" | "always-approve";

export interface PermissionModeStatus {
  /** Present for an existing task; absent for the home/new-task capability read. */
  sessionId?: string;
  /** Each task and the new-task default have separate revision histories. */
  modeRevision?: number;
  /** Effective mode the Runtime can honor now. */
  permissionMode: PermissionMode;
  /** Configured or policy-selected mode before Auto is clamped to Ask. */
  configuredPermissionMode: PermissionMode;
  autoModeAvailable: boolean;
  autoModeUnavailableReason?: string;
  alwaysApproveAvailable: boolean;
  alwaysApproveUnavailableReason?: string;
  locked: boolean;
  lockedReason?: string;
  runtimeSyncState: "offline" | "syncing" | "synced" | "failed";
  runtimeAppliedMode?: PermissionMode;
  runtimeSyncError?: string;
}

export interface PermissionModeSetResult extends PermissionModeStatus {
  defaultStatus?: PermissionModeStatus;
  agentRunning: boolean;
  runtimeSynced: boolean;
  resolvedPending: number;
  remainingPending: number;
  resolvedPermissions: PermissionClosedEvent[];
}

/** Read one task's mode, or safe new-task capabilities when no id is supplied. */
export async function permissionModeGet(sessionId?: string): Promise<PermissionModeStatus> {
  return invoke<PermissionModeStatus>("permission_mode_get", { sessionId: sessionId ?? null });
}

export function desktopPermissionModeSet(
  mode: PermissionMode,
  confirmedFullAccess = false,
  expectedRevision?: number,
): Promise<PermissionModeStatus> {
  return invoke("desktop_permission_mode_set", {
    mode, confirmedFullAccess, ...(expectedRevision === undefined ? {} : { expectedRevision }),
  });
}

/** Set one existing task's mode and live-notify only that Runtime session. */
export async function permissionModeSet(
  sessionId: string,
  mode: PermissionMode,
  confirmedFullAccess = false,
  expectedRevision?: number,
): Promise<PermissionModeSetResult> {
  return invoke<PermissionModeSetResult>("permission_mode_set", {
    sessionId, mode, confirmedFullAccess, ...(expectedRevision === undefined ? {} : { expectedRevision }),
  });
}

// ---------- memory (资料库 — Runtime canonical storage) ----------

export interface MemoryConfig {
  enabled: boolean;
  initialInjectionEnabled: boolean;
  saveOnEnd: boolean;
  watcherEnabled: boolean;
  autoFlushEnabled: boolean;
  dreamEnabled: boolean;
  revision?: string;
}

export async function memoryConfigGet(): Promise<MemoryConfig> {
  return invoke<MemoryConfig>("memory_config_get");
}

export async function memoryConfigSave(memory: Partial<MemoryConfig>, expectedRevision?: string): Promise<MemoryConfig> {
  return invoke<MemoryConfig>("memory_config_save", { memory, expectedRevision });
}

/** List memory notes from global + workspace scope. */
export async function memoryList(cwd?: string): Promise<MemoryEntry[]> {
  return invoke<MemoryEntry[]>("memory_list", { cwd: cwd ?? null });
}

export interface PersonalMemoryRecord {
  id: string;
  scope: "global" | "workspace";
  kind: "user" | "feedback" | "project" | "reference" | "task";
  key: string;
  keyIsCustom?: boolean;
  content: string;
  status: "active" | "forgotten" | "completed";
  pinned: boolean;
  origin: "manual" | "automatic";
  confidence: number;
  sources: string[];
  evidence: string;
  createdAt: number;
  updatedAt: number;
  validUntil: number | null;
  revision: number;
}

export type PersonalMemoryInput = Pick<PersonalMemoryRecord, "scope" | "kind" | "key" | "keyIsCustom" | "content" | "pinned" | "validUntil"> & {
  id?: string;
  evidence?: string;
  expectedRevision?: number;
};

export interface PersonalMemorySnapshot {
  records: PersonalMemoryRecord[];
  enabled: boolean;
  workspaceAvailable?: boolean;
  pendingCount: number;
  quarantinedCount?: number;
  autoProcessingEnabled?: boolean;
  extraction: { attemptedAt: number | null; succeededAt: number | null; outcome: string; detail: string; recordsWritten: number };
  retrieval: { at: number; mode: string; count: number; sources: string[]; durationMs: number };
  dreamUndo?: { version: string; at: number };
}

export const memoryRecordsGet = (cwd?: string) => invoke<PersonalMemorySnapshot>("memory_records_get", { cwd: cwd ?? null });
export const memoryDreamUndo = (cwd: string, version: string) => invoke<void>("memory_dream_undo", { cwd, version });
export const memoryRecordSave = (input: PersonalMemoryInput, cwd?: string) => invoke<PersonalMemoryRecord>("memory_record_save", { input, cwd: cwd ?? null });
export const memoryRecordRetire = (record: PersonalMemoryRecord, cwd?: string, completed = false) => invoke<void>("memory_record_retire", {
  cwd: cwd ?? null, scope: record.scope, id: record.id, revision: record.revision, completed,
});

/** Read a single memory file. */
export async function memoryGet(scope: string, path: string, cwd?: string): Promise<string> {
  return invoke<string>("memory_get", { scope, path, cwd: cwd ?? null });
}

/** Create or overwrite a memory note. */
export async function memorySave(
  scope: string,
  path: string,
  content: string,
  cwd?: string,
  expectedRevision?: string,
): Promise<MemoryEntry> {
  return invoke<MemoryEntry>("memory_save", {
    scope,
    path,
    content,
    cwd: cwd ?? null,
    expectedRevision: expectedRevision ?? null,
  });
}

/** Append one note to the selected canonical MEMORY.md. */
export async function memoryAppend(
  scope: "global" | "workspace",
  content: string,
  cwd?: string,
): Promise<MemoryEntry> {
  return invoke<MemoryEntry>("memory_append", { scope, content, cwd: cwd ?? null });
}

/** Delete a memory note. */
export async function memoryDelete(
  scope: string,
  path: string,
  cwd?: string,
  expectedRevision?: string,
): Promise<void> {
  await invoke<void>("memory_delete", {
    scope,
    path,
    cwd: cwd ?? null,
    expectedRevision: expectedRevision ?? null,
  });
}

/** Delete generated session summaries, archives and index entries for a workspace. */
export async function memoryClearSessionSummaries(cwd: string): Promise<number> {
  return invoke<number>("memory_clear_session_summaries", { cwd });
}

/** Rewrite an editor buffer using the active session model; does not save it. */
export async function memoryRewrite(
  sessionId: string,
  rawText: string,
  contextSummary: string,
): Promise<string> {
  return invoke<string>("memory_rewrite", { sessionId, rawText, contextSummary });
}

/** Complete extraction (`echo.agent/memory/flush`). True includes empty and
 * duplicate results; it is not a receipt that a new memory was saved. */
export async function memoryFlush(sessionId: string): Promise<boolean> {
  return invoke<boolean>("memory_flush", { sessionId });
}

/** Consolidate generated session summaries into long-term memory. False also
 * includes a skipped operation; callers must not infer that input was empty. */
export async function memoryDream(sessionId: string): Promise<boolean> {
  return invoke<boolean>("memory_dream", { sessionId });
}

// ---------- session search (FTS5) ----------

/** Full-text search across all sessions. */
export async function sessionSearch(
  query: string,
  cwd?: string,
  limit?: number,
): Promise<SearchHit[]> {
  return invoke<SearchHit[]>("session_search", { query, cwd: cwd ?? null, limit: limit ?? null });
}

export function sessionSearchPage(query: string, offset: number, limit: number): Promise<SessionSearchPage> {
  return invoke<SessionSearchPage>("session_search_page", { query, offset, limit });
}

// ---------- rewind ----------

/** List prompts a session can rewind to. */
export async function rewindPoints(sessionId: string): Promise<RewindPoint[]> {
  return invoke<RewindPoint[]>("rewind_points", { sessionId });
}

export function rewindPreview(
  sessionId: string,
  targetPromptIndex: number,
  mode: Exclude<RewindMode, "conversation_only">,
): Promise<RewindPreview> {
  return invoke<RewindPreview>("rewind_preview", { sessionId, targetPromptIndex, mode });
}

export function rewindUndoPreview(sessionId: string): Promise<RewindPreview | null> {
  return invoke("rewind_undo", { sessionId });
}

export function rewindUndoExecute(sessionId: string, previewRevision: string): Promise<RewindExecution> {
  return invoke("rewind_undo", { sessionId, previewRevision });
}

/** Rewind a session to a specific prompt index. */
export async function rewindExecute(
  sessionId: string,
  targetPromptIndex: number,
  mode: RewindMode,
  force = false,
  previewRevision?: string,
): Promise<RewindExecution> {
  return invoke<RewindExecution>("rewind_execute", {
    sessionId,
    targetPromptIndex,
    mode,
    force,
    ...(previewRevision ? { previewRevision } : {}),
  });
}

// ---------- session fork ----------

/** Fork a session: copy history to a new session id. Returns the new id. */
export async function sessionFork(sessionId: string, cwd?: string): Promise<string> {
  return invoke<string>("session_fork", { sessionId, cwd: cwd ?? null });
}

export interface ContinuationRequest {
  requestId: string;
  targetPromptIndex?: number;
  sourcePromptId?: string;
  beforePrompt?: boolean;
}
export interface ContinuationResult { session: SessionSummary; warnings: string[]; }
export function sessionContinueInWorkspace(sessionId: string, cwd: string, destination: string, requestId: string): Promise<SessionSummary> {
  return invoke("session_continue_in_workspace", { sessionId, cwd, destination, requestId });
}
const pendingContinuations = new Map<string, Promise<ContinuationResult>>();
/** The same request id is reused on retry; only one copy may run per source. */
export function sessionContinue(sessionId: string, cwd: string, request: ContinuationRequest): Promise<ContinuationResult> {
  const pending = pendingContinuations.get(sessionId);
  if (pending) return pending;
  if (useContinuationStore.getState().pending[sessionId]) {
    return Promise.reject(new Error("正在更新对话历史，请稍候再创建接续对话"));
  }
  useContinuationStore.getState().setPending(sessionId,true);
  const promise = invoke<ContinuationResult>("session_continue", {
    sessionId, cwd, requestId: request.requestId,
    targetPromptIndex: request.targetPromptIndex ?? null,
    sourcePromptId: request.sourcePromptId ?? null,
    ...(request.beforePrompt ? { beforePrompt: true } : {}),
  }).finally(() => { if (pendingContinuations.get(sessionId) === promise) {
    pendingContinuations.delete(sessionId);
    useContinuationStore.getState().setPending(sessionId,false);
  } });
  pendingContinuations.set(sessionId, promise);
  return promise;
}

// ---------- slash commands + prompt history ----------

/**
 * List slash commands (builtin + skills + plugins/workflows). A live session
 * yields the authoritative capability-gated catalog; cwd keeps project Skills
 * and Plugins discoverable before the first session is created.
 */
export async function commandsList(sessionId?: string, cwd?: string): Promise<SlashCommand[]> {
  return invoke<SlashCommand[]>("commands_list", {
    sessionId: sessionId ?? null,
    cwd: cwd ?? null,
  });
}

/** Cross-session prompt history. */
export async function promptHistory(limit?: number): Promise<string[]> {
  return invoke<string[]>("prompt_history", { limit: limit ?? null });
}

// ---------- tasks / subagents ----------

/** List running background tasks / subagents owned by one live session. */
export async function tasksList(sessionId: string): Promise<RunningTask[]> {
  return invoke<RunningTask[]>("tasks_list", { sessionId });
}

/** Kill a running task or subagent. */
export async function taskKill(
  sessionId: string,
  taskId: string,
  source: RunningTask["source"],
): Promise<void> {
  await invoke<void>("task_kill", { sessionId, taskId, source });
}

// ---------- folder trust ----------

export interface FolderTrustRequest {
  requestId: string;
  sessionId: string;
  cwd: string;
  workspace: string;
  configKinds: string[];
}

export interface PendingInteractions {
  permissions: PermissionRequest[];
  questions: QuestionRequest[];
  planApprovals: PlanApprovalRequest[];
  folderTrustRequests: FolderTrustRequest[];
}

export interface QuestionClosedEvent {
  requestId: string;
  sessionId: string;
}

export interface PermissionClosedEvent {
  requestId: string;
  sessionId: string;
}

/** Observe authoritative closure (answer, timeout, disconnect) of a question. */
export async function onQuestionClosedEvent(
  callback: (event: QuestionClosedEvent) => void,
): Promise<UnlistenFn> {
  return listen<QuestionClosedEvent>("agent://question-closed", (event) => {
    callback(event.payload);
  });
}

/** Replay all unresolved reverse requests, optionally scoped to one session. */
export async function agentListPendingInteractions(
  sessionId?: string,
): Promise<PendingInteractions> {
  return invoke<PendingInteractions>("agent_list_pending_interactions", {
    sessionId: sessionId ?? null,
  });
}

/** Respond on the original folder-trust ExtMethod channel. */
export async function folderTrustRespond(
  requestId: string,
  trusted: boolean,
): Promise<boolean> {
  return invoke<boolean>("folder_trust_respond", { requestId, trusted });
}

// ---------- plan mode ----------

/** Select EchoAgent's native Ask / Plan / Agent prompt mode. */
export async function setAgentMode(
  sessionId: string,
  mode: "ask" | "plan" | "agent" | "browser_use" | "computer_use",
): Promise<void> {
  await invoke<void>("set_agent_mode", { sessionId, mode });
}

/** Idempotently set plan mode; CurrentModeUpdate is the authoritative result. */
export async function setPlanMode(sessionId: string, enabled: boolean): Promise<void> {
  await invoke<void>("set_plan_mode", { sessionId, enabled });
}

// ---------- internal reload ----------

/** Hot-reload EchoAgent's view of config/skills/mcp/models. `kind` ∈
 *  "mcp_all" | "mcp_project" | "skills" | "models". */
export async function internalReload(kind: "mcp_all" | "mcp_project" | "skills" | "models"): Promise<void> {
  await invoke<void>("internal_reload", { kind });
}

// ---------- authoritative local policy ----------

export async function policyGet<T>(): Promise<T> {
  return invoke<T>("policy_get");
}

export async function policySave<T>(policy: T): Promise<T> {
  return invoke<T>("policy_save", { policy });
}

// ---------- automations (local scheduler, EchoAgent 1:1) ----------

/** Full snapshot: automations (next runs recomputed) + run records. */
export async function automationsSnapshot(): Promise<AutomationSnapshot> {
  return invoke<AutomationSnapshot>("automations_snapshot");
}

/** Send only edited configuration. Status and execution metadata are owned by the scheduler. */
export async function automationsSave(automation: Automation, base?: Automation): Promise<Automation> {
  if (!automation.id && !base) return invoke<Automation>("automations_save", { automation });
  if (!base || !base.id || base.id !== automation.id) throw new Error("无法确认原定时任务，请重新打开任务。");
  const changes: Record<string, unknown> = {};
  for (const key of [
    "name", "prompt", "template", "projectId", "projectWeeklyReport", "cwds", "modelId", "modelIsThinking",
    "crossProviderFallback", "recoverAfterInterruption", "skills", "expertId", "expertName", "builtinExpertId",
    "expertPath", "connectorIds", "permissionMode", "scheduleType", "schedule", "scheduledDate", "scheduledTime",
    "validFromDate", "validUntilDate", "pushToWeChat", "reviewPublication", "newSessionEachRun",
  ] as const) {
    if (JSON.stringify(base[key] ?? null) !== JSON.stringify(automation[key] ?? null)) {
      changes[key] = automation[key] ?? null;
    }
  }
  // Older recurring jobs have no stored one-off date/time. The editor shows
  // defaults for both, so a form diff alone can omit a newly required field.
  if (automation.scheduleType === "once" && base.scheduleType !== "once") {
    changes.scheduledDate = automation.scheduledDate;
    changes.scheduledTime = automation.scheduledTime;
  }
  return invoke<Automation>("automations_save", {
    automation: { id:base.id, expectedRevision:base.editRevision ?? 0, changes },
  });
}

/** Delete an automation by id. */
export async function automationsDelete(id: string): Promise<void> {
  await invoke<void>("automations_delete", { id });
}

/** Set an automation's status ("ACTIVE" | "PAUSED"). */
export async function automationsSetStatus(id: string, status: AutomationStatus): Promise<void> {
  await invoke<void>("automations_set_status", { id, status });
}

/** Queue an automation run and return its durable record id immediately. */
export async function automationsRun(id: string): Promise<string> {
  return invoke<string>("automations_run", { id });
}

export async function automationsResetSession(id: string): Promise<Automation> {
  return invoke<Automation>("automations_reset_session", { id });
}

export async function automationRunStop(id: string): Promise<void> {
  await invoke<void>("automation_run_stop", { id });
}

export function automationPublicationDecide(id: string, approve: boolean): Promise<void> {
  return invoke("automation_publication_decide", { id, approve });
}

/** Stop resources left by an expired run without executing the task again. */
export async function automationRunRetryCleanup(id: string): Promise<void> {
  await invoke<void>("automation_run_retry_cleanup", { id });
}

export interface AutomationRunResult {
  text: string;
  truncated: boolean;
  progress?: {
    totalTools: number;
    completedTools: number;
    failedTools: number;
    activeTool?: string;
    lastActivityAt?: number;
  };
}

export async function automationRunResult(id: string): Promise<AutomationRunResult> {
  return invoke("automation_run_result", { id });
}

/** Archive / unarchive a run record. */
export async function automationRecordsArchive(id: string, archived: boolean): Promise<void> {
  await invoke<void>("automation_records_archive", { id, archived });
  window.dispatchEvent(new Event(AUTOMATION_RECORDS_CHANGED));
}

/** Delete a run record. */
export async function automationRecordsDelete(id: string): Promise<void> {
  await invoke<void>("automation_records_delete", { id });
  window.dispatchEvent(new Event(AUTOMATION_RECORDS_CHANGED));
}

// ---------- agent / assistant defaults (~/.echo-agent/config.toml) ----------

/** Read the new-session defaults (model + permission + remember-tool-approvals). */
export async function agentsDefaultsGet(): Promise<AgentDefaults> {
  return invoke<AgentDefaults>("agents_defaults_get");
}

/** Save the new-session defaults. Atomic write to config.toml. */
export async function agentsDefaultsSave(defaults: AgentDefaults): Promise<void> {
  await invoke<void>("agents_defaults_save", { defaults });
}

// ---------- web search config (~/.echo-agent/config.toml [models].web_search) ----------

/** `[models].web_search` config — derived enabled flag + model id. */
export interface WebSearchConfig {
  /** true when a web_search model is set. */
  enabled: boolean;
  /** Configured web_search model id (empty = none). */
  model: string;
}

/** Read the web_search model. `enabled` is derived from whether a model is set. */
export async function webSearchConfigGet(): Promise<WebSearchConfig> {
  return invoke<WebSearchConfig>("web_search_config_get");
}

/** Enable/disable web search by setting/clearing `[models].web_search`.
 *  When enabling, `model` must be a non-empty model id. Requires agent restart. */
export async function webSearchConfigSave(
  enable: boolean,
  model?: string,
): Promise<boolean> {
  return invoke<boolean>("web_search_config_save", { enable, model });
}

// ---------- local plugins (echo.agent/plugins/*) ----------

import type {
  PluginsListResponse,
} from "./types";

/** List installed plugins via `echo.agent/plugins/list`. */
export async function pluginsList(sessionId?: string): Promise<PluginsListResponse> {
  return invoke<PluginsListResponse>("plugins_list", { sessionId: sessionId ?? null });
}

export function pluginsOpenSource(pluginId: string): Promise<void> {
  return invoke("plugins_open_source", { pluginId });
}

/** Execute a plugin action (enable/disable/install/etc). */
export async function pluginsAction(
  sessionId: string,
  action: unknown,
): Promise<unknown> {
  return requireSuccessfulAdminAction(await invoke("plugins_action", { sessionId, action }));
}

// A fulfilled IPC transports both successful and rejected management actions.
// Only the typed success outcome can advance the UI to a success state.
function requireSuccessfulAdminAction(value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const outcome = value as { status?: unknown; message?: unknown };
    if (outcome.status === "success") return value;
    if (typeof outcome.message === "string" && outcome.message.trim()) {
      throw new Error(outcome.message);
    }
  }
  throw new Error("操作未完成，请重试或重新加载列表。");
}

// ---------- notification center ----------

import type { NotificationEntry, NotificationKind } from "./types";

/** Append a notification to the log (called when a EchoAgent event is received). */
export async function notificationAppend(
  kind: NotificationKind | string,
  title: string,
  body?: string,
  sessionId?: string,
  severity?: "info" | "warn" | "error",
): Promise<void> {
  await invoke<void>("notification_append", {
    kind,
    title,
    body: body ?? null,
    sessionId: sessionId ?? null,
    severity: severity ?? null,
  });
}

/** List notifications (newest first). */
export async function notificationList(): Promise<NotificationEntry[]> {
  return invoke<NotificationEntry[]>("notification_list");
}

/** Mark a notification as read. */
export async function notificationMarkRead(id: number): Promise<void> {
  await invoke<void>("notification_mark_read", { id });
  window.dispatchEvent(new Event(NOTIFICATION_READ_STATE_CHANGED));
}

/** Mark all as read. */
export async function notificationMarkAllRead(): Promise<void> {
  await invoke<void>("notification_mark_all_read");
  window.dispatchEvent(new Event(NOTIFICATION_READ_STATE_CHANGED));
}

/** Clear all notifications. */
export async function notificationClear(): Promise<void> {
  await invoke<void>("notification_clear");
  window.dispatchEvent(new Event(NOTIFICATION_READ_STATE_CHANGED));
}

// ---------- export ----------

/** Select and authorize a local directory in one native backend operation. */
export async function filesystemPickDirectory(suggestedPath?: string): Promise<string | null> {
  return suggestedPath
    ? invoke<string | null>("filesystem_pick_directory", { suggestedPath })
    : invoke<string | null>("filesystem_pick_directory");
}

/** Read a bounded UTF-8 text file from an authorized workspace. */
export async function readTextFile(
  path: string,
  cwd?: string,
  maxBytes = 2 * 1024 * 1024,
): Promise<string> {
  return invoke<string>("read_text_file", { path, cwd: cwd ?? null, maxBytes });
}

/** Atomically write a text file below the selected workspace root. */
export async function writeTextFile(
  path: string,
  content: string,
  workspaceRoot: string,
): Promise<string> {
  return invoke<string>("write_text_file", { path, content, workspaceRoot });
}

/** Show the backend-owned native save dialog and export to its exact result.
 * The renderer never supplies the destination path, preventing a forged IPC
 * request from turning export into an arbitrary-file overwrite primitive. */
export async function exportTextFile(
  suggestedName: string,
  content: string,
  extension: string,
): Promise<string | null> {
  return invoke<string | null>("export_text_file", { suggestedName, extension, content });
}

// ---------- filesystem: directory listing (file-tree sidebar) ----------

/** A single directory entry returned by `list_dir`. */
export interface DirEntry {
  /** File/dir basename. */
  name: string;
  /** Absolute path of the entry. */
  path: string;
  /** "directory" | "file" | "other" | "symlink" (SP5). */
  kind: string;
  /** File size in bytes (directories report 0). */
  size: number;
  /** Last modified time in Unix milliseconds (0 when unavailable). */
  modifiedAt: number;
  /** SP5: file size exceeds 2 MiB. */
  isLarge: boolean;
  /** SP5: extension whitelist or first 8 KiB contain a NUL byte. */
  isBinary: boolean;
}

/**
 * List the immediate children of a directory (non-recursive).
 * Hidden entries and noisy build/VCS directories (.git/node_modules/…) are
 * skipped server-side. Capped at `maxEntries` (default 2000).
 */
export async function listDir(
  path: string,
  cwd?: string,
  maxEntries?: number,
  includeHidden?: boolean,
): Promise<DirEntry[]> {
  return invoke<DirEntry[]>("list_dir", {
    path,
    cwd: cwd ?? null,
    maxEntries: maxEntries ?? null,
    includeHidden: includeHidden ?? null,
  });
}

export function listDirForIndex(path: string, cwd: string): Promise<{
  entries: DirEntry[];
  truncated: boolean;
  unreadable: boolean;
}> {
  return invoke("list_dir_for_index", { path, cwd });
}

// ---------- projects (durable backend state) ----------

/** Load the canonical project collection from EchoAgent's private data dir. */
export async function projectsLoad<T>(): Promise<{ projects:T[] | null; revision:string } | T[] | null> {
  return invoke("projects_load_if_present");
}

/** Atomically replace the canonical project collection. */
export async function projectsSave(projects: unknown[], detachedSessionId?: string, removedProjectIds?: string[], expectedRevision?: string): Promise<string | void> {
  return invoke("projects_save", { projects, ...(detachedSessionId ? { detachedSessionId } : {}),
    ...(removedProjectIds?.length ? { removedProjectIds } : {}), ...(expectedRevision ? {expectedRevision} : {}) });
}

export async function projectsPrepareWorkspace(projectId: string): Promise<string> {
  return invoke<string>("projects_prepare_workspace", { projectId });
}

export interface ImportedProjectAsset {
  fileRevision?: string;
  name: string;
  path: string;
  kind: "file" | "folder";
  ext?: string;
  sizeBytes: number;
  updatedAt: string;
}

export async function projectAssetsImport(
  projectId: string,
  sources: string[],
): Promise<ImportedProjectAsset[]> {
  return invoke<ImportedProjectAsset[]>("project_assets_import", { projectId, sources });
}

export async function projectAssetRemove(projectId: string, path: string): Promise<void> {
  await invoke<void>("project_asset_remove", { projectId, path });
}


export async function openLocalPath(path: string, cwd?: string): Promise<void> {
  await invoke<void>("open_path", { path, cwd: cwd ?? null });
}

/** Load a bounded, native-generated JPEG thumbnail for a local image attachment. */
export async function attachmentThumbnail(path: string): Promise<string> {
  return invoke<string>("attachment_thumbnail", { path });
}

/**
 * Persist a clipboard file blob under the app's data dir and
 * return its absolute path. The path flows straight into the existing
 * `attachments: string[]` pipeline — multimodal send, thumbnails, ACP metadata
 * — so paste and drop behave identically to a file-picker selection.
 */
export async function saveAttachmentBlob(input: {
  bytes: Uint8Array;
  mime: string;
  suggestedName?: string;
}): Promise<string> {
  // Tauri commands expect plain arrays; `Uint8Array` works because it is an
  // ArrayBufferView, but `serde` decodes `[u8]` faster from a number[].
  const byteArray = Array.from(input.bytes);
  return invoke<string>("save_attachment_blob", {
    bytes: byteArray,
    mime: input.mime,
    suggestedName: input.suggestedName ?? null,
  });
}

/** Delete an application-owned clipboard file that was removed before send. */
export async function discardAttachmentBlob(path: string): Promise<void> {
  await invoke<void>("discard_attachment_blob", { path });
}

export async function openExternalUrl(url: string): Promise<void> {
  await invoke<void>("open_url", { url });
}

export async function echoAgentDataDir(): Promise<string> {
  return invoke<string>("echo_agent_data_dir");
}

export async function openEchoAgentDataDir(): Promise<void> {
  await invoke<void>("open_echo_agent_data_dir");
}

// ---------- event subscription ----------

export interface AgentEventHandlers {
  onUpdate?: (u: SessionUpdate & { __sessionId?: string }) => void;
  onPermission?: (p: PermissionRequest) => void;
  /** Fired when a backend-side mode switch resolves an already parked permission. */
  onPermissionClosed?: (event: PermissionClosedEvent) => void;
  onComplete?: (p: PromptComplete) => void;
  /** Exact, replayable per-prompt token/cost usage from TurnCompleted. */
  onTurnUsage?: (p: TurnUsageEvent) => void;
  /** Fired when EchoAgent generates or renames a session title
   *  (`echo.agent/session_notification` → `SessionSummaryGenerated`). */
  onSummary?: (s: SessionSummaryEvent) => void;
  onStorageWarning?: (s: { sessionId: string; reason: "disk_full" | "session_state_unsaved" }) => void;
  /** Fired on MCP connector status / init-progress notifications. */
  onMcpStatus?: (p: McpServerStatusEvent) => void;
  /** Fired when EchoAgent asks us to trust a folder (`echo.agent/folder_trust/request`). */
  onFolderTrust?: (p: FolderTrustRequest) => void;
  /** Fired when a plan is parked on the exit-plan approval ExtMethod. */
  onPlanApproval?: (p: PlanApprovalRequest) => void;
  /** Fired when plan mode is toggled (`echo.agent/toggle_plan_mode`). */
  onPlanMode?: (p: unknown) => void;
  /** Fired when the permission mode (auto/yolo) changes. */
  onPermissionMode?: (p: unknown) => void;
  /** Fired when the model list updates. */
  onModelsUpdate?: (p: unknown) => void;
  /** Fired on background task lifecycle (`task_backgrounded`/`task_completed`). */
  onTaskUpdate?: (p: unknown) => void;
  /** Fired whenever a native automation run changes lifecycle state. */
  onAutomationUpdate?: (p: AutomationUpdateEvent) => void;
  /** Fired when the agent asks a question (`echo.agent/question`). */
  onQuestion?: (q: QuestionRequest) => void;
  /** Fired when a question's reverse-request closes, including timeout. */
  onQuestionClosed?: (event: QuestionClosedEvent) => void;
  /** Fired when the agent thread dies unexpectedly (panic/crash). */
  onAgentDied?: (p: { reason: string }) => void;
  /** Fired on subagent lifecycle (spawned/progress/finished). */
  onSubagent?: (e: SubagentLiveEvent) => void;
  /** Fired when a turn ends abnormally (`stopReason: "rate_limit" | "error"`).
   *  EchoAgent reports mid-stream failures via `prompt_complete` with these stop
   *  reasons rather than as a thrown error, so this event lets the UI show a
   *  friendly message instead of silently marking the turn complete. */
  onTurnError?: (e: TurnErrorEvent) => void;
}

/** Attach and release the renderer's live event handlers as one subscription. */
export async function subscribeAgentEvents(handlers: AgentEventHandlers, signal?: AbortSignal): Promise<UnlistenFn> {
  const unlisteners: UnlistenFn[] = [];
  let disposed = false;
  const release = async (unlisten: UnlistenFn) => {
    try { await unlisten(); }
    catch (error) { console.warn("failed to release an agent event listener", error); }
  };
  const stop = () => {
    disposed = true;
    signal?.removeEventListener("abort", stop);
    unlisteners.splice(0).forEach((unlisten) => void release(unlisten));
  };
  if (signal?.aborted) return stop;
  signal?.addEventListener("abort", stop, { once: true });
  const wire = async <T>(event: string, cb: ((p: T) => void) | undefined) => {
    if (disposed || !cb) return;
    const unlisten = await listen<T>(event, (e) => { if (!disposed) cb(e.payload); });
    if (disposed) void release(unlisten);
    else unlisteners.push(unlisten);
  };

  try {
    const onUpdate = handlers.onUpdate;
    await wire<SessionUpdate & { sessionId?: string }>("agent://update", onUpdate && (payload => {
      const { sessionId, ...update } = payload;
      onUpdate({ ...update, __sessionId: sessionId });
    }));
    // A resident Runtime can issue and close a request as listeners attach.
    // Subscribe to closure first; the pending snapshot covers missed opens.
    await wire<PermissionClosedEvent>("agent://permission-closed", handlers.onPermissionClosed);
    await wire<PermissionRequest>("agent://permission", handlers.onPermission);
    await wire<PromptComplete>("agent://complete", handlers.onComplete);
    await wire<SessionSummaryEvent>("agent://summary", handlers.onSummary);
    await wire("agent://storage-warning", handlers.onStorageWarning);
    await wire<TurnUsageEvent>("agent://turn-usage", handlers.onTurnUsage);
    await wire<McpServerStatusEvent>("agent://mcp-status", handlers.onMcpStatus);
    await wire<FolderTrustRequest>("agent://folder-trust", handlers.onFolderTrust);
    await wire<PlanApprovalRequest>("agent://plan-approval", handlers.onPlanApproval);
    await wire("agent://plan-mode", handlers.onPlanMode);
    await wire("agent://permission-mode", handlers.onPermissionMode);
    await wire("agent://models-update", handlers.onModelsUpdate);
    await wire("agent://task-update", handlers.onTaskUpdate);
    await wire<AutomationUpdateEvent>("agent://automation-update", handlers.onAutomationUpdate);
    await wire<QuestionClosedEvent>("agent://question-closed", handlers.onQuestionClosed);
    await wire<QuestionRequest>("agent://question", handlers.onQuestion);
    await wire<{ reason: string }>("agent://agent-died", handlers.onAgentDied);
    await wire<SubagentLiveEvent>("agent://subagent", handlers.onSubagent);
    await wire<TurnErrorEvent>("agent://turn-error", handlers.onTurnError);
  } catch (error) {
    // Retry initialization from a clean listener set. Partial subscriptions
    // otherwise survive and duplicate updates/queue advancement on the retry.
    stop();
    throw error;
  }

  return stop;
}

/** Read after subscribing and initializing. Initializing a new Runtime can
 * close requests owned by the old one. Stores dedupe requests seen live. */
export async function replayPendingAgentInteractions(handlers: AgentEventHandlers, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  try {
    const pending = await agentListPendingInteractions();
    if (signal?.aborted) return;
    pending.permissions.forEach((request) => handlers.onPermission?.(request));
    pending.questions.forEach((request) => handlers.onQuestion?.(request));
    pending.folderTrustRequests.forEach((request) => handlers.onFolderTrust?.(request));
    pending.planApprovals.forEach((request) => {
      handlers.onPlanApproval?.(request);
      if (handlers.onUpdate) {
        handlers.onUpdate({
          ...request,
          sessionUpdate: "plan_approval_request",
          __sessionId: request.sessionId,
        });
      }
    });
  } catch (error) {
    if (!signal?.aborted) console.warn("failed to replay pending agent interactions", error);
  }
}
