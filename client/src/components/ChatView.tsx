import { Button as MaiaButton } from "@/components/ui/button";
import { InlineButton } from "@/components/Button";
import type { AssistantChatUpdate, AssistantLegacyMessage } from "@/lib/assistant-client";
import { documentEditFromPrompt, documentEditPrompt, documentSession, InlineDocumentFeedback, PendingDocumentFeedback, refreshDocumentEdit, rewriteDocument, type DocumentEditContext, type InlineDocumentRequest } from "@/lib/document-workspace";
import { manualSendQuotaError } from "@/lib/usage-quota";
import { rewritePreviewFile, type FilePreviewSelection } from "@/lib/file-preview-edit";
import { openSessionWorkspaceFolder, useSessionWorkspace } from "@/lib/use-session-workspace";
import { isManagedTaskWorkspace } from "@/lib/display-path";
import { useElementSize } from "@/lib/use-element-size";
import { SessionWorkspaceDirectory } from "./SessionWorkspace";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback, type ReactNode } from "react";
import { shallow } from "zustand/shallow";
import { ArrowDown, MessageSquarePlus, MessagesSquare, Play, X } from "lucide-react";
import { TasksPanel } from "./TasksPanel";
import { executionSource, resolveExecutionTurn, turnPresentation, validPromptIndex } from "@/lib/execution-turn";
import { useSessionStore, type ChatMessage, type ToolCallView } from "@/stores/session-store";
import { usePromptPrediction } from "@/lib/use-prompt-prediction";
import { canContinueInterruptedTurn, getExecutionNotice } from "@/lib/execution-notice";
import { getInlineMessageDraft, getOpenSideChatThread, saveInlineMessageDraft, useSessionsStore } from "@/stores/sessions-store";
import { useContinuationStore } from "@/stores/continuation-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { createMarkdownHostConfig } from "@/lib/markdown-host";
import { rewindExecute, rewindPoints, rewindUndoPreview, sessionContinue, type AssistantDocumentReading, type ContinuationRequest } from "@/lib/agent-client";
import { continuationTargets, inheritedMessageIds, continuationAnchor, latestContinuationTarget } from "@/lib/session-continuation";
import { ConversationOrigin, ContinuationLinks } from "./ConversationContinuation";
import {
  collectSessionOutputs,
  findToolCall,
  listSessionDeliverables,
  listSessionSummaryDeliverables,
  type SessionArtifact,
} from "@/lib/session-artifacts";
import { artifactFileKey, sessionPlanOwner } from "@/lib/artifact-file-key";
import { relativeToWorkspace } from "@/lib/windows-path";
import { ARTIFACT_CATALOG_EVENT, loadSessionDocumentArtifacts, loadTaskArtifacts, loadObservedOutputs } from "@/lib/artifact-catalog";
import { useSessionArtifactAvailability } from "@/lib/use-session-artifact-availability";
import { groupDeliveries } from "./DeliveryCards";
import { AnswerSelectionActions } from "./AnswerSelectionActions";
import { MessageItem } from "./MessageItem";
import { Composer } from "./Composer";
import { ReplyQuotes } from "./ReplyQuotes";
import { PlanPanel } from "./PlanPanel";
import { RewindBar } from "./RewindBar";
import { PermissionInlineCard } from "./PermissionDialog";
import { QuestionInlineCard } from "./QuestionInlineCard";
import { SessionInteractionNotice } from "./SessionInteractionNotice";
import { ToolSidePanel, type ToolSidePanelMode } from "./ToolSidePanel";
import { FindBar, type FindOccurrence } from "./FindBar";
import { buildQuestionHistory } from "./QuestionHistoryPopover";
import { ConversationNavigator } from "./ConversationNavigator";
import { buildConversationTurns } from "@/lib/conversation-navigation";
import { FileChangesPanel } from "./FileChangesPanel";
import { SubagentPanel } from "./SubagentPanel";
import { deriveSubagents } from "@/lib/subagents";
import { ViewSelector } from "./workspace-panel/ViewSelector";
import { SessionHeader, SessionNavigation, type ProjectSessionBreadcrumb, type SessionNavigationProps, type WorkspaceTarget } from "./SessionHeader";
import { SessionArtifactsMenu } from "./SessionArtifactsMenu";
import { useProjectDrawer } from "./ProjectSidePanel";
import { ProjectGroupSplit } from "./ProjectGroupSplit";
import { selectPermissionForSession, usePermissionStore } from "@/stores/permission-store";
import { QueuePanel } from "./QueuePanel";
import { useMessageQueueStore } from "@/stores/message-queue-store";
import { recipientMatches } from "@/lib/queue-recipient";
import { selectQuestionForSession, useQuestionStore } from "@/stores/question-store";
import { buildTimeline, dayLabel } from "@/lib/timeline-utils";
import { useConversationPage } from "@/lib/use-conversation-page";
import { createTextHighlighter } from "@/lib/extract-text";
import { createMarkdownFindReader } from "./markdown/Markdown";
import { partitionAssistantParts } from "@/lib/execution-process";
import { executionToolStates } from "@/lib/tool-execution-state";
import { useMessageDay } from "@/lib/message-time";
import { formatAgentError, friendlyError } from "@/lib/error-format";
import { useSubagentStore } from "@/stores/subagent-store";
import { stoppedTaskLabel, type SessionControl, type SessionControlAction } from "@/lib/session-control";
import type { ModelOption } from "./ModelSelector";
import type { AgentEntry, SessionSummary, ContinuationTarget, ConversationNavigationRequest } from "@/lib/types";
import type { SlashCommandInvocation } from "@/lib/slash-commands";
import { useStickToBottom } from "./use-stick-to-bottom";
import { isGlobalShortcutBlocked } from "@/lib/keyboard-scope";
import { matchesShortcut } from "@/lib/keyboard-shortcuts";
import { exceedsReplyQuoteLimit, stripAttachmentTransportContext, stripInjectedUserContext, type ReplyQuote } from "@/lib/user-message";
import { automationStatusForMessage, computerTaskRunning } from "@/lib/computer-task";
import type { BrowserOpenRequest } from "./BrowserPreview";
import { AutomationApprovalCard } from "./AutomationControls";
import { useSessionAutomation } from "@/lib/use-session-automation";
import { automationCapabilities, type AutomationMode, type BrowserPanelCapabilities } from "@/lib/automation-client";
import { useAppDialog } from "./AppDialog";
import { ExtractSkillDialog } from "./experts-panel/skills/ExtractSkillDialog";
import type { SkillExtractionSource } from "@/lib/skill-extraction";
import { useFeedbackStore } from "@/stores/feedback-store";
import type {
  MessageRetryKind,
  MessageRetrySendRequest,
} from "@/lib/message-retry";
import type { SubagentOpenContext, SubagentScrollRestore } from "@/lib/subagent-navigation";
import { getWorkspacePresentation, saveWorkspacePresentation, workspacePresentationKey } from "@/lib/workspace-presentation";

type WorkspaceView = WorkspaceTarget | "tool";
const restorableViews: readonly WorkspaceTarget[] = ["start", "artifacts", "fileTree", "changes", "browser", "terminal", "sideChat"];
function restoredWorkspace(owner: string | undefined) {
  const value = getWorkspacePresentation<WorkspaceTarget>(owner, "view");
  if (value === "git") return "changes";
  if (value === "artifacts") {
    const path = getWorkspacePresentation<{ artifact?: string }>(owner, "selection")?.artifact;
    if (!path || sessionPlanOwner(path)) return "start";
  }
  return value && restorableViews.includes(value) ? value : undefined;
}

function assistantMessageTime(message: ChatMessage) {
  return message.sentAt ?? message.startedAt ?? message.endedAt;
}

type TaskProgressView = "plan" | "subagents";

function historyIsBusy(state: { streaming: boolean; sendNowPending?: boolean; control?: SessionControl }): boolean {
  return state.streaming || Boolean(state.sendNowPending)
    || state.control?.phase === "pausing" || state.control?.phase === "stopping";
}

function pausedTurnNeedsOriginalPrompt(messages: ChatMessage[], terminal?: ChatMessage): boolean {
  const turn = terminal?.promptId;
  const userIndex = messages.map(message => message.role).lastIndexOf("user");
  if (userIndex < 0) return false;
  const user = messages[userIndex];
  if (user.continuationOf) return false;
  if (turn && user.promptId && user.promptId !== turn) return false;
  if (!user.attachments?.length && !user.replyQuotes?.length
    && !user.parts.some((part) => part.kind === "text" && part.text.trim())) return false;
  const reply = messages.slice(userIndex + 1);
  // Cancellation may precede admission of the original prompt into Runtime
  // history. Retry that request only when no model or tool work can be replayed.
  return reply.length > 0 && reply.every((message) => message.role === "assistant"
    && resolveExecutionTurn(message).origin === "user"
    && message.complete && message.stopReason === "cancelled"
    && message.parts.every((part) => part.kind !== "tool_call" && !part.text.trim()));
}

/** Center chat column: scrollable message list + composer pinned at bottom. */
export function ChatView({
  onSend,
  onSendNow,
  onCancel,
  onDeleteSideChat,
  modelId,
  modelLoading = false,
  models,
  onModelChange,
  cwd,
  defaultWorkspaceCwd,
  onNewTask,
  onReloadWorkspace,
  onPrepareRetry,
  onRetrySend,
  onRewound,
  onForked,
  onContinueInWorkspace,
  onOpenContinuationSession,
  conversationNavigation,
  onToast,
  onSelectExpert,
  onOpenSubagentSession,
  subagentScrollRestore,
  onOpenKnowledgeBase,
  onOpenMeetingMinutes,
  onOpenOrganization,
  apiReady = true,
  setupHint,
  setupRequiresSettings = true,
  draftOnly = false,
  sessionRestoring = false,
  sessionNeedsModelSetup,
  sessionRestoreError,
  onRetrySessionRestore,
  onOpenSettings,
  onOpenSecuritySettings,
  cancelling = false,
  commandRefreshKey,
  onClientSlashCommand,
  title,
  onRename,
  navigation,
  headerLeading,
  assistantChat = false,
  sharedTask = false,
  introduction,
  assistantActions,
  assistantUpdates,
  assistantHistory,
  onOpenAssistantTask,
  projectBreadcrumb,
  projectGroup,
  onSaveProjectArtifact,
  notice,
  taskRefreshSignal,
  attentionRequest,
}: {
  attentionRequest?: number;
  onSend: (
    text: string,
    attachments?: string[],
    queueItemId?: string,
    promptTextOverride?: string,
    continuationOf?: string,
    expectedGoalId?: string,
    replyQuotes?: ReplyQuote[],
    documentReading?: AssistantDocumentReading,
  ) => boolean | void | Promise<boolean | void>;
  /** Atomically replace the active turn with this user message. */
  onSendNow?: (
    text: string,
    attachments?: string[],
    queueItemId?: string,
  ) => boolean | void | Promise<boolean | void>;
  onCancel: (action?: SessionControlAction, expectedPromptId?: string) => boolean | void | Promise<boolean | void>;
  onDeleteSideChat?: (sessionId: string, cwd?: string) => Promise<void>;
  modelId?: string;
  modelLoading?: boolean;
  models?: ModelOption[];
  onModelChange?: (id: string) => void;
  cwd?: string;
  defaultWorkspaceCwd?: string;
  /** Open the new-task page; an existing session's workspace is immutable. */
  onNewTask?: () => void;
  onReloadWorkspace?: (cwd: string) => Promise<void>;
  /** Validate send prerequisites before replacing conversation history. */
  onPrepareRetry?: (sessionId: string) => boolean | Promise<boolean>;
  /** Submit the exact prompt removed by a successful answer replacement. */
  onRetrySend?: (request: MessageRetrySendRequest) => boolean | Promise<boolean>;
  /** Reload persisted history after a rewind or a stale continuation target. */
  onRewound?: (sessionId: string) => void | Promise<void>;
  /** Fork created a new session id — navigate to it. */
  onForked?: (newSessionId: string, sourceSessionId: string, sourceCwd?: string, summary?:SessionSummary) => void | Promise<void>;
  onContinueInWorkspace?: (sessionId: string, cwd: string) => Promise<void>;
  onOpenContinuationSession?: (sessionId:string, target?:ContinuationTarget) => void;
  conversationNavigation?: ConversationNavigationRequest | null;
  /** Surface transient feedback from the rewind/fork toolbar. */
  onToast?: (message: string, durationMs?: number) => void;
  onSelectExpert?: (agent: AgentEntry) => void;
  /** Open the child ACP session behind a subagent record. */
  onOpenSubagentSession?: (sessionId: string, cwd: string | undefined, source: SubagentOpenContext) => void | Promise<void>;
  /** Restore the exact parent row after returning from a child session. */
  subagentScrollRestore?: SubagentScrollRestore | null;
  onOpenKnowledgeBase?: () => void;
  onOpenMeetingMinutes?: () => void;
  onOpenOrganization?: () => void;
  /** False when this session has no configured model or usable credential. */
  apiReady?: boolean;
  setupHint?: string;
  setupRequiresSettings?: boolean;
  draftOnly?: boolean;
  sessionRestoring?: boolean;
  sessionNeedsModelSetup?: boolean;
  sessionRestoreError?: string;
  onRetrySessionRestore?: () => void;
  onOpenSettings?: () => void;
  onOpenSecuritySettings?: () => void;
  cancelling?: boolean;
  commandRefreshKey?: number;
  onClientSlashCommand?: (
    invocation: SlashCommandInvocation,
  ) => boolean | void | Promise<boolean | void>;
  /** Current persisted session title, used by export/share filenames. */
  title?: string;
  onRename?: (title: string) => Promise<void>;
  navigation?: SessionNavigationProps;
  headerLeading?: ReactNode;
  assistantChat?: boolean;
  introduction?: ReactNode;
  assistantActions?: ReactNode;
  assistantUpdates?: AssistantChatUpdate[];
  assistantHistory?: AssistantLegacyMessage[];
  onOpenAssistantTask?: (sessionId: string) => void;
  sharedTask?: boolean;
  projectBreadcrumb?: ProjectSessionBreadcrumb;
  projectGroup?: { panel?: (drawer: boolean) => ReactNode; unread: number; canShare: boolean; onToggle: () => void; onClose: () => void };
  onSaveProjectArtifact?: import("./DeliveryCards").SaveProjectArtifact;
  notice?: ReactNode;
  taskRefreshSignal?: number;
}) {
  const messages = useSessionStore((s) => s.messages);
  const streaming = useSessionStore((s) => s.streaming);
  const usage = useSessionStore((s) => s.usage);
  const sendNowPending = useSessionStore((s) => s.sendNowPending);
  const streamingMessageId = useSessionStore((s) => s.streamingMessageId);
  const error = useSessionStore((s) => s.error);
  const plan = useSessionStore((s) => s.plan);
  const planApproval = useSessionStore(s => s.planApproval);
  const planRevisionDirty = useSessionStore((s) => s.planRevisionDirty);
  const sessionId = useSessionStore((s) => s.sessionId);
  const usageRefreshSignal = useMemo(() => ({ messageCount: messages.length, usage, taskRefreshSignal, commandRefreshKey }), [messages.length, usage, taskRefreshSignal, commandRefreshKey]);
  const trayAttentionRef = useRef<HTMLDivElement>(null);
  const [attentionChoice, setAttentionChoice] = useState<{ sessionId: string | null; kind: "permission" | "question" | "plan" }>();
  const handledAttentionRef = useRef<number | undefined>(undefined);
  const automation = useSessionAutomation(sessionId);
  const [detectedBrowserPanel, setDetectedBrowserPanel] = useState<BrowserPanelCapabilities>();
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let active = true;
    void automationCapabilities().then(value => {
      if (active && value?.browserPanel) setDetectedBrowserPanel(value.browserPanel);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  const browserPanel = automation.status?.browserPanel ?? detectedBrowserPanel;
  const taskRunning = streaming || computerTaskRunning(automation.status);
  const runtimeErrorContext = useSessionStore(s => s.runtimeErrorContext);
  const workspaceRefreshSignal = useMemo(() => ({error, revision:taskRefreshSignal}), [error, taskRefreshSignal]);
  const workspace = useSessionWorkspace(sessionId, cwd, {
    sessionRestoring, sessionNeedsModelSetup, refreshSignal: workspaceRefreshSignal, onReload: onReloadWorkspace, onToast,
  });
  const workspaceChecking = workspace.checking || workspace.busy;
  const workspaceReady = workspace.available && !workspace.ensureWorkspace;
  const managedTaskWorkspace = isManagedTaskWorkspace(workspace.cwd, defaultWorkspaceCwd);
  const openWorkspaceDirectory = () => {
    if (workspace.cwd && workspace.available && !workspace.busy) {
      void openSessionWorkspaceFolder(workspace.cwd, { cwd: workspace.cwd, onToast });
    }
  };
  const goal = useSessionStore(s => sessionId ? s.transcripts[sessionId]?.goal : undefined);
  const currentStageTitle = useSessionStore(s => sessionId ? s.transcripts[sessionId]?.executionStageTitle : undefined);
  const traceLoadError = useKnowledgeStore(state => sessionId ? state.traceLoadErrors[sessionId] : undefined);
  useEffect(() => {
    if (!sessionId || sessionRestoring || !traceLoadError || !onToast) return;
    const knowledge = useKnowledgeStore.getState();
    if (useSessionStore.getState().sessionId !== sessionId || knowledge.traceLoadErrors[sessionId] !== traceLoadError) return;
    knowledge.setTraceLoadError(sessionId);
    onToast(traceLoadError);
  }, [sessionId, sessionRestoring, traceLoadError, onToast]);
  const agentMode = useSessionStore((s) => s.agentMode);
  const control = useSessionStore((s) => s.control);
  const awaitingQuestion = Boolean(useQuestionStore(selectQuestionForSession(sessionId)));
  const pendingPermission = usePermissionStore(selectPermissionForSession(sessionId));
  const priorityPermissionId = usePermissionStore(s => sessionId ? s.priorityRequestBySession[sessionId] : undefined);
  const promotedPermission = Boolean(pendingPermission && pendingPermission.requestId === priorityPermissionId);
  useLayoutEffect(() => {
    if (promotedPermission) setAttentionChoice({ sessionId, kind: "permission" });
  }, [priorityPermissionId, promotedPermission, sessionId]);
  const awaitingDecision = Boolean(pendingPermission || automation.approvals.length);
  // 会话内查找(对齐 EchoAgent chat-search)。
  const displayMessages = useMemo(() => {
    if (!assistantChat || !assistantHistory?.length) return messages;
    const history = assistantHistory.map((entry): ChatMessage => ({
      id: entry.id, role: entry.role, sentAt: entry.at || undefined,
      parts: entry.text ? [{ kind: "text", text: entry.text }] : [],
      attachments: entry.attachments, complete: true, replayed: true,
      stopReason: entry.stopReason ?? undefined, agentResult: entry.agentResult ?? undefined,
    }));
    return [...history, ...messages].sort((a, b) =>
      (assistantMessageTime(a) ?? Infinity) - (assistantMessageTime(b) ?? Infinity));
  }, [assistantChat, assistantHistory, messages]);
  const timeline = useMemo(() => buildTimeline(displayMessages, assistantChat ? assistantMessageTime : undefined), [displayMessages, assistantChat]);
  const messageDay = useMessageDay();
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findActive, setFindActive] = useState<FindOccurrence | null>(null);
  const [jumpTargetId, setJumpTargetId] = useState<string | null>(null);
  const jumpHighlightTimerRef = useRef<number | null>(null);
  const questions = useMemo(() => buildQuestionHistory(messages), [messages]);
  const catalog = useSessionsStore(state => state.independent);
  const deletedSessions = useSessionsStore(state => state.deletedSessionIds);
  const sessionSummary = catalog.find(row => row.sessionId === sessionId);
  const origin = sessionSummary?.continuation;
  const inheritedIds = useMemo(() => inheritedMessageIds(messages, origin), [messages, origin]);
  const ownTimeline = useMemo(() => origin ? buildTimeline(messages.filter(message => !inheritedIds.has(message.id))) : timeline,
    [origin, messages, inheritedIds, timeline]);
  const inheritedTimeline = useMemo(() => origin ? buildTimeline(messages.filter(message => inheritedIds.has(message.id))) : [],
    [origin, messages, inheritedIds]);
  const mainPage = useConversationPage(ownTimeline, sessionId);
  const inheritedPage = useConversationPage(inheritedTimeline, sessionId);
  const forkTargets = useMemo(() => continuationTargets(messages), [messages]);
  const messageIndices = useMemo(() => new Map(messages.map((message,index) => [message.id,index])), [messages]);
  const latestQuestionIndex = useMemo(() => messages.map(message => message.role).lastIndexOf("user"), [messages]);
  const continuationLinks = useMemo(() => {
    const byMessage = new Map<string, SessionSummary[]>();
    for (const child of catalog) {
      if (child.continuation?.parentSessionId !== sessionId) continue;
      const anchor = continuationAnchor(messages, {promptIndex:child.continuation.promptIndex, promptId:child.continuation.promptId ?? undefined});
      if (anchor) byMessage.set(anchor, [...(byMessage.get(anchor) ?? []),child]);
    }
    return byMessage;
  }, [catalog, messages, sessionId]);
  const expandedHistories = useRef(new Set<string>());
  const [historyExpanded, setHistoryExpanded] = useState(false);
  useLayoutEffect(() => { setHistoryExpanded(Boolean(sessionId && expandedHistories.current.has(sessionId))); }, [sessionId]);
  const expandHistory = useCallback((expanded:boolean) => {
    if (sessionId) { if (expanded) expandedHistories.current.add(sessionId); else expandedHistories.current.delete(sessionId); }
    setHistoryExpanded(expanded);
  }, [sessionId]);
  const closeFind = useCallback(() => {
    setFindOpen(false);
    setFindQuery("");
    setFindActive(null);
  }, []);
  const openFind = useCallback(() => {
    setFindOpen(true);
    expandHistory(true);
  }, [expandHistory]);
  useLayoutEffect(() => {
    closeFind();
    setJumpTargetId(null);
    if (jumpHighlightTimerRef.current !== null) {
      window.clearTimeout(jumpHighlightTimerRef.current);
      jumpHighlightTimerRef.current = null;
    }
  }, [sessionId, closeFind]);
  useEffect(() => () => {
    if (jumpHighlightTimerRef.current !== null) window.clearTimeout(jumpHighlightTimerRef.current);
  }, []);
  const workspaceOwner = workspacePresentationKey(sessionId, cwd);
  const taskPanelRef = useRef<HTMLDivElement>(null);
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView | null>(() => getWorkspacePresentation(workspaceOwner, "open") === true ? restoredWorkspace(workspaceOwner) ?? "start" : null);
  // A tab activation changes both the view and selection in one React batch.
  // Selection callbacks must see the view selected earlier in that batch.
  const workspaceViewRef = useRef(workspaceView);
  workspaceViewRef.current = workspaceView;
  const visitedChanges = useRef<string | null>(null);
  if (workspaceView === "changes") visitedChanges.current = sessionId;
  const [requestedTaskView, setTaskView] = useState<TaskProgressView | null>(null);
  const [activeBackgroundOwner, setActiveBackgroundOwner] = useState<string>();
  const updateRunningTasks = useCallback((owner: string, running: boolean) => {
    setActiveBackgroundOwner(previous => running ? owner : previous === owner ? undefined : previous);
  }, []);
  const [backgroundTaskOwner, setBackgroundTaskOwner] = useState<string>();
  const updateBackgroundAvailability = useCallback((owner: string, available: boolean) => {
    setBackgroundTaskOwner(previous => available ? owner : previous === owner ? undefined : previous);
  }, []);
  const visitedTaskViews = useRef<{session: string | null; views: Set<TaskProgressView>}>({session: sessionId, views: new Set()});
  if (visitedTaskViews.current.session !== sessionId) visitedTaskViews.current = {session: sessionId, views: new Set()};
  const [historyAction, setHistoryAction] = useState<"rewind" | null>(null);
  const historyDisabled = !workspace.available || workspace.busy || draftOnly || modelLoading || historyIsBusy({ streaming, sendNowPending, control });
  const modelLoadingRef = useRef(modelLoading || draftOnly);
  modelLoadingRef.current = modelLoading || draftOnly;
  // Invalidate the workflow, rather than reopening its old confirmation when
  // the next turn finishes. RewindBar also checks the live store before IPC.
  useLayoutEffect(() => {
    if (historyDisabled) setHistoryAction(null);
  }, [historyDisabled]);
  const canExecuteHistory = useCallback(() => {
    const current = useSessionStore.getState();
    return workspace.available && !workspace.busy && current.sessionId === sessionId && !modelLoadingRef.current && !historyIsBusy(current)
      && !useContinuationStore.getState().pending[sessionId ?? ""];
  }, [sessionId, workspace.available, workspace.busy]);
  const terminalMessage = [...messages].reverse().find(message => message.role === "assistant"
    && (!control?.promptId || message.promptId === control.promptId));
  const feedbackEntries = useFeedbackStore((state) => state.entries);
  const [skillSource, setSkillSource] = useState<SkillExtractionSource>();
  useEffect(() => { setSkillSource(undefined); }, [cwd, sessionId]);
  const stoppedCategory = terminalMessage?.cancellationCategory;
  // Runtime coding-mode notifications can be "default" while the native
  // browser/computer session remains active. Its own status owns tool mode.
  const automationMode: AutomationMode = automation.status?.mode
    ?? (agentMode === "browser_use" || agentMode === "computer_use" ? agentMode : "default");
  const continuingRef = useRef(new Set<string>());
  const [continuingSessions, setContinuingSessions] = useState(new Set<string>());
  const continuing = !!sessionId && continuingSessions.has(sessionId);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  const cancelRequests = useRef(new Set<string>());
  const [cancellingSessions, setCancellingSessions] = useState(new Set<string>());
  const cancellationPending = cancelling || Boolean(sessionId && cancellingSessions.has(sessionId))
    || control?.phase === "pausing" || control?.phase === "stopping";
  const cancelTask = useCallback(async (action: SessionControlAction = "stop", expectedPromptId?: string) => {
    if (!sessionId || cancelling || cancelRequests.current.has(sessionId)
      || control?.phase === "pausing" || control?.phase === "stopping") return false;
    cancelRequests.current.add(sessionId);
    setCancellingSessions(new Set(cancelRequests.current));
    try {
      return await (expectedPromptId ? onCancel(action, expectedPromptId) : onCancel(action));
    } catch (cause) {
      if (activeSessionRef.current === sessionId) onToast?.(`${action === "pause" ? "暂停" : "停止"}失败：${friendlyError(cause)}`);
      return false;
    } finally {
      cancelRequests.current.delete(sessionId);
      setCancellingSessions(new Set(cancelRequests.current));
    }
  }, [sessionId, cancelling, control?.phase, onCancel, onToast]);
  const continueTask = async (interrupted?: ChatMessage) => {
    if (sessionId && useContinuationStore.getState().pending[sessionId]) return;
    if (!sessionId || streaming || sendNowPending || replacingTurn || cancellationPending || !workspace.available || workspace.busy || continuingRef.current.has(sessionId) || !apiReady || modelLoading || awaitingQuestion || awaitingDecision || awaitingPlan) return;
    if (automationMode === "computer_use" && automation.status && !automation.status.task?.scope) return;
    if (interrupted) {
      const live = useSessionStore.getState();
      const lastReply = [...live.messages].reverse().find(message => message.role === "assistant");
      if (live.sessionId !== sessionId || live.streaming || lastReply?.id !== interrupted.id ||
        !canContinueInterruptedTurn(lastReply)) return;
    } else if (control?.promptId && !terminalMessage) {
      onToast?.("暂时无法定位暂停的回合，请重新打开当前任务后再试");
      return;
    }
    setHistoryAction(null);
    continuingRef.current.add(sessionId);
    setContinuingSessions(new Set(continuingRef.current));
    try {
      const previous = interrupted ?? terminalMessage;
      // Retry targets the last user request, so it is only safe when the
      // controlled turn is also the last turn shown in the transcript.
      if (!interrupted && automationMode === "default" && previous === messages[messages.length - 1] && pausedTurnNeedsOriginalPrompt(messages, previous)) {
        await performRetry("retry");
        return;
      }
      let instruction = "从上一轮已确认的进度继续，只处理尚未完成的工作。先核对已有结果，避免重复执行已经完成的操作。";
      if (previous?.promptId) {
        const root = executionSource(previous, messages, liveSubagents).rootPromptId ?? previous.promptId;
        const request = questions.find(question => messages[messageIndices.get(question.id) ?? -1]?.promptId === root)?.text;
        if (request) instruction += `\n本次续做对应的原请求：${request.slice(0, 1600)}`;
      }
      const accepted = await onSend("续做原任务", [], undefined, instruction, previous?.promptId);
      if (accepted === false && activeSessionRef.current === sessionId) onToast?.("暂时无法继续，请检查当前任务状态后重试");
      else if (accepted !== false && activeSessionRef.current === sessionId) goToLatest();
    } catch (cause) { if (activeSessionRef.current === sessionId) onToast?.(`继续失败：${friendlyError(cause)}`); }
    finally { continuingRef.current.delete(sessionId); setContinuingSessions(new Set(continuingRef.current)); }
  };
  const handleTextControl = useCallback(async (action: SessionControlAction) => {
    // A desktop task may be between model turns. Native cancellation still has
    // to revoke physical execution; chat streaming is not its lifecycle.
    if (!streaming && automationMode === "default") {
      onToast?.(control?.phase === "paused" ? "当前任务已暂停" : "当前任务没有正在运行的内容");
      return true;
    }
    return cancelTask(action);
  }, [control?.phase, automationMode, cancelTask, onToast, streaming]);
  // 按会话持久化的输入草稿:切到本会话时回填,每次输入回写 store。
  // 选 setDraft 的稳定引用做回调,避免 sessionId 变化时让 Composer 收到新函数。
  const setDraft = useSessionsStore((s) => s.setDraft);
  const draft = useSessionsStore((s) =>
    sessionId ? s.drafts[sessionId] ?? "" : ""
  );
  const draftReplyQuotes = useSessionsStore(s => sessionId ? s.draftReplyQuotes[sessionId] : undefined);
  const hasReplyQuotes = Boolean(draftReplyQuotes?.length);
  // Read the expert name + avatar bound to the current session (for the composer badge).
  const activeExpertName = useSessionsStore((s) => {
    if (!sessionId) return undefined;
    const entry = s.independent.find((x) => x.sessionId === sessionId);
    return entry?.expertName;
  });
  const activeExpertAvatar = useSessionsStore((s) => {
    if (!sessionId) return undefined;
    const entry = s.independent.find((x) => x.sessionId === sessionId);
    return entry?.expertAvatar;
  });

  const [editingMessage, setEditingMessage] = useState<{
    sessionId: string; messageId: string; draftKey: string; recoveryQueueItemId?: string;
  }>();
  const editFocus = useRef<string>();
  useLayoutEffect(() => {
    setEditingMessage(undefined);
  }, [sessionId]);

  // ---- 消息级重试：文本回复重新生成；工具轮次明确二次确认后重新执行 ----
  const [retryingSessions, setRetryingSessions] = useState(new Set<string>());
  const retryingSessionsRef = useRef(new Set<string>());
  const { requestConfirmation, dismiss: dismissRetry, dialog: retryDialog } = useAppDialog(sessionId);
  const retryBlocked = historyDisabled || Boolean(awaitingDecision || awaitingQuestion || planApproval?.sessionId === sessionId);
  const retryBlockedRef = useRef(retryBlocked);
  retryBlockedRef.current = retryBlocked;
  const continuationOperations = useRef(new Map<string, {request:ContinuationRequest; pending:boolean; refreshing?:boolean; error?:string}>());
  const [, refreshContinuation] = useState(0);
  const continuationOperation = sessionId ? continuationOperations.current.get(sessionId) : undefined;
  const sharedContinuationPending = useContinuationStore(state => Boolean(sessionId && state.pending[sessionId]));
  const continuationPending = Boolean(continuationOperation?.pending || sharedContinuationPending);
  const continuationFeedback = sharedContinuationPending && !continuationOperation?.refreshing
    ? {pending:true,refreshing:false,error:undefined} : continuationOperation;
  const continuationDisabled = retryBlocked || continuationPending || !onForked;
  const startContinuation = async (target?:ContinuationTarget, retry = false) => {
    if (!sessionId || !cwd || !onForked || !canExecuteHistory() || retryBlockedRef.current
      || useContinuationStore.getState().pending[sessionId] || continuationOperations.current.get(sessionId)?.pending) return;
    const sourceId = sessionId;
    target ??= latestContinuationTarget(useSessionStore.getState().messages);
    const request = retry && continuationOperations.current.get(sourceId)?.request || {
      requestId:crypto.randomUUID(), targetPromptIndex:target?.promptIndex, sourcePromptId:target?.promptId,
    };
    const effectiveTarget = request.targetPromptIndex === undefined ? undefined : {promptIndex:request.targetPromptIndex,promptId:request.sourcePromptId};
    if (effectiveTarget && !continuationAnchor(useSessionStore.getState().messages, effectiveTarget)) {
      continuationOperations.current.set(sourceId,{request,pending:false,error:"该历史轮次已被回溯或删除，请关闭此提示并选择新的接续位置"});
      refreshContinuation(value => value + 1);
      return;
    }
    continuationOperations.current.set(sourceId, { request, pending:true });
    refreshContinuation(value => value + 1);
    try {
      const result = await sessionContinue(sourceId, cwd, request);
      await onForked(result.session.sessionId, sourceId, cwd, result.session);
      continuationOperations.current.delete(sourceId);
      if (result.warnings.length) onToast?.(result.warnings.join("；"));
    } catch (error) {
      continuationOperations.current.set(sourceId, {request, pending:false, error:friendlyError(error)});
      if (useSessionStore.getState().sessionId !== sourceId) onToast?.(`创建接续对话失败：${friendlyError(error)}`);
    } finally { refreshContinuation(value => value + 1); }
  };
  const refreshContinuationSource = async () => {
    if (!sessionId || !onRewound || !canExecuteHistory() || retryBlockedRef.current) return;
    const sourceId = sessionId;
    const operation = continuationOperations.current.get(sourceId);
    if (!operation || operation.pending) return;
    continuationOperations.current.set(sourceId, {...operation,pending:true,refreshing:true});
    useContinuationStore.getState().setPending(sourceId,true);
    refreshContinuation(value => value + 1);
    try {
      await onRewound(sourceId);
      continuationOperations.current.delete(sourceId);
      onToast?.("原对话已刷新，请重新选择接续位置");
    } catch (error) {
      continuationOperations.current.set(sourceId, {...operation,pending:false,refreshing:false,
        error:`刷新原对话失败：${friendlyError(error)}；请再次刷新或关闭此提示`});
    } finally {
      useContinuationStore.getState().setPending(sourceId,false);
      refreshContinuation(value => value + 1);
    }
  };
  useEffect(() => { if (retryBlocked) dismissRetry(); }, [retryBlocked, dismissRetry]);
  const performRetry = useCallback(async (kind: MessageRetryKind) => {
    if (!sessionId || streaming || retryBlockedRef.current || retryingSessionsRef.current.has(sessionId)
      || useContinuationStore.getState().pending[sessionId]) return;
    const lastReply = [...messages].reverse().find(message => message.role === "assistant");
    if (lastReply && resolveExecutionTurn(lastReply).origin !== "user") {
      onToast?.("这是后台接续处理，请在任务操作中选择“从这里新建对话”，或发送消息说明需要核对的内容");
      return;
    }
    const targetSessionId = sessionId;
    retryingSessionsRef.current.add(targetSessionId);
    setRetryingSessions(new Set(retryingSessionsRef.current));
    setHistoryAction(null);
    try {
      // A rejected Send Now can have an error notice but no user echo. Its
      // preceding user bubble belongs to a different, possibly cancelled turn.
      if (lastReply?.retryQueueItemId) {
        if (kind !== "retry" || !lastReply.promptId || !onRetrySend) return;
        const expectedRecipient = useMessageQueueStore.getState().prepareRetry(targetSessionId, lastReply.retryQueueItemId);
        if (!expectedRecipient) {
          onToast?.("无法重试这条消息，请检查待发送队列。");
          return;
        }
        if (await onPrepareRetry?.(targetSessionId) === false) return;
        if (!recipientMatches(targetSessionId, expectedRecipient)) {
          onToast?.("接收方已变化，请在待发送队列中核对后恢复。");
          return;
        }
        if (!await onRetrySend({
          kind: "retryQueued",
          expectedRecipient,
          sessionId: targetSessionId,
          failedPromptId: lastReply.promptId,
          recoveryQueueItemId: lastReply.retryQueueItemId,
        })) onToast?.("无法重试这条消息，请检查待发送队列。");
        return;
      }
      const lastUserIndex = messages.map((message) => message.role).lastIndexOf("user");
      const lastUserMsg = lastUserIndex >= 0 ? messages[lastUserIndex] : undefined;
      if (!lastUserMsg || lastReply?.promptId && lastUserMsg.promptId && lastUserMsg.promptId !== lastReply.promptId) {
        onToast?.("没有可重试的消息");
        return;
      }
      const userText = lastUserMsg.parts
        .filter((p) => p.kind === "text")
        .map((p) => p.text)
        .join("\n");
      const userAttachments = lastUserMsg.attachments ?? [];
      if (!userText.trim() && userAttachments.length === 0 && !lastUserMsg.replyQuotes?.length) return;

      const prepared = await onPrepareRetry?.(targetSessionId);
      if (prepared === false) return;
      const checkRetryState = () => {
        const current = useSessionStore.getState();
        const transcript = current.transcripts?.[targetSessionId];
        const currentMessages = transcript?.messages
          ?? (current.sessionId === targetSessionId ? current.messages : undefined);
        const currentUser = currentMessages?.[currentMessages.map((message) => message.role).lastIndexOf("user")];
        if (current.sessionId === targetSessionId && retryBlockedRef.current
          || useContinuationStore.getState().pending[targetSessionId]
          || transcript?.streamingMessageId || transcript?.pendingSendNowPromptId
          || transcript?.control?.phase === "pausing" || transcript?.control?.phase === "stopping"
          || currentMessages && currentUser?.id !== lastUserMsg.id) {
          throw new Error("任务状态已变化，请稍后重试；原回复已保留");
        }
        return { user: currentUser ?? lastUserMsg, messages: currentMessages ?? messages };
      };
      checkRetryState();

      // Rewind the conversation to the last user prompt (conversation only —
      // don't touch files), which drops the assistant turn we're regenerating.
      const points = await rewindPoints(targetSessionId);
      const { user: retryUser, messages: currentMessages } = checkRetryState();
      const retryAttachments = retryUser.attachments ?? userAttachments;
      // A preview is truncated and can be identical across different turns.
      // Only Runtime's canonical prompt index authorizes deleting a turn.
      const targetPoint = retryUser.promptIndex === undefined ? undefined
        : points.find((point) => point.promptIndex === retryUser.promptIndex);
      const latestPointIndex = points.reduce((latest, point) => Math.max(latest, point.promptIndex), -1);
      if (targetPoint && targetPoint.promptIndex !== latestPointIndex) {
        throw new Error("本轮之后已有新的任务记录，原回复已保留。请重新打开任务后重试。");
      }
      if (!targetPoint) {
        if (points.length === 0 && kind !== "retry") {
          throw new Error(
            kind === "regenerate"
              ? "暂时无法替换这条回复，原回复已保留。请稍后重试。"
              : "暂时无法安全重新执行，原执行记录已保留。请发起新任务。",
          );
        }
        const userIndex = currentMessages.findIndex((message) => message.id === retryUser.id);
        const reply = currentMessages.slice(userIndex + 1);
        const noWork = reply.length > 0 && reply.every((message) => message.role === "assistant"
          && message.complete && message.parts.every((part) => part.kind !== "tool_call" && !part.text.trim()));
        const previousIndex = currentMessages.slice(0, userIndex).reduce((latest, message) =>
          message.role === "user" && message.promptIndex !== undefined ? Math.max(latest, message.promptIndex) : latest, -1);
        const notAdmitted = retryUser.promptIndex !== undefined
          ? latestPointIndex < retryUser.promptIndex
          : latestPointIndex <= previousIndex;
        if (kind !== "retry" || !noWork || !notAdmitted) {
          throw new Error("本轮记录尚未同步，原请求已保留。请重新打开任务后重试。");
        }
        const displayText = userText || (retryUser.replyQuotes?.length ? "" : "请分析附件。");
        useSessionStore.getState().discardMessagesFrom(targetSessionId, lastUserMsg.id);
        const accepted = await (onRetrySend
          ? onRetrySend({
              sessionId: targetSessionId,
              displayText,
              promptText: retryUser.agentText ?? (displayText || "请参考引用内容。"),
              attachments: retryAttachments,
              ...(retryUser.replyQuotes?.length ? { replyQuotes: retryUser.replyQuotes } : {}),
              kind,
            })
          : retryUser.replyQuotes?.length
            ? onSend(displayText, retryAttachments, undefined, undefined, undefined, undefined, retryUser.replyQuotes)
            : onSend(displayText, retryAttachments));
        if (accepted === false) {
          throw new Error("未能启动重试，请确认当前模型可用后再试。");
        }
        return;
      }
      const execution = await rewindExecute(
        targetSessionId,
        targetPoint.promptIndex,
        "conversation_only",
        true,
      );
      await onRewound?.(targetSessionId);
      const displayText = userText || (retryUser.replyQuotes?.length ? "" : "请分析附件。");
      const restoredTransport = execution.promptText
        ? stripAttachmentTransportContext(execution.promptText)
        : undefined;
      const restoredPromptText = restoredTransport
        && retryAttachments.length > 0
        && restoredTransport.attachments.length > 0
        ? restoredTransport.text
        : execution.promptText;
      const accepted = await (onRetrySend
        ? onRetrySend({
            sessionId: targetSessionId,
            displayText,
            promptText: restoredPromptText ?? retryUser.agentText ?? (displayText || "请参考引用内容。"),
            attachments: retryAttachments,
            ...(retryUser.replyQuotes?.length ? { replyQuotes: retryUser.replyQuotes } : {}),
            kind,
          })
        : retryUser.replyQuotes?.length
          ? onSend(displayText, retryAttachments, undefined, undefined, undefined, undefined, retryUser.replyQuotes)
          : onSend(displayText, retryAttachments));
      if (accepted === false) {
        throw new Error("回复已准备重试，但当前模型未能启动。请重试本轮请求。");
      }
      if (useSessionStore.getState().sessionId !== targetSessionId) onToast?.("已在原任务中继续执行");
    } finally {
      retryingSessionsRef.current.delete(targetSessionId);
      setRetryingSessions(new Set(retryingSessionsRef.current));
    }
  }, [sessionId, streaming, messages, onPrepareRetry, onRetrySend, onSend, onRewound, onToast]);

  const replacingTurn = Boolean(sessionId && retryingSessions.has(sessionId)) || continuing;

  const handleRetry = useCallback((kind: MessageRetryKind) => {
    if (kind === "reexecute") {
      const lastUserIndex = messages.map((message) => message.role).lastIndexOf("user");
      const tools = messages
        .slice(lastUserIndex + 1)
        .flatMap((message) => message.parts)
        .filter((part): part is Extract<(typeof messages)[number]["parts"][number], { kind: "tool_call" }> => (
          part.kind === "tool_call"
        ));
      const toolSummary = [...new Set(tools.map((part) => part.toolCall.title).filter(Boolean))]
        .slice(0, 3)
        .join("、");
      requestConfirmation({
        title: "重新执行本轮任务？",
        description: (
          <div className="retry-confirmation">
            <p>
              本轮调用了 {tools.length} 次工具
              {toolSummary ? `（${toolSummary}${tools.length > 3 ? "等" : ""}）` : ""}。
              重新执行可能再次修改文件、运行命令或触发外部操作。
            </p>
            <p>将从当前工作区状态开始，已有修改不会撤销。</p>
          </div>
        ),
        confirmLabel: "重新执行",
        cancelLabel: "取消",
        danger: true,
        action: () => performRetry(kind),
      });
      return;
    }

    void performRetry(kind).catch((error) => {
      const action = kind === "regenerate" ? "重新生成" : "重试";
      onToast?.(`${action}失败：${friendlyError(error)}`);
    });
  }, [messages, onToast, performRetry, requestConfirmation]);

  const [documentEdit, setDocumentEdit] = useState<DocumentEditContext | null>(null);
  const activeDocumentEdit = documentEdit?.sessionId === sessionId ? documentEdit : null;
  const [inlineDocumentRequest, setInlineDocumentRequest] = useState<InlineDocumentRequest | null>(null);
  const [rewritingDocument, setRewritingDocument] = useState(false);
  const submittingDocument = useRef(false);
  useEffect(() => { setDocumentEdit(null); setInlineDocumentRequest(null); }, [sessionId]);

  // ---- Phase 2/3: tool detail + artifacts side panel ----
  const panelOpen = workspaceView !== null;
  const chatRoot = useRef<HTMLDivElement>(null);
  const chatMainRef = useRef<HTMLDivElement>(null);
  const chatWidth = useElementSize(chatMainRef, "width");
  const [summaryContainer, setSummaryContainer] = useState<HTMLDivElement | null>(null);
  const [workspaceSummaryContainer, setWorkspaceSummaryContainer] = useState<HTMLDivElement | null>(null);
  const [workspaceSummaryTrigger, setWorkspaceSummaryTrigger] = useState<HTMLDivElement | null>(null);
  const [activeWorkspaceFile, setActiveWorkspaceFile] = useState<string>();
  const dismissTaskProgress = useCallback(() => setTaskView(null), []);
  const groupDrawer = useProjectDrawer(chatRoot);
  const panelMode: ToolSidePanelMode = panelOpen ? workspaceView as ToolSidePanelMode : "artifacts";
  const [activeTool, setActiveTool] = useState<ToolCallView | null>(null);
  const [previewRequest, setPreviewRequest] = useState<{ path: string; artifact?: SessionArtifact; sessionId: string | null; sequence: number } | null>(null);
  const workspaceSelectionRef = useRef({tool: activeTool, preview: previewRequest});
  workspaceSelectionRef.current = {tool: activeTool, preview: previewRequest};
  const previewSequence = useRef(0);
  const [browserRequest, setBrowserRequest] = useState<BrowserOpenRequest & { sessionId: string }>();
  const consumeBrowserRequest = useCallback((sequence: number) => {
    setBrowserRequest(current => current?.sequence === sequence ? undefined : current);
  }, []);
  const [workspaceNavigationId, setWorkspaceNavigationId] = useState(0);
  const previewPath = previewRequest?.sessionId === sessionId ? previewRequest?.path ?? null : null;

  const lastMessage = messages[messages.length - 1];
  const completedReply = !streaming && lastMessage?.complete ? lastMessage.id : undefined;
  const [exportArtifacts, setExportArtifacts] = useState<{ sessionId: string; items: SessionArtifact[] } | null>(null);
  const restoredArtifacts = useMemo(() => sessionId
    ? loadTaskArtifacts().filter(item => item.sessionId === sessionId && item.restoredCopy)
    : [], [sessionId]);
  useEffect(() => {
    let active = true;
    let generation = 0;
    const load = (event?: Event) => {
      // History focus changes before agent_recover_session binds the native cwd.
      // The existing model/loading guard turns false only after load settles.
      if (!sessionId || modelLoading) return;
      if (event && ((event as CustomEvent).detail?.source !== "document-export"
        || (event as CustomEvent).detail?.sessionId !== sessionId)) return;
      const request = ++generation;
      void Promise.allSettled([
        loadSessionDocumentArtifacts(sessionId),
        loadObservedOutputs(sessionId),
      ]).then(([receipts, changes]) => {
        if (!active || request !== generation) return;
        if (receipts.status === "rejected") onToast?.(`无法加载会话成果：${String(receipts.reason).replace(/^Error:\s*/, "")}`);
        if (changes.status === "rejected") console.warn("无法读取文件变更", changes.reason);
        setExportArtifacts(previous => {
          const cached = previous?.sessionId === sessionId ? previous.items : [];
          return { sessionId, items: [
            ...(receipts.status === "fulfilled" ? receipts.value : cached.filter(item => item.kind === "document_export")),
            ...(changes.status === "fulfilled" ? changes.value : cached.filter(item => item.kind === "observed_output")),
          ] };
        });
      });
    };
    load();
    window.addEventListener(ARTIFACT_CATALOG_EVENT, load);
    return () => { active = false; window.removeEventListener(ARTIFACT_CATALOG_EVENT, load); };
  }, [sessionId, modelLoading, streaming, completedReply, onToast]);
  const { artifacts: collectedArtifacts, hasSessionPlan, hiddenArtifactIds } = useMemo(() => {
    const registered = exportArtifacts?.sessionId === sessionId ? exportArtifacts.items : [];
    const justExported = previewRequest?.sessionId === sessionId && previewRequest.artifact?.kind === "document_export" &&
      previewRequest.artifact.verifiedOutput ? [previewRequest.artifact] : [];
    return collectSessionOutputs(messages, cwd, [...restoredArtifacts, ...registered, ...justExported], sessionId ?? undefined);
  }, [messages, exportArtifacts, restoredArtifacts, sessionId, cwd, previewRequest]);
  const { artifacts, missingArtifactIds, suppressedArtifactIds } = useSessionArtifactAvailability(
    collectedArtifacts, workspaceOwner, cwd, !modelLoading, !streaming && !sendNowPending, hiddenArtifactIds,
  );
  const hasVisiblePlan = hasSessionPlan || Boolean(plan && (plan.entries.length > 0 || planRevisionDirty)
    || planApproval?.sessionId === sessionId && planApproval);
  const deliverables = useMemo(() => {
    const outputs = exportArtifacts?.sessionId === sessionId ? exportArtifacts?.items ?? [] : [];
    return listSessionDeliverables(artifacts, new Set(outputs.filter(item => item.kind === 'document_export').map(item => artifactFileKey(item.path, cwd))), cwd).sort((a,b) => (b.producedAt ?? 0) - (a.producedAt ?? 0));
  }, [artifacts, cwd, exportArtifacts, sessionId]);
  const summaryDeliverables = useMemo(() => listSessionSummaryDeliverables(artifacts), [artifacts]);

  const deliveryCards = useMemo(() => {
    const review = exportArtifacts?.sessionId === sessionId
      ? exportArtifacts.items.filter(item => item.pendingVerification) : [];
    return groupDeliveries([...deliverables, ...review], messages, cwd);
  }, [deliverables, exportArtifacts, sessionId, messages, cwd]);
  const artifactCatalogRef = useRef(artifacts);
  artifactCatalogRef.current = artifacts;
  // Keep existing Markdown renders stable while a reply streams without changing its outputs.
  const completedArtifactPaths = artifacts.filter(item => item.status === "completed").map(item => item.id);
  const markdownArtifactPathsRef = useRef(completedArtifactPaths);
  if (!shallow(markdownArtifactPathsRef.current, completedArtifactPaths)) {
    markdownArtifactPathsRef.current = completedArtifactPaths;
  }
  const markdownArtifactPaths = markdownArtifactPathsRef.current;

  // Restore only the selected session's view; tool and preview payloads never cross sessions.
  useLayoutEffect(() => {
    const restored = getWorkspacePresentation(workspaceOwner, "open") === true ? restoredWorkspace(workspaceOwner) ?? "start" : null;
    workspaceViewRef.current = restored;
    setWorkspaceView(restored);
    setTaskView(null);
    setHistoryAction(null);
    setActiveTool(null);
    setPreviewRequest(null);
  }, [workspaceOwner]);

  useEffect(() => {
    if (subagentScrollRestore?.parentSessionId === sessionId) {
      setTaskView("subagents");
    }
  }, [sessionId, subagentScrollRestore?.sequence]);
  const liveMap = useSubagentStore(s => sessionId ? s.bySession[sessionId] : undefined);
  const liveSubagents = useMemo(() => Object.values(liveMap ?? {}), [liveMap]);
  const hasSubagentProgress = useMemo(() => liveSubagents.length > 0 || deriveSubagents(messages).length > 0, [liveSubagents, messages]);
  const hasExecutionProgress = hasSubagentProgress || (Boolean(sessionId) && backgroundTaskOwner === sessionId);
  const defaultTaskView: TaskProgressView | null = hasVisiblePlan ? "plan" : hasExecutionProgress ? "subagents" : null;
  const taskView = requestedTaskView && ((requestedTaskView === "plan" ? hasVisiblePlan : hasExecutionProgress)
    ? requestedTaskView : defaultTaskView);
  const planOpen = taskView === "plan";
  if (taskView) visitedTaskViews.current.views.add(taskView);
  const conversationTurns = useMemo(() => buildConversationTurns(messages, questions, liveSubagents), [messages, questions, liveSubagents]);
  const searchable = messages.some(m => m.parts.some(p => p.kind === "text" && p.text.trim()));
  const hasContent = messages.some(m => m.parts.length > 0 || m.attachments?.length || m.replyQuotes?.length);
  const [undoableEmptySession, setUndoableEmptySession] = useState<string | null>(null);
  useEffect(() => {
    setUndoableEmptySession(null);
    if (!sessionId || hasContent || historyDisabled) return;
    let stale = false;
    void rewindUndoPreview(sessionId).then(preview => {
      if (!stale && preview) setUndoableEmptySession(sessionId);
    }).catch(() => {});
    return () => { stale = true; };
  }, [hasContent, historyDisabled, sessionId]);
  const awaitingPlan = planApproval?.sessionId === sessionId;
  const attentionItems = [
    ...(awaitingDecision ? [{ kind: "permission" as const, label: "待审批" }] : []),
    ...(awaitingQuestion ? [{ kind: "question" as const, label: "待回复" }] : []),
    ...(awaitingPlan ? [{ kind: "plan" as const, label: "待确认计划" }] : []),
  ];
  const selectedAttention = promotedPermission ? "permission" : attentionChoice?.sessionId === sessionId
    && attentionItems.some(item => item.kind === attentionChoice.kind)
    ? attentionChoice.kind : attentionItems[0]?.kind;
  const { prediction, dismiss: dismissPrediction } = usePromptPrediction({
    sessionId, messages, draft, models,
    busy: taskRunning || Boolean(sendNowPending || replacingTurn || cancellationPending || continuationPending
      || awaitingQuestion || awaitingDecision || awaitingPlan || control || draftOnly || !apiReady
      || modelLoading || error || !workspace.available || workspace.busy || hasReplyQuotes),
  });
  // A terminal runtime error belongs beside its reply. Other errors (workspace,
  // loading, cancellation, etc.) keep their existing dedicated banner.
  const errorBelongsToTurn = error && terminalMessage && terminalMessage === messages[messages.length - 1]
    && (runtimeErrorContext
      ? runtimeErrorContext.sessionId === sessionId && runtimeErrorContext.promptId === terminalMessage.promptId
      : terminalMessage.agentResult?.trim() === error.trim());
  const inlineRuntimeError = errorBelongsToTurn && terminalMessage
    && ["runtime", "environment"].includes(getExecutionNotice(terminalMessage, streaming, error ?? undefined)?.kind ?? "") ? error ?? undefined : undefined;

  const scrollContent = useMemo(() => ({ messages: displayMessages, assistantUpdates, end: mainPage.end }),
    [displayMessages, assistantUpdates, mainPage.end]);
  const {
    scrollRef,
    contentRef,
    showJumpToLatest,
    pauseFollowing,
    scrollToBottom,
  } = useStickToBottom({
    contentVersion: scrollContent,
    streaming,
    sessionId,
  });
  const goToLatest = useCallback(() => {
    mainPage.latest();
    scrollToBottom();
  }, [mainPage.latest, scrollToBottom]);
  const sendAndFollow = async (send: typeof onSend, ...args: Parameters<typeof onSend>) => {
    const accepted = await send(...args);
    if (accepted !== false && useSessionStore.getState().sessionId === sessionId) goToLatest();
    return accepted;
  };
  const documentAgentDisabled = !workspace.available || !workspace.canSend || workspace.busy || taskRunning ||
    Boolean(sendNowPending || control || cancellationPending || awaitingQuestion || awaitingDecision || awaitingPlan ||
      !apiReady || modelLoading || draftOnly || replacingTurn || continuationPending);
  const inlineDocumentDisabled = !workspace.available || !workspace.canSend || workspace.busy || !apiReady || modelLoading || draftOnly;
  const sendInlineDocumentFeedback = async (context: DocumentEditContext, instruction: string) => {
    if (inlineDocumentDisabled || submittingDocument.current || useSessionStore.getState().sessionId !== context.sessionId) return false;
    const quotaError = manualSendQuotaError();
    if (quotaError) throw new Error(quotaError);
    submittingDocument.current = true;
    setInlineDocumentRequest({ context });
    setRewritingDocument(true);
    try {
      const edited = await rewriteDocument(context, instruction, modelId);
      if (edited.revision === context.revision) throw new Error("这次没有改动文字，可调整要求后重试");
      return true;
    } finally {
      setInlineDocumentRequest(null);
      submittingDocument.current = false;
      setRewritingDocument(false);
    }
  };
  const sendInlineFileFeedback = async (path: string, content: string, selection: FilePreviewSelection, instruction: string) => {
    if (!sessionId || inlineDocumentDisabled || submittingDocument.current || useSessionStore.getState().sessionId !== sessionId) {
      throw new Error("当前无法提交修改，请重试");
    }
    const quotaError = manualSendQuotaError();
    if (quotaError) throw new Error(quotaError);
    submittingDocument.current = true;
    setRewritingDocument(true);
    try {
      const receipt = await rewritePreviewFile(sessionId, path, content, selection, instruction, modelId);
      if (receipt.export) window.dispatchEvent(new CustomEvent(ARTIFACT_CATALOG_EVENT, { detail: { sessionId, source: "document-export" } }));
    } finally {
      submittingDocument.current = false;
      setRewritingDocument(false);
    }
  };
  const sendComposerMessage = async (text: string, attachments: string[] = [], replyQuotes?: ReplyQuote[], documentReading?: AssistantDocumentReading) => {
    if (documentReading && !activeDocumentEdit) {
      if (replyQuotes?.length) {
        onToast?.("阅读附件时请先移除其他会话引用，或将问题分开发送");
        return false;
      }
      return sendAndFollow(onSend, text, attachments, undefined, undefined, undefined, undefined, undefined, documentReading);
    }
    let promptText: string | undefined;
    if (activeDocumentEdit) {
      let context = activeDocumentEdit;
      if (context.comment) {
        const instruction = context.comment.instruction;
        context = await refreshDocumentEdit(context);
        text = text.trim() || instruction;
      } else {
        await documentSession(context.sessionId, context.path).flush();
      }
      if (useSessionStore.getState().sessionId !== activeDocumentEdit.sessionId) return false;
      promptText = documentEditPrompt(context, text || "请参考引用内容。");
    }
    const accepted = replyQuotes?.length
      ? await sendAndFollow(onSend, text, attachments, undefined, promptText, undefined, undefined, replyQuotes)
      : promptText === undefined ? await sendAndFollow(onSend, text, attachments)
        : await sendAndFollow(onSend, text, attachments, undefined, promptText);
    if (accepted !== false && activeDocumentEdit) setDocumentEdit(current => current === activeDocumentEdit ? null : current);
    return accepted;
  };
  const submitWithReplyQuotes = async (submit: (quotes?: ReplyQuote[]) => boolean | void | Promise<boolean | void>) => {
    const sessions = useSessionsStore.getState();
    const quotes = sessionId ? sessions.draftReplyQuotes[sessionId] : undefined;
    if (!sessionId || !quotes?.length) return submit();

    const accepted = await submit(quotes.map(({ text, source }) => source ? { text, source } : text));
    if (accepted !== false) {
      const sent = new Set(quotes.map(quote => quote.id));
      sessions.updateDraftReplyQuotes(sessionId, current => current.filter(quote => !sent.has(quote.id)));
    }
    return accepted;
  };
  const sendQueuedMessage = streaming ? onSendNow : onSend;
  const inlineSendDisabled = retryBlocked || taskRunning || replacingTurn || cancellationPending
    || continuationPending || !apiReady;
  const sendSavedEdit = async (getRecovery: () => string | undefined) => {
    if (!sessionId || !onPrepareRetry || !onRetrySend || inlineSendDisabled) return false;
    const history = useSessionStore.getState().messages;
    const canSend = () => canExecuteHistory() && !retryBlockedRef.current
      && !cancelRequests.current.has(sessionId) && useSessionStore.getState().messages === history;
    if (!canSend() || retryingSessionsRef.current.has(sessionId)) return false;

    retryingSessionsRef.current.add(sessionId);
    setRetryingSessions(new Set(retryingSessionsRef.current));
    setHistoryAction(null);
    try {
      if (await onPrepareRetry(sessionId) === false) return false;
      if (!canSend()) throw new Error("对话已有变化，请重新打开这条消息再编辑。");
      const queue = useMessageQueueStore.getState();
      const recovery = getRecovery();
      if (!recovery) return false;
      const item = queue.getQueue(sessionId).find(row => row.id === recovery);
      if (item?.status !== "paused" || item.recovery === "failed" || item.recovery === "uncertain") return false;
      let continuation;
      if (item.pendingConversationEdit) {
        if (!cwd || !onForked) throw new Error("无法确认新对话的工作目录，请重新打开当前任务。");
        continuation = await sessionContinue(sessionId, cwd, { ...item.pendingConversationEdit, beforePrompt: true });
      }
      const targetId = continuation?.session.sessionId ?? sessionId;
      if (continuation && !queue.moveConversationEdit(sessionId, targetId, recovery)) {
        throw new Error("新对话已创建，编辑稿未能转入。请检查当前对话的待发送队列后重试。");
      }
      try {
        if (continuation) {
          await onForked?.(targetId, sessionId, cwd, continuation.session);
          if (continuation.warnings.length) onToast?.(continuation.warnings.join("。"));
        }
        if (await onRetrySend({ sessionId: targetId, displayText: item.text, promptText: item.text, attachments: item.attachments ?? [], kind: "edit",
          recoveryQueueItemId: recovery, ...(item.editTarget ? { editTarget: item.editTarget } : {}),
          ...(continuation ? { branchCwd: continuation.session.cwd ?? cwd } : {}) }) === false) {
          throw new Error("任务状态已变化，未能启动回复。");
        }
      } catch (error) {
        if (!continuation) throw error;
        onToast?.(`${friendlyError(error)} 编辑稿已保存在接续对话的待发送队列中。`);
        return true;
      }
      if (useSessionStore.getState().sessionId === targetId) {
        if (targetId === sessionId) goToLatest();
        else scrollToBottom();
      }
      return true;
    } finally {
      retryingSessionsRef.current.delete(sessionId);
      setRetryingSessions(new Set(retryingSessionsRef.current));
    }
  };
  const sendEditedMessage = async (messageId: string, text: string, attachments: string[]) => {
    if (!sessionId || editingMessage?.sessionId !== sessionId || editingMessage.messageId !== messageId) return false;
    const source = useSessionStore.getState().messages.find(message => message.id === messageId && message.role === "user");
    if (!source) return false;
    return sendSavedEdit(() => {
      const queue = useMessageQueueStore.getState();
      const recovery = editingMessage.recoveryQueueItemId;
      if (recovery) {
        const saved = queue.getQueue(sessionId).find(item => item.id === recovery);
        if (saved?.status !== "paused" || saved.recovery || !queue.update(sessionId, recovery, text, attachments)) {
          throw new Error("编辑稿状态已变化，请先检查当前对话的待发送队列。");
        }
        return recovery;
      }
      const document = documentEditFromPrompt(sessionId, source.agentText);
      const editTarget = !document && source.promptId && validPromptIndex(source.promptIndex)
        ? { targetPromptIndex: source.promptIndex, sourcePromptId: source.promptId } : undefined;
      if (!document && !editTarget) throw new Error("该消息缺少可编辑的历史记录，请重新打开对话。");
      const id = source.replyQuotes?.length
        ? queue.enqueue(sessionId, text, attachments, document, "paused", undefined, editTarget, source.replyQuotes)
        : queue.enqueue(sessionId, text, attachments, document, "paused", undefined, editTarget);
      setEditingMessage(current => current === editingMessage
        ? { ...current, recoveryQueueItemId: id } : current);
      return id;
    });
  };
  const resumeEditedMessage = async (id: string) => {
    if (!sessionId) return false;
    try {
      const accepted = await sendSavedEdit(() => useMessageQueueStore.getState()
        .getQueue(sessionId).find(item => item.id === id && (item.editTarget || item.pendingConversationEdit))?.id);
      if (accepted && editingMessage?.recoveryQueueItemId === id) {
        saveInlineMessageDraft(editingMessage.sessionId, editingMessage.draftKey);
        setEditingMessage(current => current?.recoveryQueueItemId === id ? undefined : current);
      }
      return accepted;
    } catch (error) {
      onToast?.(friendlyError(error));
      return false;
    }
  };
  const transitionWorkspace = useCallback((next: WorkspaceView | null) => {
    if (workspaceViewRef.current === next) return;
    workspaceViewRef.current = next;
    saveWorkspacePresentation(workspaceOwner, "open", next !== null);
    if (next && next !== "tool") saveWorkspacePresentation(workspaceOwner, "view", next);
    setWorkspaceView(next);
  }, [workspaceOwner]);

  const lastBrowserRun = useRef<string | null>(null);
  useEffect(() => {
    const status = automation.status;
    if (!sessionId || status?.sessionId !== sessionId || !status.browserRunning || !computerTaskRunning(status)) return;
    if (status.mode !== "browser_use" && !status.task?.currentTool?.startsWith("browser_")) return;
    const run = `${sessionId}:${status.task?.runId ?? status.task?.promptId ?? status.task?.generation}`;
    if (lastBrowserRun.current === run) return;
    lastBrowserRun.current = run;
    transitionWorkspace("browser");
  }, [automation.status, sessionId, transitionWorkspace]);

  type WorkspaceFrame = { view: WorkspaceView | null; tool: ToolCallView | null; path?: string; artifact?: SessionArtifact };
  const workspaceTrail = useRef<WorkspaceFrame[]>([]);
  const [workspaceTrailDepth, setWorkspaceTrailDepth] = useState(0);
  useLayoutEffect(() => { workspaceTrail.current = []; setWorkspaceTrailDepth(0); }, [sessionId]);
  const pushWorkspaceFrame = useCallback(() => {
    const selection = workspaceSelectionRef.current;
    workspaceTrail.current.push({ view: workspaceViewRef.current, tool: selection.tool,
      path: selection.preview?.sessionId === sessionId ? selection.preview.path : undefined,
      artifact: selection.preview?.sessionId === sessionId ? selection.preview.artifact : undefined });
    if (workspaceTrail.current.length > 20) workspaceTrail.current.shift();
    setWorkspaceTrailDepth(workspaceTrail.current.length);
  }, [sessionId]);
  const handleOpenTool = useCallback((tc: ToolCallView) => {
    if (projectGroup?.panel) projectGroup.onClose();
    if (workspaceViewRef.current !== "tool" || workspaceSelectionRef.current.tool?.toolCallId !== tc.toolCallId) pushWorkspaceFrame();
    setActiveTool(tc);
    setPreviewRequest(null);
    transitionWorkspace("tool");
  }, [projectGroup, pushWorkspaceFrame, transitionWorkspace]);
  const openTaskProgress = useCallback((view: TaskProgressView) => {
    if (scrollRef.current?.closest(".chatview")?.querySelector(".tool-side-panel--maximized:not([hidden])")) transitionWorkspace(null);
    setTaskView(view);
  }, [scrollRef, transitionWorkspace]);
  const openSessionPlan = useCallback((path: string) => {
    if (!hasSessionPlan || sessionPlanOwner(path, cwd) !== sessionId?.toLowerCase()) return;
    return () => openTaskProgress("plan");
  }, [cwd, hasSessionPlan, openTaskProgress, sessionId]);
  const handleSelectArtifact = useCallback((artifact: SessionArtifact, sourceOnly = false, preferArtifactView = false) => {
    if (projectGroup?.panel) projectGroup.onClose();
    const showPlan = openSessionPlan(artifact.path);
    if (showPlan) {
      showPlan();
      return;
    }
    const current = workspaceViewRef.current;
    if (current === "tool") pushWorkspaceFrame();
    // The native browser serves relative assets only from the bound workspace.
    // External HTML goes through the single-file preview and its authorization.
    if (!sourceOnly && !artifact.restoredCopy && sessionId && browserPanel?.artifacts !== false && /\.html?$/i.test(artifact.path)
      && cwd && relativeToWorkspace(cwd, artifactFileKey(artifact.path, cwd)) && "__TAURI_INTERNALS__" in window) {
      setBrowserRequest({ sessionId, kind: "artifact", path: artifact.path, sequence: ++previewSequence.current });
      transitionWorkspace("browser");
      return;
    }
    setPreviewRequest({ path: artifact.path, artifact, sessionId, sequence: ++previewSequence.current });
    const catalogued = artifact.verifiedOutput || artifactCatalogRef.current.some(item => artifactFileKey(item.path, cwd) === artifactFileKey(artifact.path, cwd));
    transitionWorkspace(!preferArtifactView && current === "fileTree" ? "fileTree" : catalogued ? "artifacts" : "fileTree");
  }, [browserPanel?.artifacts, cwd, openSessionPlan, projectGroup, pushWorkspaceFrame, sessionId, transitionWorkspace]);
  const markdownConfig = useMemo(() => {
    const previewablePaths = new Set(markdownArtifactPaths);
    return createMarkdownHostConfig({
      cwd,
      sessionId,
      onToast,
      openFilePreview: sessionId && (previewablePaths.size || hasSessionPlan) ? path => {
        const showPlan = openSessionPlan(path);
        if (showPlan) return showPlan;
        const key = artifactFileKey(path, cwd);
        if (!previewablePaths.has(key)) return;
        return () => {
          const artifact = artifactCatalogRef.current.find(item => item.id === key && item.status === "completed");
          if (artifact) handleSelectArtifact(artifact);
        };
      } : undefined,
      onOpenWeb: sessionId && browserPanel?.web !== false && typeof window !== "undefined" && "__TAURI_INTERNALS__" in window ? url => {
        setBrowserRequest({ sessionId, kind: "open", url, sequence: ++previewSequence.current });
        transitionWorkspace("browser");
      } : undefined,
    });
  }, [browserPanel?.web, cwd, handleSelectArtifact, hasSessionPlan, markdownArtifactPaths, onToast,
    openSessionPlan, sessionId, transitionWorkspace]);
  const handleWorkspaceBack = () => {
    const previous = workspaceTrail.current.pop();
    setWorkspaceTrailDepth(workspaceTrail.current.length);
    if (!previous) return;
    setActiveTool(previous.tool);
    setPreviewRequest(previous.path ? { path: previous.path, artifact: previous.artifact, sessionId, sequence: ++previewSequence.current } : null);
    transitionWorkspace(previous.view);
  };
  const handleWorkspaceCategory = (next: ToolSidePanelMode) => {
    workspaceTrail.current = [];
    setWorkspaceTrailDepth(0);
    transitionWorkspace(next);
  };
  // A rewind can remove the inspected operation; stale tool payloads must not survive it.
  useEffect(() => {
    if (!activeTool) return;
    const fresh = findToolCall(messages, activeTool.toolCallId);
    if (fresh) {
      if (fresh !== activeTool) setActiveTool(fresh);
    } else {
      setActiveTool(null);
      workspaceTrail.current = [];
      setWorkspaceTrailDepth(0);
      if (workspaceViewRef.current === "tool") transitionWorkspace("start");
    }
  }, [messages, activeTool, transitionWorkspace]);
  const jumpToQuestion = useCallback((messageId: string) => {
    if (inheritedIds.has(messageId)) {
      expandHistory(true);
      inheritedPage.reveal(messageId);
    } else mainPage.reveal(messageId);
    pauseFollowing();
    if (jumpHighlightTimerRef.current !== null) window.clearTimeout(jumpHighlightTimerRef.current);
    setJumpTargetId(messageId);
    const align = () => {
      if (useSessionStore.getState().sessionId !== sessionId) return;
      const row = Array.from(scrollRef.current?.querySelectorAll<HTMLElement>("[data-msg-id]") ?? [])
        .find(node => node.dataset.msgId === messageId);
      if (!row) return false;
      row.focus({ preventScroll: true });
      row.scrollIntoView?.({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
      return true;
    };
    if (!align()) requestAnimationFrame(align);
    jumpHighlightTimerRef.current = window.setTimeout(() => {
      setJumpTargetId(null);
      jumpHighlightTimerRef.current = null;
    }, 2200);
  }, [pauseFollowing, scrollRef, inheritedIds, expandHistory, sessionId, inheritedPage.reveal, mainPage.reveal]);

  const handledConversationNavigation = useRef<number>();
  useEffect(() => {
    if (!conversationNavigation || conversationNavigation.sessionId !== sessionId || modelLoading
      || handledConversationNavigation.current === conversationNavigation.sequence) return;
    if (conversationNavigation.focusComposer) {
      handledConversationNavigation.current = conversationNavigation.sequence;
      goToLatest();
      scrollRef.current?.closest(".chatview")?.querySelector<HTMLTextAreaElement>(".echo-composer__input")?.focus({preventScroll:true});
      return;
    }
    if (!conversationNavigation.target) return;
    const anchor = continuationAnchor(messages, conversationNavigation.target);
    if (!anchor) {
      if (messages.length) {
        handledConversationNavigation.current = conversationNavigation.sequence;
        onToast?.("原接续位置已被回溯或删除，已打开原对话");
      }
      return;
    }
    handledConversationNavigation.current = conversationNavigation.sequence;
    jumpToQuestion(anchor);
  }, [conversationNavigation, sessionId, modelLoading, messages, jumpToQuestion, onToast, scrollRef, goToLatest]);

  const restoredSequenceRef = useRef<number | null>(null);
  const restoreFrameRef = useRef<number | null>(null);
  const restoreSubagentRow = useCallback((key: string) => {
    if (taskView !== "subagents" || !subagentScrollRestore || subagentScrollRestore.parentSessionId !== sessionId
      || restoredSequenceRef.current === subagentScrollRestore.sequence) return;
    if (restoreFrameRef.current !== null) window.cancelAnimationFrame(restoreFrameRef.current);
    restoreFrameRef.current = window.requestAnimationFrame(() => {
      restoreFrameRef.current = null;
      if (activeSessionRef.current !== sessionId) return;
      const viewport = taskPanelRef.current;
      const row = Array.from(viewport?.querySelectorAll<HTMLElement>("[data-subagent-key]") ?? [])
        .find(node => node.dataset.subagentKey === key);
      if (!viewport || !row || row.closest("[hidden]")) return;
      viewport.scrollTop = subagentScrollRestore.scrollTop;
      const actualOffset = row.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      viewport.scrollTop += actualOffset - subagentScrollRestore.rowOffset;
      restoredSequenceRef.current = subagentScrollRestore.sequence;
    });
  }, [sessionId, subagentScrollRestore, taskView]);
  useEffect(() => () => {
    if (restoreFrameRef.current !== null) window.cancelAnimationFrame(restoreFrameRef.current);
  }, []);
  useLayoutEffect(() => {
    if (subagentScrollRestore) restoreSubagentRow(subagentScrollRestore.subagentKey);
  }, [messages, restoreSubagentRow, subagentScrollRestore]);

  const openSubagentSession = useCallback((childSessionId: string, childCwd: string | undefined, subagentKey: string) => {
    if (!sessionId || !onOpenSubagentSession) return;
    const viewport = taskPanelRef.current;
    const row = Array.from(viewport?.querySelectorAll<HTMLElement>("[data-subagent-key]") ?? [])
      .find((node) => node.dataset.subagentKey === subagentKey);
    const rowOffset = viewport && row
      ? row.getBoundingClientRect().top - viewport.getBoundingClientRect().top
      : 0;
    return onOpenSubagentSession(childSessionId, childCwd, {
      parentSessionId: sessionId,
      parentCwd: cwd,
      subagentKey,
      scrollTop: viewport?.scrollTop ?? 0,
      rowOffset,
    });
  }, [cwd, onOpenSubagentSession, sessionId]);

  // 会话内查找使用与设置页相同的绑定。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.repeat && matchesShortcut("find", e)) {
        if (isGlobalShortcutBlocked()) return;
        if (messages.length > 0) {
          e.preventDefault();
          openFind();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [messages.length, openFind]);
  const findTextReader = useMemo(() => createMarkdownFindReader(markdownConfig), [markdownConfig]);
  const stableFindText = useMemo(() => new WeakMap<ChatMessage, { answer: string[]; process: string[] }>(),
    [assistantChat, findTextReader]);
  const normalizedFindQuery = findQuery.trim();
  const shouldIndexFind = findOpen && Boolean(normalizedFindQuery);
  const findText = useMemo(() => {
    if (!shouldIndexFind) return [];
    return displayMessages.flatMap(message => {
      if (message.role === "user" && (message.continuationOf || editingMessage?.messageId === message.id
        && editingMessage.sessionId === sessionId)) return [];
      const active = streaming && streamingMessageId === message.id && !message.complete;
      const native = message.role === "assistant"
        ? automationStatusForMessage(message, messages, automation.status, streaming)
        : undefined;
      let text = !active && !native ? stableFindText.get(message) : undefined;
      if (!text) {
        if (message.role === "assistant") {
          const groups = partitionAssistantParts(message.parts, {
            organizeProgress: true, includePublicProgress: assistantChat, active,
            execution: executionToolStates(message.parts.flatMap(part => part.kind === "tool_call" ? [part.toolCall] : []), !active, native),
          });
          text = {
            answer: groups.responseParts.flatMap(part => findTextReader(part.text)),
            process: assistantChat ? [] : groups.processParts.flatMap(part =>
              part.kind === "text" && part.phase !== "commentary" ? findTextReader(part.text) : []),
          };
        } else {
          text = { process: [], answer: message.parts.flatMap(part =>
            part.kind === "text" ? [stripInjectedUserContext(part.text)] : []) };
        }
        if (!active && !native) stableFindText.set(message, text);
      }
      return [{ id: message.id, ...text }];
    });
  }, [assistantChat, automation.status, displayMessages, editingMessage?.messageId, editingMessage?.sessionId,
    findTextReader, messages, sessionId, shouldIndexFind, stableFindText, streaming, streamingMessageId]);
  const { findOccurrences, findHitIds, findProcessIds } = useMemo(() => {
    const findOccurrences: FindOccurrence[] = [];
    const findHitIds = new Set<string>();
    const findProcessIds = new Set<string>();
    const highlight = createTextHighlighter(normalizedFindQuery);
    for (const { id, process, answer } of findText) {
      for (const [scope, nodes] of [["process", process], ["answer", answer]] as const) {
        let localIndex = 0;
        for (const text of nodes) {
          for (const segment of highlight(text)) {
            if (!segment.hit) continue;
            findOccurrences.push({ messageId: id, localIndex: localIndex++, scope });
            findHitIds.add(id);
            if (scope === "process") findProcessIds.add(id);
          }
        }
      }
    }
    return { findOccurrences, findHitIds, findProcessIds };
  }, [findText, normalizedFindQuery]);

  const findScroll = useRef<{ key: string; pending: boolean; behavior: ScrollBehavior }>();
  useLayoutEffect(() => {
    const root = scrollRef.current;
    root?.querySelectorAll(".find-hit-active").forEach(node => node.classList.remove("find-hit-active"));
    if (!findActive) {
      findScroll.current = undefined;
      return;
    }
    const key = JSON.stringify([sessionId, normalizedFindQuery, findActive]);
    if (findScroll.current?.key !== key) {
      const movingBetweenHits = Boolean(findScroll.current);
      const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      findScroll.current = { key, pending: true, behavior: movingBetweenHits && !reducedMotion ? "smooth" : "auto" };
    }
    const scroll = findScroll.current;
    const row = Array.from(root?.querySelectorAll<HTMLElement>("[data-msg-id]") ?? [])
      .find(node => node.dataset.msgId === findActive.messageId);
    if (!row && scroll.pending) {
      pauseFollowing();
      if (inheritedIds.has(findActive.messageId)) inheritedPage.reveal(findActive.messageId);
      else mainPage.reveal(findActive.messageId);
      return;
    }
    const matches = Array.from(row?.querySelectorAll<HTMLElement>(".find-hit") ?? [])
      .filter(hit => Boolean(hit.closest(".execution-process")) === (findActive.scope === "process"));
    const hit = matches[findActive.localIndex];
    if (!hit) return;
    hit.classList.add("find-hit-active");
    if (scroll.pending) {
      scroll.pending = false;
      pauseFollowing();
      hit.scrollIntoView?.({ behavior: scroll.behavior, block: "center" });
    }
  }, [findActive, findOccurrences, normalizedFindQuery, scrollRef, inheritedIds, sessionId,
    pauseFollowing, inheritedPage.reveal, mainPage.reveal]);
  const closeWorkspace = () => transitionWorkspace(null);
  const focusComposer = (pane: string, caret: "preserve" | "end" = "end") => {
    requestAnimationFrame(() => {
      if (useSessionStore.getState().sessionId !== sessionId) return;
      const root = scrollRef.current?.closest(".chatview")?.querySelector(pane);
      const input = root?.querySelector<HTMLTextAreaElement>(".echo-composer__input:not(:disabled)");
      input?.focus({ preventScroll: true });
      if (input && caret === "end") input.setSelectionRange(input.value.length, input.value.length);
    });
  };
  const appendWorkspaceContext = (text: string) => {
    if (!sessionId) return;
    const current = useSessionStore.getState().sessionId;
    if (current !== sessionId) return;
    const previous = useSessionsStore.getState().drafts[sessionId] ?? "";
    setDraft(sessionId, previous.trim() ? `${previous}\n\n${text}` : text);
    focusComposer(".chatview__main");
  };
  const addReplyQuote = (text: string, source?: "sideChat") => {
    if (!sessionId || useSessionStore.getState().sessionId !== sessionId || !text.trim()) return;
    const sessions = useSessionsStore.getState();
    const current = sessions.draftReplyQuotes[sessionId] ?? [];
    if (current.some(quote => quote.text === text)) {
      onToast?.("这段内容已在引用中");
    } else if (exceedsReplyQuoteLimit(current, text)) {
      onToast?.("未添加引用，引用内容合计不能超过 4 MiB");
    } else {
      sessions.updateDraftReplyQuotes(sessionId, quotes => [...quotes, { id: crypto.randomUUID(), text, source }]);
    }
    focusComposer(".chatview__main", "preserve");
  };
  const removeReplyQuote = (id?: string) => {
    if (!sessionId) return;
    useSessionsStore.getState().updateDraftReplyQuotes(sessionId, quotes => id ? quotes.filter(quote => quote.id !== id) : []);
    if (!useSessionsStore.getState().draftReplyQuotes[sessionId]?.length) {
      focusComposer(".chatview__main", "preserve");
    }
  };
  const askAboutAnswer = (text: string) => {
    if (!sessionId || useSessionStore.getState().sessionId !== sessionId) return;
    const state = useSessionsStore.getState();
    if (state.deletingSessionIds.has(sessionId)) return;
    const active = getOpenSideChatThread(state.sideChats[sessionId]);
    if (active) state.updateSideChatThread(sessionId, active.id, { reference: text });
    else state.createSideChatThread(sessionId, { reference: text });
    handleWorkspaceCategory("sideChat");
    focusComposer(".workspace-side-chat");
  };
  const openWorkspace = (view: WorkspaceTarget) => {
    if (projectGroup?.panel) projectGroup.onClose();
    setWorkspaceNavigationId(value => value + 1);
    transitionWorkspace(!projectGroup?.panel && workspaceViewRef.current === view ? null : view);
  };
  // Native pauses and chat cancellations share feedback beside their turn.
  // Passive capability probes never create a mode-specific toolbar.
  const nativePaused = !streaming && automationMode !== "default" && automation.status?.mode === automationMode
    && automation.status.paused && automation.status.task?.scope && ["paused","stopped"].includes(automation.status.task.phase);
  const pausedByAccessSwitch = nativePaused && automation.status?.task?.reason === "automation_disabled";
  const controlPhase = control?.phase ?? (nativePaused ? automation.status?.task?.phase === "stopped" ? "stopped" : "paused" : undefined);
  const continuationNeedsScope = automationMode === "computer_use" && automation.status && !automation.status.task?.scope;
  const feedbackTarget = terminalMessage?.id;
  const blockingNotice = terminalMessage && getExecutionNotice(terminalMessage, streaming, inlineRuntimeError);
  const skillCaptures = useMemo(() => {
    const captures = new Map<string, { messageId: string; source: SkillExtractionSource }>();
    if (!sessionId) return captures;
    const requests = new Map<string, (typeof messages)[number]>();
    let previousRequest: (typeof messages)[number] | undefined;
    for (const reply of messages) {
      if (reply.role === "user") {
        previousRequest = reply;
        if (reply.promptId) requests.set(reply.promptId, reply);
        continue;
      }
      if (reply.role !== "assistant" || !reply.promptId || inheritedIds.has(reply.id)
        || resolveExecutionTurn(reply).origin !== "user") continue;
      captures.delete(reply.promptId);
      const source = requests.get(reply.promptId) ?? (previousRequest?.promptId ? undefined : previousRequest);
      if (!reply.complete || !source || inheritedIds.has(source.id)) continue;
      const correction = feedbackEntries[`${sessionId}:${reply.id}`]?.note;
      if (getExecutionNotice(reply, streaming && reply.id === streamingMessageId,
        reply === terminalMessage ? inlineRuntimeError : undefined) && !correction) continue;
      const request = source.parts.flatMap((part) => part.kind === "text" ? [stripAttachmentTransportContext(part.text).text] : []).join("\n").trim();
      const result = reply.parts.flatMap((part) => part.kind === "text" && part.phase !== "commentary" ? [part.text] : []).join("\n").trim();
      const usedTools = reply.parts.some((part) => part.kind === "tool_call" && part.toolCall.status === "completed");
      const repeatableRequest = /以后|下次|今后|记住|from now on|next time|remember to|always use/i.test(request);
      if (!request || (!usedTools && !correction && !repeatableRequest
        && !(request.length >= 24 && result.length >= 80))) continue;
      captures.set(reply.promptId, {
        messageId: reply.id,
        source: { sessionId, promptId: reply.promptId, request, result, correction },
      });
    }
    return captures;
  }, [sessionId, messages, feedbackEntries, inheritedIds, streaming, streamingMessageId, terminalMessage, inlineRuntimeError]);
  const desktopBlocker = automation.status?.task?.phase === "waiting_user" && !automation.status.task.authorized
    ? automation.status.task.outcome : null;
  const visibleGoal = automationMode === "default" ? goal : undefined;
  const goalObjective = visibleGoal?.objective.split(/\n\n附件（(?:图片已随消息|图片已作为多模态)/, 1)[0];
  const goalOwnsPause = !!visibleGoal?.promptId && visibleGoal.promptId === (control?.promptId ?? terminalMessage?.promptId);
  const runningPromptId = messages.find(message => message.id === streamingMessageId)?.promptId;
  const goalOwnsRunningTurn = !sendNowPending && !!visibleGoal?.promptId && visibleGoal.promptId === runningPromptId;
  const anotherTaskPaused = controlPhase === "paused" && !goalOwnsPause;
  const goalBusy = retryBlocked || !apiReady || modelLoading || replacingTurn || sendNowPending || continuationPending
    || awaitingDecision || awaitingQuestion || awaitingPlan || !workspace.available || workspace.busy;
  const controlGoal = async (action: "pause" | "resume" | "clear" | "edit") => {
    const live = useSessionStore.getState();
    if (!visibleGoal || !sessionId || live.sessionId !== sessionId || live.transcripts[sessionId]?.goal !== visibleGoal) return;
    if (action === "pause" && live.streaming) {
      const transcript = live.transcripts[sessionId];
      const active = live.messages.find(message => message.id === live.streamingMessageId)?.promptId;
      if (active && active === visibleGoal.promptId && !transcript?.pendingSendNowPromptId) {
        await cancelTask("pause", active);
      }
      return;
    }
    if (live.streaming || goalBusy || ((action === "resume" || action === "clear") && anotherTaskPaused)) return;
    if (action === "edit") {
      const sessions = useSessionsStore.getState();
      if (sessions.drafts[sessionId]?.trim() || sessions.draftReplyQuotes[sessionId]?.length || activeDocumentEdit) return;
      const budget = visibleGoal.tokenBudget ? ' --budget ' + visibleGoal.tokenBudget : '';
      appendWorkspaceContext('/goal ' + goalObjective + budget);
      return;
    }
    await onSend('/goal ' + action, [], undefined, undefined, undefined, visibleGoal.id);
  };
  const taskFeedback = desktopBlocker ? <div className="yield-banner session-turn-feedback" role="status"><span>{desktopBlocker}</span></div> : !goalOwnsPause && controlPhase && !inlineRuntimeError && !error && (!blockingNotice || blockingNotice.kind === "stopped") ? (
    <div className="yield-banner session-turn-feedback" role="status">
      <span>
        {controlPhase === "pausing" && "正在暂停任务…"}
        {controlPhase === "paused" && (pausedByAccessSwitch
          ? "操作权限已撤销。请先核对执行结果，开启权限后再发送消息继续。"
          : continuationNeedsScope ? "任务已暂停，可发送新消息说明接下来要做什么" : automationMode === "default" ? "任务已暂停，可继续执行" : "操作已中断，可直接发送消息继续或调整要求")}
        {controlPhase === "stopping" && "正在停止任务…"}
        {controlPhase === "stopped" && stoppedTaskLabel(stoppedCategory)}
      </span>
      {controlPhase === "paused" && pausedByAccessSwitch && onOpenSecuritySettings &&
        <MaiaButton variant="ghost" type="button" className="btn btn--ghost" onClick={onOpenSecuritySettings}>查看操作权限</MaiaButton>}
      {controlPhase === "paused" && !continuationNeedsScope && automationMode==="default" && <MaiaButton variant="ghost" type="button" className="btn btn--ghost" disabled={continuing || streaming || sendNowPending || replacingTurn || continuationPending || !workspace.available || workspace.busy || !apiReady || modelLoading || awaitingQuestion || awaitingDecision || awaitingPlan}
        aria-label={continuing ? "正在继续…" : "继续任务"} onClick={() => void continueTask()}><Play size={14} />{continuing ? "正在继续…" : "继续"}</MaiaButton>}
    </div>
  ) : null;
  useEffect(() => {
    if (attentionRequest === undefined || handledAttentionRef.current === attentionRequest || modelLoading) return;
    const frame = requestAnimationFrame(() => {
      handledAttentionRef.current = attentionRequest;
      if (promotedPermission) return;
      if (selectedAttention === "plan") {
        if (!planOpen) openTaskProgress("plan");
        return;
      }
      const card = trayAttentionRef.current?.querySelector<HTMLElement>(".chatview__attention-item:not([hidden]) :is(.perm-inline, .question-inline, .yield-banner)");
      card?.scrollIntoView?.({ block: "nearest" });
      const input = (card ?? trayAttentionRef.current)?.querySelector<HTMLElement>("input:not(:disabled), textarea:not(:disabled), button:not(:disabled)");
      input?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [attentionRequest, modelLoading, openTaskProgress, selectedAttention, planOpen, promotedPermission, sessionId]);

  const renderTimelineNode = (node: (typeof timeline)[number]) => {
                if (node.kind === "date-divider") {
                  return (
                    <div key={node.key} className="timeline-divider timeline-divider--date">
                      {assistantChat && node.label === dayLabel(messageDay) ? "今天" : node.label}
                    </div>
                  );
                }
                if (node.kind === "model-divider") {
                  if (assistantChat) return null;
                  return (
                    <div key={node.key} className="timeline-divider timeline-divider--model">
                      {node.label}
                    </div>
                  );
                }
                const m = node.message;
                const editedDocument = sessionId && m.role === "user" ? documentEditFromPrompt(sessionId, m.agentText) : undefined;
                const skillEntry = m.promptId ? skillCaptures.get(m.promptId) : undefined;
                const turn = m.role === "assistant" ? resolveExecutionTurn(m) : undefined;
                const source = turn && turn.origin !== "user" ? executionSource(m, messages, liveSubagents) : undefined;
                let execution = turn ? turnPresentation(turn, source?.description) : undefined;
                if (execution && source?.rootPromptId) {
                  const latestQuestion = messages[latestQuestionIndex];
                  const sourceQuestion = messages.find(message => message.role === "user" && message.promptId === source.rootPromptId);
                  if (sourceQuestion && sourceQuestion !== latestQuestion) {
                    const title = sourceQuestion.parts.flatMap(part => part.kind === "text" ? [part.text] : []).join(" ").slice(0, 60);
                    execution = { ...execution, description: `${execution.description ? `${execution.description} · ` : ""}来自较早的请求：${title}` };
                  }
                }
                const idx = messageIndices.get(m.id) ?? node.index;
                // 重试只对最后一条 assistant 消息开放（重试中间消息没有语义）。
                const isLastAssistant =
                  m.role === "assistant" && messages[messages.length - 1]?.id === m.id;
                const draftKey = m.promptId ?? m.id;
                const editKey = JSON.stringify([sessionId, m.id]);
                // 会话内查找:命中容器高亮(当前命中更深一层)。
                const findCls = findOpen && findHitIds.has(m.id)
                  ? m.id === findActive?.messageId
                    ? " msg-wrap--find-current"
                    : " msg-wrap--find-hit"
                  : "";
                return (
                  <div key={`${sessionId}:${m.id}`} className={"msg-wrap" + findCls + (m.id === jumpTargetId ? " msg-wrap--jump-target" : "")} data-msg-id={m.id} tabIndex={-1}>
                    <MessageItem
                      message={m}
                      onWidgetQuote={addReplyQuote}
                      workspaceWidget={panelMode === "tool" && !projectGroup?.panel ? activeTool?.toolCallId : undefined}
                      ensureWorkspace={workspace.ensureWorkspace}
                      assistantChat={assistantChat}
                      hideIdentity={assistantChat}
                      deliveryFiles={sessionId && !inheritedIds.has(m.id) ? deliveryCards.get(m.id) : undefined}
                      onSaveProjectArtifact={onSaveProjectArtifact}
                      shareInProjectGroup={projectGroup?.canShare}
                      messageDay={messageDay}
                      executionLabel={execution?.label}
                      executionDescription={execution?.description}
                      streaming={streaming && m.id === streamingMessageId}
                      waitingForModel={!awaitingDecision && !awaitingPlan && !awaitingQuestion && !controlPhase && !error}
                      waitingReason={streaming && m.id === streamingMessageId
                        ? selectedAttention === "question" ? "等待你补充信息"
                          : selectedAttention === "plan" ? "等待你确认计划"
                            : selectedAttention === "permission" ? "等待你批准操作" : undefined
                        : undefined}
                      markdownConfig={markdownConfig}
                      cwd={cwd}
                      sessionId={sessionId ?? undefined}
                      automationStatus={automationStatusForMessage(m, messages, automation.status, streaming)}
                      onToast={onToast}
                      onOpenTool={handleOpenTool}
                      onOpenArtifact={handleSelectArtifact}
                      findQuery={findOpen ? normalizedFindQuery : undefined}
                      findProcessMatch={findProcessIds.has(m.id)}
                      findProcessSelection={findActive?.messageId === m.id && findActive.scope === "process"
                        ? findActive.localIndex : undefined}
                      edit={!assistantChat && sessionId && onPrepareRetry && onRetrySend && m.role === "user"
                        && !m.continuationOf && m.complete && !inheritedIds.has(m.id)
                        && (editedDocument || m.promptId && validPromptIndex(m.promptIndex)) ? {
                        active: editingMessage?.sessionId === sessionId && editingMessage.messageId === m.id,
                        sendDisabled: inlineSendDisabled,
                        document: editedDocument,
                        draft: getInlineMessageDraft(sessionId, draftKey),
                        onDraftChange: value => saveInlineMessageDraft(sessionId, draftKey, value),
                        takeFocus: () => {
                          if (editFocus.current !== editKey) return false;
                          editFocus.current = undefined;
                          return true;
                        },
                        onOpen: () => {
                          pauseFollowing();
                          editFocus.current = editKey;
                          setEditingMessage({ sessionId, messageId: m.id, draftKey });
                        },
                        onClose: () => {
                          saveInlineMessageDraft(sessionId, draftKey);
                          setEditingMessage(current => current?.sessionId === sessionId && current.messageId === m.id
                            ? undefined : current);
                        },
                        onSend: (text, attachments) => sendEditedMessage(m.id, text, attachments),
                      } : undefined}
                      onContinueInNewConversation={forkTargets.has(m.id) && onForked ? () => { void startContinuation(forkTargets.get(m.id)); } : undefined}
                      onExtractSkill={cwd && sessionId && skillEntry?.messageId === m.id
                        ? () => setSkillSource(skillEntry.source)
                        : undefined}
                      continuationDisabled={continuationDisabled || replacingTurn}
                      continuationDisabledReason={continuationPending ? "正在创建新对话，请稍候" : continuationDisabled || replacingTurn ? "请等待当前执行和待处理操作结束后再继续" : undefined}
                      onReviewProcess={pauseFollowing}
                      currentStageTitle={m.id === streamingMessageId ? currentStageTitle ?? null : undefined}
                      runtimeError={isLastAssistant ? inlineRuntimeError : undefined}
                      suppressStoppedNotice={isLastAssistant && Boolean(taskFeedback)}
                      turnFeedback={m.id === feedbackTarget ? taskFeedback : undefined}
                      onOpenModelSettings={onOpenSettings}
                      onOpenSecuritySettings={onOpenSecuritySettings}
                      onContinueInterruptedTurn={automationMode === "default" && isLastAssistant && !execution &&
                        !inheritedIds.has(m.id) && !streaming && !controlPhase && canContinueInterruptedTurn(m)
                        ? () => void continueTask(m) : undefined}
                      compactIdentity={m.role === "assistant" && messages[idx - 1]?.role === "assistant" && !execution}
                      latest={isLastAssistant || idx > latestQuestionIndex && forkTargets.has(m.id)}
                      retrying={isLastAssistant && Boolean(sessionId && retryingSessions.has(sessionId))}
                      retryDisabled={retryBlocked || !apiReady || modelLoading || replacingTurn || sendNowPending || continuationPending}
                      retryDisabledReason={continuationPending ? "正在创建新对话，请稍候" : draftOnly ? setupHint : workspaceChecking ? "正在检查工作目录，请稍候" : !workspace.available ? "请先恢复本任务的工作目录，再重试回复" : !apiReady ? "请先配置可用模型" : modelLoading ? "正在同步模型，请稍候" : undefined}
                      onRetry={
                        isLastAssistant && !execution && !inheritedIds.has(m.id) && !streaming && m.complete && !taskFeedback
                          ? handleRetry
                          : undefined
                      }
                    />
                    <ContinuationLinks sessions={continuationLinks.get(m.id) ?? []}
                      onOpen={onOpenContinuationSession} />
                  </div>
                );

  };

  const renderAssistantUpdate = ({ sourceSession, ...entry }: AssistantChatUpdate) => (
    <article key={entry.id} className="assistant-update" aria-label="Echo 主动消息">
      <time dateTime={entry.at}>{new Date(entry.at).toLocaleString("zh-CN", {
        month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
      })}</time>
      <p>{entry.body}</p>
      {sourceSession && onOpenAssistantTask && <MaiaButton variant="ghost" type="button" className="btn btn--ghost"
        onClick={() => onOpenAssistantTask(sourceSession)}>查看相关任务</MaiaButton>}
      {entry.delivery === "waiting" && <small>等待送达微信{entry.deliveryError ? ` · ${entry.deliveryError}` : ""}</small>}
      {entry.delivery === "queued" && <small>{entry.deliveryError ? `微信发送将在恢复后重试 · ${entry.deliveryError}` : "已加入微信发送队列"}</small>}
      {entry.delivery === "sent" && <small>已发送到微信</small>}
    </article>
  );
  const renderConversation = () => {
    const updates = assistantUpdates ?? [];
    if (!updates.length) return mainPage.visible.map(renderTimelineNode);
    let startTime: number | undefined;
    for (let index = mainPage.start - 1; index >= 0 && startTime === undefined; index--) {
      const node = ownTimeline[index];
      if (node.kind === "message") startTime = assistantMessageTime(node.message);
    }
    let next = startTime === undefined ? 0 : updates.findIndex(update => Date.parse(update.at) >= startTime);
    if (next < 0) next = updates.length;
    const nodes = mainPage.visible.flatMap(node => {
      const time = node.kind === "message" ? assistantMessageTime(node.message) : undefined;
      const before = [];
      while (time !== undefined && updates[next] && Date.parse(updates[next].at) < time) {
        before.push(renderAssistantUpdate(updates[next++]));
      }
      return [...before, renderTimelineNode(node)];
    });
    return mainPage.hasLater ? nodes : [...nodes, ...updates.slice(next).map(renderAssistantUpdate)];
  };
  const renderHistoryPage = (page: ReturnType<typeof useConversationPage>, content: React.ReactNode) => {
    const changePage = (direction: "earlier" | "later", event: React.MouseEvent<HTMLButtonElement>) => {
      const button = event.currentTarget;
      const adjacent = direction === "earlier" ? "nextElementSibling" : "previousElementSibling";
      let boundary = button[adjacent];
      while (boundary && !boundary.hasAttribute("data-msg-id")) boundary = boundary[adjacent];
      pauseFollowing();
      page[direction]();
      requestAnimationFrame(() => {
        if (!(boundary instanceof HTMLElement) || !boundary.isConnected) return;
        boundary.focus({ preventScroll: true });
        boundary.scrollIntoView?.({ block: direction === "earlier" ? "end" : "start" });
      });
    };
    return <>
      {page.hasEarlier && <MaiaButton variant="ghost" type="button" className="btn btn--ghost chatview__history-page" data-history-earlier
        onClick={event => changePage("earlier", event)}>查看更早消息</MaiaButton>}
      {content}
      {page.hasLater && <MaiaButton variant="ghost" type="button" className="btn btn--ghost chatview__history-page" data-history-later
        onClick={event => changePage("later", event)}>查看较新消息</MaiaButton>}
    </>;
  };

  // Leave room for the 808px reading column beside the summary.
  const summaryDocked = !workspaceSummaryContainer && chatWidth !== null && chatWidth >= 1140;
  const summaryPopover = sessionId && summaryContainer && <SessionArtifactsMenu key={`summary:${sessionId}`}
    cwd={cwd} activeFile={activeWorkspaceFile}
    deliverables={summaryDeliverables} allArtifacts={artifacts} onOpenArtifact={artifact => handleSelectArtifact(artifact, false, true)}
    onOpenWorkspaceDirectory={workspace.cwd && workspace.available && !workspace.busy ? openWorkspaceDirectory : undefined}
    onOpenTaskProgress={defaultTaskView ? () => setTaskView(defaultTaskView) : undefined}
    taskProgressHint={hasVisiblePlan ? hasExecutionProgress ? "计划 · 运行" : "计划" : hasExecutionProgress ? "运行" : undefined}
    planEntries={plan?.entries} planText={planApproval?.sessionId === sessionId ? planApproval?.planContent : undefined}
    docked={summaryDocked}
    portalContainer={workspaceSummaryContainer ?? summaryContainer}
    workspaceTrigger={workspaceSummaryTrigger}
    progress={{
      open: Boolean(taskView),
      onDismiss: dismissTaskProgress,
      tabs: taskView && <ViewSelector view={taskView} showPlan={hasVisiblePlan} showExecution={hasExecutionProgress} onChange={view => {
        if (view === "plan" || view === "subagents") setTaskView(view);
      }} />,
      body: <div className="session-task-progress__body" ref={taskPanelRef}>
        {hasVisiblePlan && visitedTaskViews.current.views.has("plan") && <section hidden={!planOpen}>
          <PlanPanel sessionId={sessionId} cwd={cwd} hasStoredPlan={hasSessionPlan}
            planRevision={completedReply} onSend={onSend} onToast={onToast} />
        </section>}
        <section hidden={taskView !== "subagents"}>
          <TasksPanel sessionId={!modelLoading ? sessionId : undefined} refreshSignal={taskRefreshSignal}
            visible={taskView === "subagents"} onRunningChange={updateRunningTasks} onAvailabilityChange={updateBackgroundAvailability} onToast={onToast}
            renderSubagents={(runningTasks, stop, isStopping) => (hasSubagentProgress || runningTasks.length > 0)
              && visitedTaskViews.current.views.has("subagents") && <SubagentPanel messages={messages} cwd={cwd}
                onOpenSession={onOpenSubagentSession ? openSubagentSession : undefined}
                restorePoint={subagentScrollRestore} onRestoreReady={restoreSubagentRow}
                runningTasks={runningTasks} onStop={stop} isStopping={isStopping} />} />
        </section>
      </div>,
    }} />;

  return (
    <>
    <ProjectGroupSplit rootRef={chatRoot} enabled={Boolean(projectGroup?.panel) && !groupDrawer}
      className={"chatview" + (panelOpen && !projectGroup?.panel ? " chatview--with-panel" : "") + (assistantChat ? " assistant-chat" : "")}>
      <div className="chatview__main" data-composer-pane ref={chatMainRef}>
        {assistantChat ? <header className="main-topbar assistant-chat__header" data-tauri-drag-region>
          <div className="assistant-chat__identity">
            <SessionNavigation sidebarCollapsed={navigation?.sidebarCollapsed} onToggleSidebar={navigation?.onToggleSidebar} />
            <span className="main-topbar__title" title={title}>{title || "Echo"}</span>
          </div>
          <div className="assistant-chat__actions">
            {assistantActions}
            {assistantActions && summaryPopover && <span className="assistant-chat__divider" aria-hidden="true" />}
            {summaryPopover}
          </div>
        </header> : sessionId && <SessionHeader key={`header:${sessionId}`} sessionId={sessionId} title={title || "新任务"}
          onRename={onRename} navigation={navigation ?? { onNewTask }} leading={headerLeading}
          projectBreadcrumb={projectBreadcrumb}
          projectActions={projectGroup && <InlineButton type="button" className="main-topbar__btn session-header__project-group" aria-label="项目群" title="项目群"
            aria-description={projectGroup.unread > 0 ? `${projectGroup.unread} 条未读消息` : undefined}
            aria-expanded={Boolean(projectGroup.panel)} onClick={projectGroup.onToggle}>
              <MessagesSquare size={17} aria-hidden="true" />
              {projectGroup.unread > 0 && <b className="project-group-unread" aria-hidden="true">{projectGroup.unread > 99 ? "99+" : projectGroup.unread}</b>}
            </InlineButton>}
          summary={summaryPopover}
          actions={{ onToast,
            onRewind: hasContent || undoableEmptySession === sessionId ? () => setHistoryAction("rewind") : undefined,
            onFork: hasContent && onForked ? () => { void startContinuation(); } : undefined,
          }} historyDisabled={historyDisabled || replacingTurn || continuationPending || retryBlocked}
          searchable={searchable} activeView={projectGroup?.panel ? null : workspaceView} onView={openWorkspace}
          onToggleWorkspace={() => {
            if (projectGroup?.panel) { projectGroup.onToggle(); transitionWorkspace(workspaceViewRef.current ?? "start"); return; }
            const handOffFocus = document.activeElement?.classList.contains("session-header__workspace-toggle");
            transitionWorkspace(workspaceViewRef.current ? null : restoredWorkspace(workspaceOwner) ?? "start");
            if (handOffFocus && workspaceViewRef.current) requestAnimationFrame(() => {
              document.querySelector<HTMLElement>("#session-workspace .tool-side-panel__exit")?.focus();
            });
          }}
          onFind={() => findOpen ? closeFind() : openFind()} findOpen={findOpen}
        />}
        <div className="chatview__body">
        <div className="chatview__conversation">
        {notice}
        {continuationFeedback && <div className="conversation-continuation-feedback" role={continuationFeedback.pending ? "status" : "alert"}>
          <span>{continuationFeedback.pending ? continuationFeedback.refreshing ? "正在刷新原对话…" : "正在创建新对话…" : `创建接续对话失败：${continuationFeedback.error}`}</span>
          {!continuationFeedback.pending && <>
            <InlineButton type="button" disabled={retryBlocked} onClick={() => { void startContinuation(undefined, true); }}>重试创建</InlineButton>
            {onRewound && <InlineButton type="button" disabled={retryBlocked} onClick={() => { void refreshContinuationSource(); }}>刷新原对话</InlineButton>}
            <InlineButton type="button" onClick={() => { if (sessionId) continuationOperations.current.delete(sessionId); refreshContinuation(value => value + 1); }}>关闭</InlineButton>
          </>}
        </div>}
        {sessionRestoreError && sessionRestoreError !== workspace.value?.message && <div className="chatview__error-banner" role="alert">
          <span className="chatview__error-text">{formatAgentError(sessionRestoreError) ?? sessionRestoreError}</span>
          <InlineButton type="button" onClick={onRetrySessionRestore}>重试恢复会话</InlineButton>
        </div>}
        {error && !inlineRuntimeError && error !== workspace.value?.message && (
          <div className="chatview__error-banner" role="alert">
            <span className="chatview__error-text" style={{ whiteSpace: "pre-wrap" }}>
              {formatAgentError(error) ?? error}
            </span>
            <InlineButton
              className="chatview__error-close"
              onClick={() => useSessionStore.getState().setError(null)}
              aria-label="关闭错误提示"
            >
              ×
            </InlineButton>
          </div>
        )}
        <FindBar
          occurrences={findOccurrences}
          open={findOpen}
          query={findQuery}
          onQueryChange={(next) => {
            setFindQuery(next);
            // Prevent the previous query's occurrence from being applied to
            // the new set of marks before FindBar publishes its first hit.
            setFindActive(null);
          }}
          onClose={closeFind}
          onActiveChange={setFindActive}
        />

        <div className="chatview__scroll-shell">
          {!assistantChat && <ConversationNavigator key={sessionId} turns={historyExpanded ? conversationTurns : conversationTurns.filter(turn => !inheritedIds.has(turn.id))} scrollRef={scrollRef} contentRef={contentRef}
            onSelect={jumpToQuestion} />}
          <div className="chatview__scroll" ref={scrollRef}>
            <div className="chatview__inner" ref={contentRef}>
              {introduction}
              {sessionSummary && <ConversationOrigin session={sessionSummary} catalog={catalog} deleted={deletedSessions}
                expanded={historyExpanded} onToggle={() => { pauseFollowing(); if (historyExpanded) closeFind(); expandHistory(!historyExpanded); }} onOpen={onOpenContinuationSession} />}
              {origin ? <>
                <div id="conversation-inherited-history" hidden={!historyExpanded}>
                  {historyExpanded && renderHistoryPage(inheritedPage, inheritedPage.visible.map(renderTimelineNode))}
                </div>
                <div className="conversation-continuation-boundary">从这里开始新对话</div>
                {renderHistoryPage(mainPage, mainPage.visible.map(renderTimelineNode))}
              </> : renderHistoryPage(mainPage, renderConversation())}
              {!feedbackTarget && taskFeedback}
              {!streaming && sessionId && activeBackgroundOwner === sessionId && hasExecutionProgress && taskView !== "subagents" &&
                <MaiaButton variant="ghost" type="button" className="btn btn--ghost" onClick={() => openTaskProgress("subagents")}>
                  仍有后台任务在运行，查看进度
                </MaiaButton>}
              {automation.error && automationMode !== "default" && <div className="chatview__error-banner" role="alert">
                <span>任务状态暂时无法同步：{automation.error}</span>
                <InlineButton type="button" onClick={automation.reconnect}>重新连接</InlineButton>
              </div>}
            </div>
          </div>
          {sessionId && <AnswerSelectionActions key={`answer-selection:${sessionId}`} scrollRef={scrollRef} contentRef={contentRef}
            onAddToChat={addReplyQuote}
            onAskInSideChat={askAboutAnswer}
            onToast={onToast} />}
          {(showJumpToLatest || mainPage.hasLater) && (displayMessages.length > 0 || !!assistantUpdates?.length) && (
            <InlineButton
              type="button"
              className="chatview__jump-latest"
              onClick={goToLatest}
              aria-label="回到最新消息"
            >
              <ArrowDown size={20} strokeWidth={1.75} aria-hidden="true" />
            </InlineButton>
          )}
        </div>
        <div className="chatview__footer" ref={trayAttentionRef}>
          {sessionId && <SessionInteractionNotice sessionId={sessionId} />}
          {/* Inline permission / question cards: session-scoped, never block sidebar. */}
          {attentionItems.length > 1 && <div className="chatview__attention-tabs" role="group" aria-label="待处理事项">
            {attentionItems.map(item => <MaiaButton variant="ghost" type="button" key={item.kind}
              className="btn btn--ghost" aria-pressed={selectedAttention === item.kind}
              onClick={() => setAttentionChoice({ sessionId, kind: item.kind })}>{item.label}</MaiaButton>)}
          </div>}
          <div className="chatview__attention-item" hidden={selectedAttention !== "permission"}>
            {!pendingPermission && <AutomationApprovalCard automation={workspaceView === "browser" ? {
              ...automation, approvals: automation.approvals.filter(request => request.tool !== "automation_set_private_network"),
            } : automation} onToast={onToast} />}
            <PermissionInlineCard sessionId={sessionId} visible={selectedAttention === "permission"} />
          </div>
          <div className="chatview__attention-item" hidden={selectedAttention !== "question"}>
            <QuestionInlineCard sessionId={sessionId} />
          </div>
          {awaitingPlan && <div className="chatview__attention-item" hidden={selectedAttention !== "plan"}>
            <div className="yield-banner" role="status"><span>待确认计划</span><MaiaButton variant="ghost" type="button" className="btn btn--ghost"
              onClick={() => openTaskProgress("plan")}>审阅计划</MaiaButton></div>
          </div>}
          {/* 消息队列(对齐 EchoAgent message-queue):流式时可继续排队 prompt。
              非流式时面板为空(QueuePanel 内部 queue.length===0 直接 return null)。 */}
          {sessionId && (
            <QueuePanel
              sessionId={sessionId}
              modelId={modelId}
              models={models}
              collapsible
              streaming={streaming}
              sendNowPending={sendNowPending}
              awaitingQuestion={draftOnly || !workspace.canSend || workspace.busy || awaitingQuestion || awaitingDecision || awaitingPlan || replacingTurn || cancellationPending || continuationPending}
              onSendNow={sendQueuedMessage && ((...args) => sendAndFollow(sendQueuedMessage, ...args))}
              onSendConversationEdit={!inlineSendDisabled && onPrepareRetry && onRetrySend ? resumeEditedMessage : undefined}
            />
          )}
          {activeDocumentEdit && !activeDocumentEdit.comment && <div className="chatview__document-context">
            <span data-tip-overflow={activeDocumentEdit.title}>正在修改：{activeDocumentEdit.title}{activeDocumentEdit.selectedText ? " · 已选中部分内容" : " · 全文"}</span>
            <InlineButton type="button" onClick={() => { handleSelectArtifact({id:activeDocumentEdit.path,path:activeDocumentEdit.path,kind:"file",title:activeDocumentEdit.title,toolCallId:"",status:"completed"}); }}>查看文档</InlineButton>
            <InlineButton type="button" aria-label="取消文档修改上下文" onClick={() => setDocumentEdit(null)}>取消</InlineButton>
          </div>}
          {visibleGoal && <div className="chatview__goal" role="group" aria-label="长期目标">
            <span title={goalObjective}>
              {visibleGoal.status === "active" ? "目标进行中" : visibleGoal.status === "budget_limited" ? "目标预算已用尽" : visibleGoal.status === "blocked" ? "目标受阻" : "目标已暂停"}
              {" · "}{goalObjective}
            </span>
            {visibleGoal.status === "active" ?
              <MaiaButton variant="ghost" type="button" className="btn btn--ghost"
                disabled={cancellationPending || (streaming ? !goalOwnsRunningTurn : goalBusy)}
                title={streaming && !goalOwnsRunningTurn ? "当前正在处理另一项任务" : undefined}
                onClick={() => void controlGoal("pause")}>暂停目标</MaiaButton>
              : <>
                {visibleGoal.status !== "budget_limited" && <MaiaButton variant="ghost" type="button" className="btn btn--ghost"
                  disabled={goalBusy || anotherTaskPaused} title={anotherTaskPaused ? "请先处理已暂停的普通任务" : undefined}
                  onClick={() => void controlGoal("resume")}>恢复目标</MaiaButton>}
                <MaiaButton variant="ghost" type="button" className="btn btn--ghost" disabled={goalBusy || Boolean(draft?.trim()) || hasReplyQuotes || Boolean(activeDocumentEdit)}
                  title="在输入框中修改，发送后将开始新目标" onClick={() => void controlGoal("edit")}>编辑</MaiaButton>
                <MaiaButton variant="ghost" type="button" className="btn btn--ghost" disabled={goalBusy || anotherTaskPaused}
                  title={anotherTaskPaused ? "请先处理已暂停的普通任务" : undefined}
                  onClick={() => void controlGoal("clear")}>清除目标</MaiaButton>
              </>}
          </div>}
          <Composer
            sharedTask={sharedTask}
            streaming={taskRunning && !sessionRestoring}
            assistantChat={assistantChat}
            placeholder={assistantChat ? "发送消息" : undefined}
            inputLabel={assistantChat ? "发送消息" : undefined}
            sendDisabled={(!sessionRestoring && (draftOnly || !workspace.canSend)) || workspace.busy || replacingTurn || continuationPending}
            disabled={control?.phase === "pausing" || control?.phase === "stopping"}
            apiReady={apiReady}
            draftOnly={draftOnly}
            sendWaitHint={sessionRestoring ? "正在恢复会话，请稍候再发送" : undefined}
            setupHint={setupHint}
            allowDraftModelSetup={setupRequiresSettings}
            onOpenSettings={setupRequiresSettings ? onOpenSettings : undefined}
            onSend={(text, attachments, reading) => submitWithReplyQuotes(quotes => sendComposerMessage(text, attachments, quotes, reading))}
            sendNowPending={sendNowPending}
            goalActive={goal?.status === "active"}
            awaitingQuestion={awaitingQuestion || awaitingDecision || awaitingPlan}
            onEnqueue={
              sessionId
                ? (text, attachments) => submitWithReplyQuotes(quotes => {
                    // The turn can finish between rendering the queue button
                    // and clicking it. Send into the idle task instead of
                    // stranding a row after its completion event has passed.
                    const current = useSessionStore.getState();
                    if (current.sessionId !== sessionId || cancelRequests.current.has(sessionId)
                      || current.control || current.error) return false;
                    // Register the recipient synchronously. queuedUserPrompt
                    // flushes and revalidates the document after claiming it.
                    const queue = useMessageQueueStore.getState();
                    const body = text.trim() ? text : activeDocumentEdit?.comment?.instruction ?? text;
                    const id = queue.enqueue(sessionId, body, attachments, activeDocumentEdit ?? undefined, "queued", undefined, undefined, quotes);
                    if (activeDocumentEdit) setDocumentEdit(null);
                    if (!current.streaming) {
                      // Even a late click must keep the queue's dispatch guard.
                      // A rejected attempt already belongs to the durable row.
                      return sendAndFollow(onSend, body, attachments, id).then(() => true).finally(() => {
                        if (queue.getQueue(sessionId).some(item => item.id === id && item.status === "queued")) {
                          queue.setStatus(sessionId, id, "paused");
                        }
                      });
                    }
                  })
                : undefined
            }
            onCancel={() => cancelTask("stop")}
            onControl={sessionRestoring ? undefined : handleTextControl}
            cancelling={cancellationPending}
            modelId={modelId}
            modelLoading={modelLoading && !sessionRestoring}
            models={models}
            onModelChange={onModelChange}
            cwd={workspace.cwd}
            showDisclaimer={!assistantChat}
            showMeta={!assistantChat}
            compact
            onToast={onToast}
            draft={draft}
            draftKey={sessionId ?? undefined}
            draftAttachmentControls={<>
              {activeDocumentEdit?.comment && <div className="chatview__document-feedback" role="group" aria-label="待发送的文档修改意见">
                <InlineButton type="button" title={activeDocumentEdit.comment.instruction} onClick={() => handleSelectArtifact({
                  id: activeDocumentEdit.path, path: activeDocumentEdit.path, kind: "file", title: activeDocumentEdit.title, toolCallId: "", status: "completed",
                })}><MessageSquarePlus size={14} aria-hidden />1 条修改意见</InlineButton>
                <InlineButton type="button" aria-label="移除修改意见" onClick={() => setDocumentEdit(null)}><X size={14} aria-hidden /></InlineButton>
              </div>}
              {draftReplyQuotes?.length ? <ReplyQuotes key={`reply-quotes:${sessionId}`}
                quotes={draftReplyQuotes} onRemove={removeReplyQuote} /> : null}
            </>}
            allowContextOnly={hasReplyQuotes || Boolean(activeDocumentEdit?.comment)}
            prediction={assistantChat ? undefined : prediction}
            onDismissPrediction={dismissPrediction}
            onDraftChange={
              sessionId ? (t) => setDraft(sessionId, t) : undefined
            }
            onSelectExpert={onSelectExpert}
            automationMode={automationMode}
            workspaceStatus={workspaceChecking ? "checking" : workspaceReady ? "ready" : "unavailable"}
            permissionDisabled={workspaceChecking}
            knowledgeSessionId={sessionId ?? undefined}
            onOpenKnowledgeBase={onOpenKnowledgeBase}
            onOpenMeetingMinutes={onOpenMeetingMinutes}
            onOpenOrganization={onOpenOrganization}
            commandSessionId={sessionId ?? undefined}
            commandRefreshKey={commandRefreshKey}
            onClientSlashCommand={onClientSlashCommand}
            activeExpertName={activeExpertName}
            activeExpertAvatar={activeExpertAvatar}
            usageSessionId={workspaceReady ? sessionId ?? undefined : undefined}
            usageRefreshSignal={usageRefreshSignal}
          />
        </div>
        </div>
        {sessionId && <div className="session-artifacts-slot" ref={setSummaryContainer} />}
        </div>
      </div>

      {projectGroup?.panel && <div className={`chatview__project-group${groupDrawer ? " chatview__project-group--drawer" : ""}`}>
        {projectGroup.panel(groupDrawer)}
      </div>}
      <PendingDocumentFeedback.Provider value={activeDocumentEdit}>
      <InlineDocumentFeedback.Provider value={{
        send: sendInlineDocumentFeedback,
        sendFile: sendInlineFileFeedback,
        request: inlineDocumentRequest?.context.sessionId === sessionId ? inlineDocumentRequest : null,
        running: rewritingDocument,
        disabled: inlineDocumentDisabled || rewritingDocument,
      }}>
      <ToolSidePanel key={workspaceOwner}
        summary={sessionId ? {
          triggerRef: setWorkspaceSummaryTrigger,
          containerRef: setWorkspaceSummaryContainer,
          onActiveFileChange: setActiveWorkspaceFile,
        } : undefined}
        sessionTitle={title || (assistantChat ? "Echo" : "新任务")}
        documentAgentDisabled={documentAgentDisabled}
        approvalPending={awaitingDecision || awaitingQuestion || awaitingPlan}
        assistantReady={apiReady && !modelLoading}
        onStopMainTask={taskRunning ? () => { void cancelTask("stop"); } : undefined}
        stopMainTaskDisabled={cancellationPending || sendNowPending || replacingTurn}
        modelId={modelId}
        models={models}
        onOpenModelSettings={onOpenSettings}
        onUseContext={appendWorkspaceContext}
        onReferenceReply={text => addReplyQuote(text, "sideChat")}
        onOpenWeb={url => {
          if (!sessionId) return;
          setBrowserRequest({ sessionId, kind: "open", url, sequence: ++previewSequence.current });
          transitionWorkspace("browser");
        }}
        onEditDocument={context => {
          if (context.sessionId !== sessionId || useSessionStore.getState().sessionId !== sessionId) return;
          if (activeDocumentEdit?.comment) return;
          setDocumentEdit(context);
          focusComposer(".chatview__main");
        }}
        artifactPreviewOnly
        details={useContextInChat => sessionId && visitedChanges.current === sessionId && <FileChangesPanel key={sessionId} messages={messages} onUseContext={useContextInChat}
          onOpenFile={path => handleSelectArtifact({ id: path, path, kind: "file", title: path, toolCallId: "", status: "completed" })} />}
        open={panelOpen && !projectGroup?.panel}
        mode={panelMode}
        toolCall={activeTool}
        onWidgetQuote={addReplyQuote}
        artifacts={artifacts}
        missingArtifactIds={missingArtifactIds}
        suppressedArtifactIds={suppressedArtifactIds}
        onSaveProjectArtifact={onSaveProjectArtifact}
        shareInProjectGroup={projectGroup?.canShare}
        previewPath={previewPath && !missingArtifactIds.has(artifactFileKey(previewPath, cwd)) ? previewPath : null}
        previewRequestId={previewRequest?.sequence}
        browserRequest={browserRequest?.sessionId === sessionId ? browserRequest : undefined}
        browserPanel={browserPanel}
        browserAutomation={automation}
        turnPending={streaming || Boolean(sendNowPending)}
        onBrowserRequestHandled={consumeBrowserRequest}
        onBrowserTakeOver={() => cancelTask("pause")}
        onShowBrowserArtifactSource={path => handleSelectArtifact({ id: path, path, kind: "file", title: path,
          toolCallId: "", status: "completed" }, true)}
        onEditBrowserArtifact={({ path, tag, id, label }) => {
          const target = `<${tag}>${id ? `（id 为 ${JSON.stringify(id)}）` : ""}${label ? `，内容为 ${JSON.stringify(label)}` : ""}`;
          appendWorkspaceContext(`请修改 HTML 产物 ${JSON.stringify(path)} 中的元素 ${target}。\n具体修改要求：`);
        }}
        navigationRequestId={workspaceNavigationId}
        workspaceInfo={<SessionWorkspaceDirectory workspace={workspace} managedTaskWorkspace={managedTaskWorkspace}
          onOpen={openWorkspaceDirectory}
          onContinueInWorkspace={onContinueInWorkspace && sessionId && cwd && hasContent && !continuationPending && !taskRunning
            ? () => { void onContinueInWorkspace(sessionId, cwd); } : undefined} />}
        workspaceStatus={workspaceChecking ? "checking" : workspace.needsModelSetup ? "model-setup" : workspace.available ? "ready" : "unavailable"}
        cwd={cwd}
        messages={messages}
        automationStatus={automation.status}
        activeMessageId={streaming ? streamingMessageId : null}
        sessionId={sessionId ?? undefined}
        onToast={onToast}
        onClose={closeWorkspace}
        onDeleteSideChat={onDeleteSideChat}
        onModeChange={handleWorkspaceCategory}
        onBack={workspaceTrailDepth ? handleWorkspaceBack : undefined}
        onSelectTool={handleOpenTool}
        onSelectArtifact={handleSelectArtifact}
        findToolCall={(id) => findToolCall(messages, id)}
      />
      </InlineDocumentFeedback.Provider>
      </PendingDocumentFeedback.Provider>
      {retryDialog}
      {cwd && skillSource && skillSource.sessionId === sessionId && <ExtractSkillDialog
        key={skillSource.promptId} source={skillSource} modelId={modelId}
        onToast={onToast} onClose={() => setSkillSource(undefined)} />}
      {sessionId && historyAction && !historyDisabled && !replacingTurn && <RewindBar key={`rewind:${sessionId}`} sessionId={sessionId}
        minPromptIndex={origin ? origin.promptIndex + Number(!origin.beforePrompt) : undefined}
        canExecute={canExecuteHistory}
        action={historyAction} onActionDone={() => { if (useSessionStore.getState().sessionId === sessionId) setHistoryAction(null); }} onRewound={onRewound}
        onToast={onToast} />}
    </ProjectGroupSplit>
    </>
  );
}
