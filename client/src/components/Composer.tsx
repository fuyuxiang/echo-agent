import { Kbd } from "@/components/ui/kbd";
import { useWorkspaceMentions } from "@/lib/use-workspace-mentions";
import { normalizeWorkspacePath } from "@/lib/windows-path";
import { lazy, Suspense, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { draftAttachments, saveDraftAttachments } from "@/lib/draft-attachments";
import { draftRevision, useDraftRevision } from "@/lib/draft-lifecycle";
import type { PromptPrediction } from "@/lib/use-prompt-prediction";
import "@/styles/prompt-prediction.css";
import { useStorageHealth } from "@/lib/durable-ui-state";
import { ariaShortcut, isSoloAlt, matchesShortcut, shortcutHint, useShortcut } from "@/lib/keyboard-shortcuts";
import { isGlobalShortcutBlocked } from "@/lib/keyboard-scope";
import { ArrowUp, AudioLines, ListPlus, Loader, Pause, Sparkles, Square, Mic, Undo2, X, type LucideIcon } from "lucide-react";
import { ChevronDownIcon } from "@/foundation/components/Icon/icons";
import { ModelSelector, type ModelOption } from "./ModelSelector";
import { InlineButton, Button } from "./Button";
import { ThumbImg } from "./experts-panel/shared/ThumbImg";
import { ContextUsagePill } from "./ContextUsagePill";
import { estimateSendCost } from "@/lib/token-estimate";
import {
  createInputHistory,
  pushHistory,
  navigateHistory,
  type InputHistory,
} from "@/lib/input-history";
import { WorkspacePicker } from "./WorkspacePicker";
import { useAppDialog } from "./AppDialog";
import { PermissionPicker } from "./PermissionPicker";
import { AutomationBoundaryNotice, type PermissionRole } from "./AutomationBoundaryNotice";
import { usePermissionModeStore } from "@/stores/permission-mode-store";
import { SlashCommands, type SlashCommandsHandle } from "./SlashCommands";
import { AtMentionMenu, type AtMentionHandle } from "@/components/AtMentionMenu";
import {
  isClientSlashCommand,
  parseSlashInvocation,
  replaceSlashToken,
  resolveBuiltinSkillCommand,
  slashTokenAtCursor,
  type SlashCommandInvocation,
} from "@/lib/slash-commands";
import { atTokenAtCursor, hasRelativeWorkspaceMention, replaceAtToken } from "@/lib/at-commands";
import { InputAddMenu } from "./InputAddMenu";
import { ComposerCapabilityNavigation } from "@/lib/capability-navigation";
import { AttachmentList } from "./AttachmentList";
import { AttachmentAnalysis, DocumentReadingMode } from "./DocumentReadingMode";
import { planReading } from "../../scripts/vendor/echo-document-core/plan";
import { ExpandedDraftEditor } from "./ExpandedDraftEditor";
import { ComposerSkillEditor, skillReferences, type ComposerSkillEditorHandle } from "./ComposerSkillEditor";
import type { AutomationMode } from "@/lib/automation-client";
import {
  getActiveAsr,
  createWebSpeechAsrProvider,
  type AsrStop,
  type SpeechRecognitionLike,
} from "@/lib/voice-contract";
import type { AgentEntry } from "@/lib/types";
import {
  filesystemPickFiles,
  filesystemAttachmentStats,
  discardAttachmentBlob,
  enhancePrompt,
  refineDictation,
  saveAttachmentBlob,
  skillsList,
  type AttachmentFileStat,
  documentCapabilities,
  type DocumentCapabilities,
  type AssistantDocumentReading,
} from "@/lib/agent-client";
import {
  extractFilesFromClipboard,
  blobToBytes,
} from "@/lib/clipboard-paste";
import { nativeDropTarget } from "@/lib/drop-utils";
import { AttachmentKind, classifyAttachment } from "@/lib/user-message";
import {
  parseSessionControlCommand,
  type SessionControlAction,
} from "@/lib/session-control";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { canReadTaskDocuments, taskDocumentFormats } from "@/lib/task-document-reading";

function canReadAllAttachments(paths: readonly string[], sharedTask: boolean): boolean {
  // Group files are only available to the initial handoff. A follow-up
  // must supply its own attachments.
  if (sharedTask) return canReadTaskDocuments(paths);
  return paths.length > 0 && paths.every(path => /\.(pdf|docx|xlsx|pptx|txt|csv|tsv|md|json|jsonl|log)$/i.test(path));
}

const ImportSkillModal = lazy(() => import("./experts-panel/skills/ImportSkillModal")
  .then(({ ImportSkillModal }) => ({ default: ImportSkillModal })));

const VOICE_HOLD_DELAY_MS = 350;
const MAX_ATTACHMENT_COUNT = 20;
const MAX_ATTACHMENT_FILE_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENT_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_ATTACHMENT_INSPECTION_COUNT = 100;

interface AttachmentAdmissionSummary {
  added: number;
  acceptedPaths: string[];
  duplicates: number;
  oversized: number;
  countLimited: number;
  totalLimited: number;
}

interface HeldVoice {
  code?: string;
  timer?: number;
  visibilityObserver?: MutationObserver;
  recognition?: VoiceRecognition;
}

interface VoiceRecognition {
  stop: AsrStop;
  stopping: boolean;
}

interface DraftSubmission {
  scope: string | undefined;
  scopeEpoch: number;
  revision: number;
  localRevision: number;
  attachmentPaths: string[];
}

function discardUnsentAttachments(paths: string[]) {
  for (const path of paths) {
    void discardAttachmentBlob(path).catch(() => undefined);
  }
}

/** 焦点是否落在可编辑控件上:这类控件拥有键盘时不应被语音手势抢占。 */
function isTextEntryElement(node: Element | null): boolean {
  if (!node) return false;
  const element = node as HTMLElement;
  if (element.isContentEditable) return true;
  const tag = element.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/**
 * Home, session and project tasks share a toolbar with optional execution settings.
 * showDisclaimer 时卡片下方渲染免责声明行。
 * 会话恢复期间可编辑本地文本草稿，提交与运行时操作等到就绪。
 */
export function Composer({
  streaming,
  cancelling = false,
  sendNowPending = false,
  goalActive = false,
  awaitingQuestion = false,
  disabled,
  sendDisabled = false,
  filePaths,
  filePathsLoading,
  filePathsNotice,
  onSend,
  onCancel,
  onControl,
  placeholder,
  prediction,
  onDismissPrediction,
  apiReady: sessionApiReady = true,
  draftOnly = false,
  sendWaitHint,
  allowDraftModelSetup = false,
  setupHint = "暂无可用模型",
  onOpenSettings,
  onToast,
  showMeta = false,
  focusRequest = 0,
  compact = false,
  assistantChat = false,
  homeLayout = false,
  active = true,
  filesOnly = false,
  inputLabel = "输入问题或任务",
  leadingTools,
  permissionDisabled = false,
  showDisclaimer = false,
  permissionInline = false,
  permissionControl,
  // Model picker
  modelId,
  modelSummary,
  modelLoading = false,
  modelDisabled = false,
  models,
  onModelChange,
  // Workspace picker
  cwd,
  onSelectWorkspace,
  automaticWorkspace,
  defaultWorkspaceCwd,
  // Seed text (from HomePage chips). Consumed once, then cleared via callback.
  initialText,
  onInitialTextConsumed,
  // 不可编辑的"操作类型"标签(首页选中能力分类时插入),显示在输入框内首行。
  sceneTag,
  onClearSceneTag,
  // 受控填充:externalTextNonce 变化时把 externalText 写入输入框(用于点击模板)。
  externalText,
  externalAttachments,
  externalTextNonce,
  // 按会话持久化的草稿:切换 sessionId 时按 draft 回填,每次输入回写 store。
  // 不传这三者时退化为纯组件内 state(向后兼容旧调用方/测试)。
  draft,
  draftKey,
  onDraftChange,
  draftAttachmentControls,
  allowContextOnly = false,
  onSelectExpert,
  onSelectSkill,
  automationMode = "default",
  // Slash-command context and desktop-owned command execution.
  commandSessionId,
  workspaceStatus = "ready",
  slashCommandsEnabled = true,
  sharedTask = false,
  commandRefreshKey,
  onClientSlashCommand,
  /** While a turn is active, submissions go to the durable follow-up queue. */
  onEnqueue,
  /** Name of the expert currently bound to this session. */
  activeExpertName,
  /** Local avatar path for the expert badge. */
  activeExpertAvatar,
  /** Dismiss the active expert from the badge. */
  onDismissExpert,
  /** Session id powering the context-usage pill (omit on the home page). */
  usageSessionId,
  usageRefreshSignal,
  knowledgeSessionId,
  knowledgeDeferred = false,
  onOpenKnowledgeBase,
  onOpenMeetingMinutes,
  onOpenOrganization,
  mentionMembers,
  onMentionMember,
}: {
  streaming: boolean;
  /** A cancellation request is in flight; keep the stop action single-shot. */
  cancelling?: boolean;
  /** Runtime is cancelling the old turn and admitting its replacement. */
  sendNowPending?: boolean;
  /** A goal can keep running while a queued message waits for its own turn. */
  goalActive?: boolean;
  /** A structured AskUserQuestion card owns input until it is resolved. */
  awaitingQuestion?: boolean;
  disabled?: boolean;
  /** Block execution while preserving an editable draft (e.g. a missing task directory). */
  sendDisabled?: boolean;
  /** Workspace-relative file paths supplied by the surrounding view. */
  filePaths?: string[];
  filePathsLoading?: boolean;
  filePathsNotice?: string;
  mentionMembers?: { id: string; name: string; role?: string }[];
  onMentionMember?: (memberId: string) => void;
  onSend: (text: string, attachments?: string[], documentReading?: AssistantDocumentReading) => boolean | void | Promise<boolean | void>;
  onCancel: () => boolean | void | Promise<boolean | void>;
  /** Exact local pause/stop commands are handled without sending them to AI. */
  onControl?: (
    action: SessionControlAction,
  ) => boolean | void | Promise<boolean | void>;
  /** Empty-input guidance, optionally resolved from admitted attachments. */
  placeholder?: string | ((attachmentCount: number) => string);
  /** Ghost text is separate from the durable draft until explicitly accepted. */
  prediction?: PromptPrediction | null;
  onDismissPrediction?: () => void;
  apiReady?: boolean;
  draftOnly?: boolean;
  /** Report a pending recovery when the user submits a draft. */
  sendWaitHint?: string;
  allowDraftModelSetup?: boolean;
  /** Message shown when the composer is unavailable. */
  setupHint?: string;
  onOpenSettings?: () => void;
  onPlaceholder?: (label: string) => void;
  /** Surface transient feedback (permission rule save errors, etc.). */
  onToast?: (msg: string) => void;
  showMeta?: boolean;
  focusRequest?: number;
  /** Keep the card compact when showing the task settings row. */
  compact?: boolean;
  assistantChat?: boolean;
  /** Full-size task-entry layout used by HomePage; independent of showMeta/compact. */
  homeLayout?: boolean;
  /** Whether the containing conversation is visible and can receive voice and file input. */
  active?: boolean;
  /** Keep attachment controls in a conversation that does not expose task capabilities. */
  filesOnly?: boolean;
  inputLabel?: string;
  leadingTools?: ReactNode;
  /** Permission for the next project task, independent of the Home draft. */
  /** Disable permission changes while the owning session is being prepared. */
  permissionDisabled?: boolean;
  /** Show "内容由 AI 生成" disclaimer below card (chat page). */
  showDisclaimer?: boolean;
  /** 把权限选择器放进卡片内 footer（+ 之后），匹配 EchoAgent 本地助理页；为 true 时不再渲染卡片外 meta 行。 */
  permissionInline?: boolean;
  /** A container-owned approval scope, e.g. a whole expert group. */
  permissionControl?: ReactNode;
  /** Currently selected model id (shown on the model trigger). */
  modelId?: string;
  /** Label when a container manages several member models outside this input. */
  modelSummary?: string;
  modelLoading?: boolean;
  modelDisabled?: boolean;
  /** Available models for the picker. */
  models?: ModelOption[];
  onModelChange?: (id: string) => void;
  /** Currently active working directory. */
  cwd?: string;
  onSelectWorkspace?: (cwd: string, trigger?: HTMLButtonElement | null) => void;
  automaticWorkspace?: boolean;
  defaultWorkspaceCwd?: string;
  /** Optional initial text to seed the input (one-shot, then cleared). */
  initialText?: string;
  onInitialTextConsumed?: () => void;
  /**
   * 首页"操作类型"标签(复刻 EchoAgent 的 scene tag):选中能力分类后插入
   * 到输入框内首行的黑色标签,带图标与 × 删除按钮。发送时作为上下文前缀。
   */
  sceneTag?: { label: string; icon: LucideIcon } | null;
  /** 点击标签 × 时清空该标签(并清空相关输入)。 */
  onClearSceneTag?: () => void;
  /** 受控填充的内容(通常是某个模板对应的完整 prompt)。 */
  externalText?: string;
  /** Files restored together with externalText (for edit-and-resend). */
  externalAttachments?: string[];
  /** 递增的 nonce;变化时把 externalText 写入输入框并聚焦。 */
  externalTextNonce?: number;
  /**
   * 持久化草稿:切到某会话时(draftKey 变化)把 draft 回填到输入框。
   * 与 externalText 不同,这是"用户已经敲下的字",回填时不触发 onDraftChange。
   */
  draft?: string;
  /** 草稿作用域标识(通常是 sessionId 或哨兵)。变化时触发回填。 */
  draftKey?: string | number;
  /** 用户输入时回调,父组件据此把草稿写回 store。 */
  onDraftChange?: (text: string) => void;
  /** Controls for draft attachments managed by the caller. */
  draftAttachmentControls?: ReactNode;
  /** The caller can send its staged context as a message on its own. */
  allowContextOnly?: boolean;
  /** 加号菜单:选择专家。 */
  onSelectExpert?: (agent: AgentEntry) => void;
  /** 加号菜单:选择技能(插入 /skillName)。 */
  onSelectSkill?: (skillName: string) => void;
  /** Current webpage or desktop operation for the permission notice. */
  automationMode?: AutomationMode;
  /** Current session used to request the runtime's context-aware command catalog. */
  commandSessionId?: string;
  /** Keep the task's draft and selections, but do not use an unbound runtime or directory. */
  workspaceStatus?: "checking" | "ready" | "unavailable";
  /** Containers with several Runtime sessions expose their own controls. */
  slashCommandsEnabled?: boolean;
  sharedTask?: boolean;
  /** Incremented when the runtime publishes available_commands_update. */
  commandRefreshKey?: number;
  /** Execute commands owned by the desktop shell (/new, /settings, /plan, ...). */
  onClientSlashCommand?: (
    invocation: SlashCommandInvocation,
  ) => boolean | void | Promise<boolean | void>;
  /** 流式时额外提供「加入待发送队列」。 */
  onEnqueue?: (text: string, attachments?: string[]) => boolean | void | Promise<boolean | void>;
  /** Name of the expert currently bound to this session. */
  activeExpertName?: string;
  /** Local avatar path for the expert badge. */
  activeExpertAvatar?: string;
  /** Dismiss the active expert from the badge. */
  onDismissExpert?: () => void;
  /** Session id powering the context-usage pill (omit on the home page). */
  usageSessionId?: string;
  /** Triggers a capacity refresh after session usage/history updates. */
  usageRefreshSignal?: unknown;
  /** Existing session scope for per-task knowledge preferences. Omit on Home. */
  knowledgeSessionId?: string;
  knowledgeDeferred?: boolean;
  /** Opens the personal knowledge management page. */
  onOpenKnowledgeBase?: () => void;
  /** Opens meeting history and the recording/transcription workbench. */
  onOpenMeetingMinutes?: () => void;
  /** Opens organization login/connection management. */
  onOpenOrganization?: () => void;
}) {
  const apiReady = sessionApiReady && !draftOnly;
  const canEditDraft = apiReady || draftOnly;
  // Model/runtime not ready: task settings have nothing to configure for and
  // must not stay interactive while the editor and primary actions are locked.
  const composerUnavailable = !apiReady && !draftOnly;
  const openSetup = draftOnly && !allowDraftModelSetup ? undefined : onOpenSettings;
  const storageErrors = useStorageHealth((state) => state.errors);
  const draftScopeRef = useRef(draftKey === undefined ? undefined : String(draftKey));
  const openCapability = useContext(ComposerCapabilityNavigation);
  const [installSkillOpen, setInstallSkillOpen] = useState(false);
  const persistedRevision = useDraftRevision(draftKey === undefined ? undefined : String(draftKey));
  const localRevisionRef = useRef(0);
  const scopeEpochRef = useRef(0);
  const { requestConfirmation: confirmWorkspaceChange, dialog: workspaceDialog } = useAppDialog(draftKey);
  const isCurrentDraftEpoch = (epoch: number) => mountedRef.current && scopeEpochRef.current === epoch;
  const [text, setText] = useState("");
  const canEnhancePrompt = active && apiReady && !disabled && !awaitingQuestion && !modelLoading;
  const enhancementRequest = useRef<AbortController | null>(null);
  const [enhancingPrompt, setEnhancingPrompt] = useState(false);
  const [originalPrompt, setOriginalPrompt] = useState<string | null>(null);
  const cancelEnhancement = useCallback(() => {
    const request = enhancementRequest.current;
    if (!request) return;
    enhancementRequest.current = null;
    request.abort();
    setEnhancingPrompt(false);
  }, []);
  useLayoutEffect(() => {
    cancelEnhancement();
    return () => enhancementRequest.current?.abort();
  }, [draftKey, modelId, canEnhancePrompt, cancelEnhancement]);
  const [skillLabels, setSkillLabels] = useState<ReadonlyMap<string, string>>(() => new Map());
  const usesSkillEditor = skillLabels.size > 0;
  const [composing, setComposing] = useState(false);
  const [dismissedPrediction, setDismissedPrediction] = useState<string>();
  const predictionKey = prediction ? JSON.stringify([prediction.sessionId, prediction.turnId, prediction.generation]) : undefined;
  const dismissPrediction = () => {
    setDismissedPrediction(predictionKey);
    onDismissPrediction?.();
  };
  const textRef = useRef("");
  const draftOnlyRef = useRef(draftOnly);
  draftOnlyRef.current = draftOnly;
  const [stopping, setStopping] = useState(false);
  const stopPendingRef = useRef<number | null>(null);
  const [attachments, setAttachments] = useState<string[]>([]);
  const [expandedDraft, setExpandedDraft] = useState<{ scope?: string; selection: [number, number] } | null>(null);
  const documentKey = assistantChat && modelId && attachments.length
    && attachments.every(path => /\.(pptx|docx|xlsx|csv|txt|md|pdf)$/i.test(path))
    && !/^\s*\/|交办|派发|新建任务|继续任务|创建任务|修改文件|编辑文件/.test(text)
    ? JSON.stringify([draftKey, modelId, attachments]) : "";
  const [documentScope, setDocumentScope] = useState<{ key: string; caps?: DocumentCapabilities; error?: string }>();
  const [readingMode, setReadingMode] = useState<AssistantDocumentReading["mode"]>("auto");
  const [documentRetry, setDocumentRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setDocumentScope(undefined);
    setReadingMode("auto");
    if (documentKey && modelId) void documentCapabilities(modelId).then(caps => {
      if (active) setDocumentScope({ key: documentKey, caps });
    }).catch(() => {
      if (active) setDocumentScope({ key: documentKey, error: "无法确认文档接收方，请重新核对。" });
    });
    return () => { active = false; };
  }, [documentKey, modelId, documentRetry]);
  const scope = documentScope?.key === documentKey ? documentScope : undefined;
  const reading = scope?.caps?.planner && modelId
    ? { modelId, revision: scope.caps.revision, mode: readingMode } : undefined;
  const readingPlan = reading ? planReading({ question: text, mode: reading.mode, full: false, multiFile: attachments.length > 1 }) : undefined;
  const documentBlock = documentKey && (!scope ? "正在核对文档接收方" : scope.error || readingPlan?.blocked
    || (reading && attachments.length > 10 ? "一次最多选择 10 份文档。" : undefined));
  const attachmentsRef = useRef<string[]>([]);
  const attachmentSizesRef = useRef(new Map<string, number>());
  // Only clipboard blobs created by this Composer are disposable. Picker,
  // drop and edit-resend paths can belong to the workspace or chat history.
  const ownedAttachmentPathsRef = useRef(new Set<string>());
  const discardOwnedAttachments = (paths: Iterable<string>) => {
    const disposable: string[] = [];
    for (const path of paths) {
      if (ownedAttachmentPathsRef.current.delete(path)) disposable.push(path);
    }
    discardUnsentAttachments(disposable);
  };
  const beginAttachmentSubmission = (paths: string[]): string[] => {
    const pending: string[] = [];
    for (const path of paths) {
      if (ownedAttachmentPathsRef.current.delete(path)) pending.push(path);
    }
    return pending;
  };
  const rejectAttachmentSubmission = (paths: string[], scope = draftScopeRef.current) => {
    const current = new Set(attachmentsRef.current);
    const persisted = new Set(scope === undefined ? [] : draftAttachments(scope));
    for (const path of paths) {
      if (mountedRef.current && draftScopeRef.current === scope && current.has(path)) {
        ownedAttachmentPathsRef.current.add(path);
      } else if (!persisted.has(path)) {
        discardUnsentAttachments([path]);
      }
    }
  };
  const updateAttachments = (
    next: string[] | ((previous: string[]) => string[]),
  ) => {
    const previous = attachmentsRef.current;
    const value = typeof next === "function" ? next(previous) : next;
    if (value.length !== previous.length || value.some((path, index) => path !== previous[index])) {
      localRevisionRef.current += 1;
    }
    attachmentsRef.current = value;
    const retained = new Set(value);
    for (const path of attachmentSizesRef.current.keys()) {
      if (!retained.has(path)) attachmentSizesRef.current.delete(path);
    }
    setAttachments(value);
    if (draftScopeRef.current !== undefined) saveDraftAttachments(draftScopeRef.current, value, previous);
  };

  /** Resolve missing sizes natively and only return a total for a stable list. */
  const currentAttachmentBytes = async (epoch = scopeEpochRef.current): Promise<number> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!isCurrentDraftEpoch(epoch)) throw new Error("任务已切换");
      const snapshot = [...attachmentsRef.current];
      const missing = snapshot.filter((path) => !attachmentSizesRef.current.has(path));
      if (missing.length > 0) {
        const inspected = await filesystemAttachmentStats(missing);
        if (!isCurrentDraftEpoch(epoch)) throw new Error("任务已切换");
        if (inspected.rejected.length > 0) {
          throw new Error(inspected.rejected[0].reason);
        }
        for (const file of inspected.files) {
          attachmentSizesRef.current.set(file.inputPath, file.sizeBytes);
          attachmentSizesRef.current.set(file.path, file.sizeBytes);
        }
      }
      if (
        snapshot.length === attachmentsRef.current.length
        && snapshot.every((path, index) => path === attachmentsRef.current[index])
      ) {
        return snapshot.reduce(
          (total, path) => total + (attachmentSizesRef.current.get(path) ?? 0),
          0,
        );
      }
    }
    throw new Error("附件列表变化过快，请稍后重试");
  };

  /**
   * Atomically admit already-inspected files against count, per-file and total
   * limits. The final calculation happens synchronously after the last await,
   * so overlapping paste/drop operations cannot both over-admit.
   */
  const admitAttachmentFiles = async (
    files: AttachmentFileStat[],
    epoch = scopeEpochRef.current,
  ): Promise<AttachmentAdmissionSummary> => {
    await currentAttachmentBytes(epoch);
    if (!isCurrentDraftEpoch(epoch)) throw new Error("任务已切换");
    if (draftOnlyRef.current) throw new Error("会话正在恢复");
    const next = [...attachmentsRef.current];
    // Another admission can finish while this call is waiting for native size
    // inspection. Recompute from the latest ref after the final await so count
    // and byte limits are both applied to one current, synchronous snapshot.
    let totalBytes = next.reduce(
      (total, path) => total + (attachmentSizesRef.current.get(path) ?? 0),
      0,
    );
    const seen = new Set(next);
    const summary: AttachmentAdmissionSummary = {
      added: 0,
      acceptedPaths: [],
      duplicates: 0,
      oversized: 0,
      countLimited: 0,
      totalLimited: 0,
    };
    for (const file of files) {
      if (seen.has(file.path)) {
        summary.duplicates += 1;
        continue;
      }
      if (file.sizeBytes > MAX_ATTACHMENT_FILE_BYTES) {
        summary.oversized += 1;
        continue;
      }
      if (next.length >= MAX_ATTACHMENT_COUNT) {
        summary.countLimited += 1;
        continue;
      }
      if (totalBytes + file.sizeBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
        summary.totalLimited += 1;
        continue;
      }
      seen.add(file.path);
      next.push(file.path);
      attachmentSizesRef.current.set(file.path, file.sizeBytes);
      totalBytes += file.sizeBytes;
      summary.added += 1;
      summary.acceptedPaths.push(file.path);
    }
    if (summary.added > 0) updateAttachments(next);
    return summary;
  };

  const attachmentAdmissionMessage = (
    summary: AttachmentAdmissionSummary,
    unsupported = 0,
    unreadable = 0,
  ): string => {
    const parts: string[] = [];
    if (summary.added > 0) parts.push(`已添加 ${summary.added} 个`);
    if (summary.duplicates > 0) parts.push(`忽略 ${summary.duplicates} 个重复文件`);
    if (unsupported > 0) parts.push(`跳过 ${unsupported} 个不支持的类型`);
    if (unreadable > 0) parts.push(`跳过 ${unreadable} 个无法读取的文件`);
    if (summary.oversized > 0) parts.push(`${summary.oversized} 个文件超过 20MB`);
    if (summary.countLimited > 0) parts.push(`附件最多 ${MAX_ATTACHMENT_COUNT} 个`);
    if (summary.totalLimited > 0) parts.push(`附件总大小最多 64MB`);
    return parts.join("，") || "没有可添加的附件";
  };

  const addPathAttachments = async (paths: string[]) => {
    if (draftOnlyRef.current) return;
    const epoch = scopeEpochRef.current;
    const unique = [...new Set(paths)];
    const supported = unique.filter(
      (path) => classifyAttachment(path) !== AttachmentKind.Unsupported,
    );
    const unsupported = unique.length - supported.length;
    const inspectable = supported.slice(0, MAX_ATTACHMENT_INSPECTION_COUNT);
    const uninspected = supported.length - inspectable.length;
    try {
      const inspected = await filesystemAttachmentStats(inspectable);
      if (draftOnlyRef.current || !isCurrentDraftEpoch(epoch)) return;
      const summary = await admitAttachmentFiles(inspected.files, epoch);
      summary.countLimited += uninspected;
      const legacyWord = unique.some(path => /\.doc$/i.test(path));
      const result = attachmentAdmissionMessage(summary, unsupported, inspected.rejected.length);
      onToast?.(legacyWord ? `${result}。旧版 .doc 请另存为 .docx 后添加` : result);
    } catch (error) {
      if (draftOnlyRef.current || !isCurrentDraftEpoch(epoch)) return;
      onToast?.(`添加附件失败：${String(error).replace(/^Error:\s*/, "")}`);
    }
  };
  // 发送前成本预估(对齐 EchoAgent credit-estimate):纯本地 token 估算。
  // ctxUsed/ctxTotal 由 ContextUsagePill 异步获取,这里不耦合;徽章在占比未知时
  // 仍显示 +N(新增 token),有占比信息时叠加(此处保守不取,避免与 pill 抢请求)。
  const cost = useMemo(() => estimateSendCost(text), [text]);
  const contextRefreshSignal = useMemo(() => ({ usageRefreshSignal, modelId, modelLoading }), [usageRefreshSignal, modelId, modelLoading]);
  const boundaryRole: PermissionRole | null = usePermissionModeStore(state =>
    (commandSessionId ? state.pending[commandSessionId]?.mode ?? state.statuses[commandSessionId]?.permissionMode
      : state.capabilityStatus?.permissionMode) ?? "ask");
  // 输入历史(arrow-key recall,对齐 EchoAgent use-input-history):内存中按发送追加,
  // ↑/↓ 在输入框回溯。draftRef 暂存「回到输入框」时恢复的草稿。
  const histRef = useRef<InputHistory>(createInputHistory(50));
  const histCursorRef = useRef<number>(0);
  const draftRef = useRef<string>("");
  const [voiceStatus, setVoiceStatus] = useState<"idle" | "listening" | "stopping">("idle");
  const voiceActive = voiceStatus !== "idle";
  const recognitionRef = useRef<VoiceRecognition | null>(null);
  const voiceBinding = useShortcut("voice");
  const voiceReady = active && apiReady && !awaitingQuestion && !disabled && !draftOnly;
  const heldVoice = useRef<HeldVoice | null>(null);
  const clearHeldVoice = useCallback(() => {
    const held = heldVoice.current;
    if (!held) return null;
    heldVoice.current = null;
    window.clearTimeout(held.timer);
    held.visibilityObserver?.disconnect();
    return held;
  }, []);
  const voiceSessionRef = useRef(0);
  const mountedRef = useRef(true);
  const onDraftChangeRef = useRef(onDraftChange);
  const ref = useRef<HTMLTextAreaElement>(null);
  const skillEditor = useRef<ComposerSkillEditorHandle>(null);
  const inputElement = () => skillEditor.current?.element() ?? ref.current;
  const inputSelection = (): [number, number] => skillEditor.current?.selection()
    ?? [ref.current?.selectionStart ?? 0, ref.current?.selectionEnd ?? 0];
  const selectInput = (start: number, end = start) => {
    if (skillEditor.current) skillEditor.current.setSelection(start, end);
    else ref.current?.setSelectionRange(start, end);
  };
  const predictionDescriptionId = useId();
  useEffect(() => {
    if (focusRequest) inputElement()?.focus();
  }, [focusRequest]);

  const cancelVoice = useCallback(() => {
    voiceSessionRef.current += 1;
    clearHeldVoice();
    const recognition = recognitionRef.current;
    recognitionRef.current = null;
    if (mountedRef.current) setVoiceStatus("idle");
    try {
      if (recognition?.stop.abort) recognition.stop.abort();
      else if (recognition && !recognition.stopping) recognition.stop();
    } catch { /* The draft already owns the visible transcript. */ }
  }, [clearHeldVoice]);

  const stopVoice = useCallback((recognition: VoiceRecognition) => {
    if (recognition !== recognitionRef.current || recognition.stopping) return;
    recognition.stopping = true;
    if (mountedRef.current) setVoiceStatus("stopping");
    try { recognition.stop(); }
    catch { cancelVoice(); }
  }, [cancelVoice]);

  const releaseHeldVoice = useCallback(() => {
    const held = clearHeldVoice();
    if (held?.recognition) stopVoice(held.recognition);
  }, [clearHeldVoice, stopVoice]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (draftScopeRef.current === undefined) discardOwnedAttachments([...ownedAttachmentPathsRef.current]);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    onDraftChangeRef.current = onDraftChange;
  }, [onDraftChange]);

  // 统一更新入口:每次写入输入框内容时同步把草稿推给父组件(若启用持久化)。
  // 回填(draftKey 变化)时不走这里,避免把"恢复出来的字"再当成用户输入回写。
  const updateText = (next: string | ((prev: string) => string), fromDictation = false) => {
    const value = typeof next === "function" ? next(textRef.current) : next;
    if (value !== textRef.current) {
      cancelEnhancement();
      setOriginalPrompt(null);
      // A late recognition result still uses the draft from the start of dictation.
      if (!fromDictation && (recognitionRef.current || heldVoice.current)) cancelVoice();
      localRevisionRef.current += 1;
      dismissPrediction();
    }
    textRef.current = value;
    setText(value);
    onDraftChangeRef.current?.(value);
  };

  const resizeComposer = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${el.scrollHeight}px`;
  }, []);

  useLayoutEffect(() => { resizeComposer(); }, [resizeComposer, text, usesSkillEditor]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let width = el.getBoundingClientRect().width;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      const next = el.getBoundingClientRect().width;
      if (next !== width) { width = next; resizeComposer(); }
    });
    observer?.observe(el);
    window.addEventListener("resize", resizeComposer);
    return () => { observer?.disconnect(); window.removeEventListener("resize", resizeComposer); };
  }, [resizeComposer, usesSkillEditor]);

  const workspaceUnavailable = workspaceStatus !== "ready";
  const catalogCwd = workspaceUnavailable ? undefined : cwd || defaultWorkspaceCwd;
  const draftCatalog = useRef(workspaceStatus);
  const loadDraftSkillLabels = async (value: string) => {
    if (workspaceStatus === "checking" || !/(?:^|\s)\/[^\s/]/.test(value) || !slashCommandsEnabled) return;
    const epoch = scopeEpochRef.current;
    try {
      const skills = await skillsList(catalogCwd);
      if (!isCurrentDraftEpoch(epoch) || draftCatalog.current !== workspaceStatus) return;
      const labels = new Map<string, string>();
      for (const skill of skills) {
        if (!skill.enabled || skill.userInvocable === false) continue;
        labels.set(`/${skill.name.toLowerCase()}`, skill.displayName || skill.name);
        if (skill.qualifiedName) labels.set(`/${skill.qualifiedName.toLowerCase()}`, skill.displayName || skill.name);
      }
      const references = [...skillReferences(textRef.current, labels)];
      if (references.length) setSkillLabels(previous => {
        const next = new Map(previous);
        for (const { command, label } of references) {
          if (!next.has(command.toLowerCase())) next.set(command.toLowerCase(), label);
        }
        return next;
      });
    } catch { /* The saved slash commands remain editable as text. */ }
  };

  // Restore before applying explicit template/edit commands. A same-scope
  // external reset must reach the textarea; ordinary typing already has the
  // same value and must not move its selection or rewrite the persisted draft.
  useEffect(() => {
    const scope = draftKey === undefined ? undefined : String(draftKey);
    const changedScope = draftScopeRef.current !== scope;
    const catalogChanged = draftCatalog.current !== workspaceStatus;
    draftCatalog.current = workspaceStatus;
    if (changedScope) {
      scopeEpochRef.current += 1;
      setOriginalPrompt(null);
      setExpandedDraft(null);
      setSkillLabels(new Map());
      cancelVoice();
      ownedAttachmentPathsRef.current.clear();
      attachmentSizesRef.current.clear();
      histRef.current = createInputHistory();
      histCursorRef.current = 0;
      draftRef.current = "";
      localRevisionRef.current += 1;
      setSending(false);
      stopPendingRef.current = null;
      setStopping(false);
    }
    draftScopeRef.current = scope;
    if (scope !== undefined) {
      const restoredText = draft ?? "";
      const changedText = textRef.current !== restoredText;
      if (changedText) {
        cancelEnhancement();
        setOriginalPrompt(null);
        textRef.current = restoredText;
        setText(restoredText);
        setCursorPos(restoredText.length);
        localRevisionRef.current += 1;
      }
      if (changedScope || changedText || catalogChanged) void loadDraftSkillLabels(restoredText);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, draft, workspaceStatus]);

  useEffect(() => {
    if (draftScopeRef.current === undefined) return;
    const restored = draftAttachments(draftScopeRef.current);
    if (restored.length === attachmentsRef.current.length && restored.every((path, index) => path === attachmentsRef.current[index])) return;
    attachmentsRef.current = restored;
    setAttachments(restored);
    localRevisionRef.current += 1;
  }, [draftKey, persistedRevision]);

  // One-shot seed: when the parent supplies initialText, fill the textarea and
  // focus it so the user can immediately edit/send.
  useEffect(() => {
    if (initialText !== undefined && initialText !== null) {
      updateText(initialText);
      setCursorPos(initialText.length);
      onInitialTextConsumed?.();
      void loadDraftSkillLabels(initialText);
      requestAnimationFrame(() => {
        if (!document.activeElement?.closest('[aria-modal="true"]')) inputElement()?.focus();
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialText]);

  // 受控填充:点击模板/切换标签时由父组件驱动,把内容写入输入框并聚焦。
  // 用 nonce 而不是 externalText 本身做依赖,这样连续点同一个模板也能重新触发。
  useEffect(() => {
    // Zero is the idle value used by HomePage and ChatView, not a command.
    if (externalTextNonce === undefined || externalTextNonce === 0) return;
    const next = externalText ?? "";
    updateText(next); // 同步草稿:模板写入也算当前草稿内容。
    if (externalAttachments !== undefined) {
      const replacement = [...new Set(externalAttachments)].slice(0, MAX_ATTACHMENT_COUNT);
      discardOwnedAttachments(
        attachmentsRef.current.filter((path) => !replacement.includes(path)),
      );
      // Edit-resend attachments already belong to chat history and must
      // survive removal or navigation from this Composer.
      for (const path of replacement) ownedAttachmentPathsRef.current.delete(path);
      updateAttachments(replacement);
    }
    setCursorPos(next.length);
    void loadDraftSkillLabels(next);
    requestAnimationFrame(() => {
      const el = inputElement();
      if (!el || document.activeElement?.closest('[aria-modal="true"]')) return;
      el.focus();
      selectInput(next.length);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalTextNonce]);

  // A logical dictation may span several native recognition sessions.
  const startVoice = () => {
    const provider = getActiveAsr() ?? (webSpeechAsr.isAvailable() ? webSpeechAsr : null);
    if (!provider) {
      onToast?.("当前环境不支持语音输入");
      return;
    }
    cancelEnhancement();
    const epoch = scopeEpochRef.current;
    const voiceSession = ++voiceSessionRef.current;
    const baseText = textRef.current;
    const separator = baseText && !/\s$/.test(baseText) ? " " : "";
    let committedText = "";
    let visibleTranscript = "";
    let ended = false;
    const isCurrentVoice = () => !ended && isCurrentDraftEpoch(epoch) && voiceSessionRef.current === voiceSession;
    const showTranscript = (transcript: string) => {
      if (!isCurrentVoice()) return;
      visibleTranscript = transcript;
      updateText(`${baseText}${separator}${transcript}`, true);
    };
    const finish = () => {
      if (!isCurrentVoice()) return;
      ended = true;
      if (recognitionRef.current && heldVoice.current?.recognition === recognitionRef.current) clearHeldVoice();
      recognitionRef.current = null;
      setVoiceStatus("idle");
      const rawDraft = `${baseText}${separator}${visibleTranscript}`;
      if (!visibleTranscript.trim() || textRef.current !== rawDraft) return;
      const revision = localRevisionRef.current;
      void refineDictation(visibleTranscript, modelId).then(refined => {
        if (!refined || !isCurrentDraftEpoch(epoch) || voiceSessionRef.current !== voiceSession
          || localRevisionRef.current !== revision || textRef.current !== rawDraft) return;
        updateText(`${baseText}${separator}${refined}`, true);
      }).catch(() => { /* The original transcript is already in the draft. */ });
    };
    setVoiceStatus("listening");
    try {
      const stopRecognition = provider.listen("zh-CN", {
        onInterim: interim => showTranscript(committedText + interim),
        onFinal: finalDelta => {
          if (!isCurrentVoice()) return;
          committedText += finalDelta;
          showTranscript(committedText);
        },
        onError: reason => {
          if (!isCurrentVoice()) return;
          ended = true;
          cancelVoice();
          const message = reason === "not-allowed" || reason === "service-not-allowed"
            ? "未授予麦克风或语音识别权限"
            : reason === "audio-capture"
              ? "未检测到可用麦克风"
              : reason === "no-speech"
                ? "没有检测到语音，已结束语音输入，点击麦克风可重试"
                : reason === "start-failed"
                  ? "无法启动语音识别，请重试"
                  : `语音识别错误：${reason}`;
          onToast?.(message);
        },
        onEnd: finish,
      });
      // Providers may synchronously fail/end inside listen(). Never overwrite
      // that terminal state with a stale stop handle or a listening indicator.
      if (isCurrentVoice()) {
        const recognition = { stop: stopRecognition, stopping: false };
        recognitionRef.current = recognition;
        return recognition;
      }
      if (stopRecognition.abort) stopRecognition.abort();
      else stopRecognition();
    } catch {
      if (isCurrentVoice()) {
        finish();
        onToast?.("无法启动语音识别，请重试");
      }
    }
  };

  const toggleVoice = () => {
    clearHeldVoice();
    if (recognitionRef.current) stopVoice(recognitionRef.current);
    else startVoice();
  };

  const startVoiceRef = useRef(startVoice);
  useLayoutEffect(() => { startVoiceRef.current = startVoice; });

  useLayoutEffect(() => {
    const input = inputElement();
    if (voiceBinding !== "Alt" || !voiceReady || !input) return;

    const isDraftHidden = () => Boolean(input.closest("[hidden], [inert]")) || getComputedStyle(input).visibility === "hidden";
    const canStartHold = () => input.isConnected && !input.matches(':disabled, [aria-disabled="true"]') && !isDraftHidden()
      && !document.hidden && !isGlobalShortcutBlocked() && !composingRef.current
      && !recognitionRef.current
      && (document.activeElement === input || !isTextEntryElement(document.activeElement));
    const onKeyDown = (event: KeyboardEvent) => {
      // 按下其它键会中断长按，即使此时焦点已经移到其它控件。
      if (!isSoloAlt(event)) {
        releaseHeldVoice();
        return;
      }
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229
        || event.repeat || heldVoice.current || !canStartHold()) return;
      event.preventDefault();
      const held: HeldVoice = { code: event.code === "AltLeft" || event.code === "AltRight" ? event.code : undefined };
      heldVoice.current = held;
      // 管理页会隐藏草稿并保留挂载。仅在长按期间观察输入框及其祖先。
      held.visibilityObserver = new MutationObserver(() => {
        if (isDraftHidden()) releaseHeldVoice();
      });
      for (let element: HTMLElement | null = input; element; element = element.parentElement) {
        held.visibilityObserver.observe(element, { attributeFilter: ["hidden", "inert"] });
      }
      held.timer = window.setTimeout(() => {
        if (heldVoice.current !== held) return;
        if (!canStartHold()) {
          clearHeldVoice();
          return;
        }
        const recognition = startVoiceRef.current();
        if (heldVoice.current !== held) {
          if (recognition) stopVoice(recognition);
          return;
        }
        if (!recognition) {
          clearHeldVoice();
          return;
        }
        held.recognition = recognition;
        if (document.activeElement !== input) {
          input.focus();
          selectInput(textRef.current.length);
        }
      }, VOICE_HOLD_DELAY_MS);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      const held = heldVoice.current;
      if (!held) return;
      const hasAltCode = event.code === "AltLeft" || event.code === "AltRight";
      if (held.code && hasAltCode ? event.code === held.code : event.key === "Alt") {
        event.preventDefault();
        releaseHeldVoice();
      }
    };
    const onFocusIn = () => {
      if (heldVoice.current && !heldVoice.current.recognition && !canStartHold()) clearHeldVoice();
    };
    const onVisibilityChange = () => { if (document.hidden) releaseHeldVoice(); };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("focusin", onFocusIn);
    window.addEventListener("blur", releaseHeldVoice);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("blur", releaseHeldVoice);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      releaseHeldVoice();
    };
  }, [draftKey, usesSkillEditor, voiceBinding, voiceReady, clearHeldVoice, releaseHeldVoice, stopVoice]);

  useEffect(() => {
    if (!voiceReady) cancelVoice();
  }, [voiceReady, cancelVoice]);
  useEffect(() => () => cancelVoice(), [cancelVoice]);

  // Drag-hover state drives the drop overlay. The actual path collection is
  // driven by Tauri's native onDragDropEvent below — the DOM-level
  // onDragEnter/Over/Leave only sees File blobs without local paths, so we
  // never trust them for attachment ingestion.
  const [dragHovering, setDragHovering] = useState(false);

  // Tauri 2 delivers file drop events with absolute local paths through
  // `getCurrentWebview().onDragDropEvent`. This is the only reliable way to
  // obtain real paths in a desktop webview; DOM `onDrop` only sees File
  // blobs. The listener lives for the lifetime of this Composer instance.
  useEffect(() => {
    if (!active) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    (async () => {
      try {
        const webview = getCurrentWebview();
        const dispose = await webview.onDragDropEvent((event) => {
          const payload = (event as { payload?: unknown }).payload as
            | { type: string; paths?: string[]; position?: { x: number; y: number } }
            | undefined;
          if (!payload) return;
          // The WebView reports drops even while capability management hides
          // this Composer and preserves its draft for the return journey.
          const input = inputElement();
          if (!input || input.closest("[hidden], [inert]") || draftOnlyRef.current || getComputedStyle(input).visibility === "hidden") {
            setDragHovering(false);
            return;
          }
          const pane = input.closest("[data-composer-pane]");
          const point = payload.position;
          const hit = point && nativeDropTarget(point);
          const main = input.closest(".chatview__main, .project-workspace-main");
          const group = main?.closest(".chatview, .project-hub")?.querySelector(".project-group-panel:not([hidden])");
          if (group && !main?.contains(hit ?? null)) {
            setDragHovering(false);
            return;
          }
          if (pane?.closest(".chatview--with-panel")) {
            const targetPane = hit?.closest("[data-composer-pane]");
            if (targetPane ? targetPane !== pane : pane.matches(".workspace-side-chat")) {
              setDragHovering(false);
              return;
            }
          }
          switch (payload.type) {
            case "enter":
            case "over":
              setDragHovering(true);
              break;
            case "leave":
              setDragHovering(false);
              break;
            case "drop": {
              const paths = payload.paths ?? [];
              if (paths.length === 0) {
                setDragHovering(false);
                return;
              }
              setDragHovering(false);
              void addPathAttachments(paths);
              break;
            }
            default:
              break;
          }
        });
        if (cancelled) {
          dispose();
        } else {
          unlisten = dispose;
        }
      } catch (error) {
        // 非桌面环境或权限被拒 —— 让粘贴路径继续工作,不影响主流程。
        if (!cancelled) {
          onToast?.(`拖拽监听不可用：${String(error).replace(/^Error:\s*/, "")}`);
        }
      }
    })();
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  /** Handle supported clipboard files without disturbing ordinary text/HTML paste. */
  const handlePaste = async (
    event: Pick<ClipboardEvent, "clipboardData" | "preventDefault">,
  ) => {
    const epoch = scopeEpochRef.current;
    const items = event.clipboardData?.items;
    const extracted = extractFilesFromClipboard(
      items as unknown as ArrayLike<{ kind: string; type: string; getAsFile(): File | Blob | null }> | undefined,
    );
    // 拆分:接受的多类型 + 拒绝的不可执行/不可支持文件
    const supported = extracted.filter((item) => item.kind !== AttachmentKind.Unsupported);
    const unsupported = extracted.filter((item) => item.kind === AttachmentKind.Unsupported);
    if (supported.length === 0 && unsupported.length === 0) return;
    // 全部被拒:给用户明确反馈,告知至少一个不被支持
    if (supported.length === 0) {
      event.preventDefault();
      onToast?.(`剪贴板中的文件类型不支持（${unsupported[0].suggestedName}）`);
      return;
    }
    event.preventDefault();
    let currentBytes: number;
    try {
      currentBytes = await currentAttachmentBytes(epoch);
    } catch (error) {
      if (!isCurrentDraftEpoch(epoch)) return;
      onToast?.(`无法检查现有附件：${String(error).replace(/^Error:\s*/, "")}`);
      return;
    }
    if (!isCurrentDraftEpoch(epoch)) return;
    const preflight: AttachmentAdmissionSummary = {
      added: 0,
      acceptedPaths: [],
      duplicates: 0,
      oversized: 0,
      countLimited: 0,
      totalLimited: 0,
    };
    preflight.oversized = supported.filter(
      (item) => item.blob.size > MAX_ATTACHMENT_FILE_BYTES,
    ).length;
    if (attachmentsRef.current.length + supported.length > MAX_ATTACHMENT_COUNT) {
      preflight.countLimited = supported.length;
    }
    const pastedBytes = supported.reduce((total, item) => total + item.blob.size, 0);
    if (currentBytes + pastedBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
      preflight.totalLimited = supported.length;
    }
    // Clipboard batches are atomic: silently accepting only part of a paste is
    // hard to notice and can make the model answer from incomplete context.
    if (preflight.oversized || preflight.countLimited || preflight.totalLimited) {
      onToast?.(attachmentAdmissionMessage(preflight, unsupported.length));
      return;
    }
    const saved: string[] = [];
    const savedStats: AttachmentFileStat[] = [];
    let failed = 0;
    for (const item of supported) {
      if (!isCurrentDraftEpoch(epoch)) break;
      try {
        const bytes = await blobToBytes(item.blob);
        if (!isCurrentDraftEpoch(epoch)) break;
        const path = await saveAttachmentBlob({
          bytes,
          mime: item.mime,
          suggestedName: item.suggestedName,
        });
        saved.push(path);
        savedStats.push({ inputPath: path, path, sizeBytes: item.blob.size });
      } catch (error) {
        failed += 1;
        // 单张失败不影响其它文件继续落盘。
      }
    }
    if (!isCurrentDraftEpoch(epoch)) {
      discardUnsentAttachments(saved);
      return;
    }
    let admitted: AttachmentAdmissionSummary = {
      added: 0,
      acceptedPaths: [],
      duplicates: 0,
      oversized: 0,
      countLimited: 0,
      totalLimited: 0,
    };
    if (savedStats.length > 0) {
      try {
        admitted = await admitAttachmentFiles(savedStats, epoch);
      } catch {
        failed += savedStats.length;
      }
      const accepted = new Set(admitted.acceptedPaths);
      for (const path of admitted.acceptedPaths) {
        ownedAttachmentPathsRef.current.add(path);
      }
      discardUnsentAttachments(saved.filter((path) => !accepted.has(path)));
    }
    if (!isCurrentDraftEpoch(epoch)) return;
    admitted.oversized += preflight.oversized;
    admitted.countLimited += preflight.countLimited;
    admitted.totalLimited += preflight.totalLimited;
    onToast?.(attachmentAdmissionMessage(admitted, unsupported.length, failed));
  };

  const [sending, setSending] = useState(false);
  const [workspacePicking, setWorkspacePicking] = useState(false);
  const workspacePickingRef = useRef(false);
  const selectWorkspace = (next: string, trigger?: HTMLButtonElement | null) => {
    // Project drafts already own this confirmation with their project scope.
    if (next === (automaticWorkspace ? "" : cwd || "") || !hasRelativeWorkspaceMention(textRef.current)) {
      onSelectWorkspace?.(next, trigger);
      return;
    }
    const epoch = scopeEpochRef.current;
    confirmWorkspaceChange({
      title: "更改草稿的工作目录？",
      description: "相对 @ 引用将按新目录解析，请在发送前核对。",
      confirmLabel: "切换目录",
      returnFocus: trigger,
      action: () => { if (isCurrentDraftEpoch(epoch)) onSelectWorkspace?.(next, trigger); },
    });
  };
  const replacingTurn = sendNowPending && !goalActive;
  const stop = async () => {
    if (stopPendingRef.current !== null || cancelling || disabled || replacingTurn || workspacePickingRef.current || submissionLock.current === scopeEpochRef.current) return;
    const epoch = scopeEpochRef.current;
    stopPendingRef.current = epoch;
    setStopping(true);
    try {
      await onCancel();
    } catch (error) {
      if (isCurrentDraftEpoch(epoch)) onToast?.(`停止失败：${String(error).replace(/^Error:\s*/, "")}`);
    } finally {
      if (stopPendingRef.current === epoch) {
        stopPendingRef.current = null;
        if (isCurrentDraftEpoch(epoch)) setStopping(false);
      }
    }
  };
  const submissionLock = useRef<number | null>(null);

  const captureSubmission = (): DraftSubmission => {
    // Submit exactly the visible draft; late dictation must not repopulate it.
    cancelVoice();
    cancelEnhancement();
    return {
      scope: draftScopeRef.current,
      scopeEpoch: scopeEpochRef.current,
      revision: draftScopeRef.current === undefined ? 0 : draftRevision(draftScopeRef.current),
      localRevision: localRevisionRef.current,
      attachmentPaths: [...attachmentsRef.current],
    };
  };

  const finishAcceptedSubmission = (submittedText: string, submission: DraftSubmission) => {
    const { scope } = submission;
    if (scope === draftScopeRef.current && isCurrentDraftEpoch(submission.scopeEpoch) && submittedText.trim()) {
      histRef.current = pushHistory(histRef.current, submittedText);
      histCursorRef.current = histRef.current.items.length;
    }
    if (scope !== undefined && draftRevision(scope) !== submission.revision) return;
    if (scope !== draftScopeRef.current || !isCurrentDraftEpoch(submission.scopeEpoch)) {
      // Consume only the submitted version. A new draft may reuse this scope
      // after navigation, even when its text happens to be identical.
      onDraftChange?.("");
      if (scope !== undefined) saveDraftAttachments(scope, [], submission.attachmentPaths);
      return;
    }
    if (localRevisionRef.current !== submission.localRevision) return;
    if (submittedText.trim()) draftRef.current = "";
    discardOwnedAttachments([...ownedAttachmentPathsRef.current]);
    updateText("");
    updateAttachments([]);
    onClearSceneTag?.();
  };

  const dispatchControlCommand = async (submittedText: string): Promise<boolean> => {
    if (submissionLock.current === scopeEpochRef.current || awaitingQuestion || disabled || sendDisabled || cancelling || stopPendingRef.current !== null || workspacePickingRef.current) return false;
    if (attachmentsRef.current.length > 0 || !onControl) return false;
    const action = parseSessionControlCommand(submittedText);
    if (!action) return false;
    submissionLock.current = scopeEpochRef.current;
    setSending(true);
    const submission = captureSubmission();
    try {
      const result = onControl(action);
      const accepted = result && typeof (result as PromiseLike<boolean | void>).then === "function"
        ? await result
        : result;
      if (accepted !== false) finishAcceptedSubmission(submittedText, submission);
    } catch (error) {
      onToast?.(`${action === "pause" ? "暂停" : "停止"}失败：${String(error).replace(/^Error:\s*/, "")}`);
    } finally {
      if (submissionLock.current === submission.scopeEpoch) submissionLock.current = null;
      if (isCurrentDraftEpoch(submission.scopeEpoch)) setSending(false);
    }
    return true;
  };

  const submissionBody = (text: string) => {
    const context = sceneTag ? `【${sceneTag.label}】` : "";
    const skillCommand = slashCommandsEnabled ? resolveBuiltinSkillCommand(text, context) : null;
    return skillCommand ?? `${context}${text}`;
  };

  const send = async () => {
    const t = textRef.current.trim();
    if ((!t && attachmentsRef.current.length === 0 && !allowContextOnly) || sending || disabled || sendDisabled || cancelling || stopPendingRef.current !== null || workspacePickingRef.current || awaitingQuestion || submissionLock.current === scopeEpochRef.current) return;
    if (sendWaitHint) {
      onToast?.(sendWaitHint);
      return;
    }
    if (t && attachmentsRef.current.length === 0 && onControl && parseSessionControlCommand(t)) {
      await dispatchControlCommand(t);
      return;
    }
    if (streaming || !apiReady) return;
    if (documentBlock) { onToast?.(documentBlock); return; }

    // Desktop-owned slash commands never enter the model transcript. The
    // Runtime receives the canonical Skill command through onSend/ACP.
    const invocation = parseSlashInvocation(t);
    if (slashCommandsEnabled && invocation?.name === "json" && !invocation.args) {
      onToast?.("请在 /json 后说明要输出的内容");
      return;
    }
    if (slashCommandsEnabled && invocation?.name === "read-all" && !canReadAllAttachments(attachmentsRef.current, sharedTask)) {
      onToast?.(!sharedTask ? "请先选择可全文核对的文档或纯文本附件" : attachmentsRef.current.length
        ? taskDocumentFormats : "群附件仅在首次执行时可用。请添加本轮附件，或在新任务启动时勾选全文核对。");
      return;
    }
    if (slashCommandsEnabled && invocation && isClientSlashCommand(invocation.name)) {
      if (!onClientSlashCommand) {
        onToast?.(`当前页面无法执行 /${invocation.name}`);
        return;
      }
      submissionLock.current = scopeEpochRef.current;
      setSending(true);
      const submission = captureSubmission();
      try {
        const result = onClientSlashCommand(invocation);
        const accepted = result && typeof (result as PromiseLike<boolean | void>).then === "function"
          ? await result
          : result;
        if (accepted === false) return;
        finishAcceptedSubmission(t, submission);
      } catch (error) {
        onToast?.(`命令执行失败：${String(error).replace(/^Error:\s*/, "")}`);
      } finally {
        if (submissionLock.current === submission.scopeEpoch) submissionLock.current = null;
        if (isCurrentDraftEpoch(submission.scopeEpoch)) setSending(false);
      }
      return;
    }

    const body = submissionBody(t);
    submissionLock.current = scopeEpochRef.current;
    setSending(true);
    const submittedAttachments = [...attachmentsRef.current];
    const submission = captureSubmission();
    const pendingOwnedAttachments = beginAttachmentSubmission(submittedAttachments);
    try {
      const message = body || (submittedAttachments.length ? "请分析附件。" : "");
      const result = reading ? onSend(message, submittedAttachments, reading) : onSend(message, submittedAttachments);
      const accepted = result && typeof (result as PromiseLike<boolean | void>).then === "function"
        ? await result
        : result;
      if (accepted === false) {
        rejectAttachmentSubmission(pendingOwnedAttachments, submission.scope);
        return;
      }
    } catch (error) {
      rejectAttachmentSubmission(pendingOwnedAttachments, submission.scope);
      onToast?.(`发送失败：${String(error).replace(/^Error:\s*/, "")}`);
      return;
    } finally {
      if (submissionLock.current === submission.scopeEpoch) submissionLock.current = null;
      if (isCurrentDraftEpoch(submission.scopeEpoch)) setSending(false);
    }
    finishAcceptedSubmission(body, submission);
  };

  /** Preserve the draft until durable queue admission succeeds. */
  const enqueue = async () => {
    if (reading || documentBlock) { onToast?.("请等当前回复结束再核对文档接收方并发送"); return; }
    const t = textRef.current.trim();
    if ((!t && attachmentsRef.current.length === 0 && !allowContextOnly) || sending || disabled || sendDisabled || cancelling || stopPendingRef.current !== null || workspacePickingRef.current || awaitingQuestion || submissionLock.current === scopeEpochRef.current) return;
    if (t && attachmentsRef.current.length === 0 && onControl && parseSessionControlCommand(t)) {
      await dispatchControlCommand(t);
      return;
    }
    const invocation = parseSlashInvocation(t);
    if (slashCommandsEnabled && invocation?.name === "read-all" && !canReadAllAttachments(attachmentsRef.current, sharedTask)) {
      onToast?.(!sharedTask ? "请先选择可全文核对的文档或纯文本附件" : attachmentsRef.current.length
        ? taskDocumentFormats : "群附件仅在首次执行时可用。请添加本轮附件，或在新任务启动时勾选全文核对。");
      return;
    }
    if (slashCommandsEnabled && invocation?.name === "json" && !invocation.args) {
      onToast?.("请在 /json 后说明要输出的内容");
      return;
    }
    if (
      !streaming
      || !onEnqueue
      || sendNowPending
      || awaitingQuestion
      || disabled
      || !apiReady
    ) return;

    const body = submissionBody(t);
    submissionLock.current = scopeEpochRef.current;
    setSending(true);
    const submittedAttachments = [...attachmentsRef.current];
    const submission = captureSubmission();
    const pendingOwnedAttachments = beginAttachmentSubmission(submittedAttachments);
    try {
      const result = onEnqueue(body || (submittedAttachments.length ? "请分析附件。" : ""), submittedAttachments);
      const accepted = result && typeof (result as PromiseLike<boolean | void>).then === "function"
        ? await result
        : result;
      if (accepted === false) {
        rejectAttachmentSubmission(pendingOwnedAttachments, submission.scope);
        return;
      }
      finishAcceptedSubmission(body, submission);
    } catch (error) {
      rejectAttachmentSubmission(pendingOwnedAttachments, submission.scope);
      if (isCurrentDraftEpoch(submission.scopeEpoch)) onToast?.(`加入待发送队列失败：${String(error).replace(/^Error:\s*/, "")}`);
    } finally {
      if (submissionLock.current === submission.scopeEpoch) submissionLock.current = null;
      if (isCurrentDraftEpoch(submission.scopeEpoch)) setSending(false);
    }
  };

  const pickFiles = async () => {
    const epoch = scopeEpochRef.current;
    try {
      const paths = await filesystemPickFiles({ maxFiles: 20 });
      if (!isCurrentDraftEpoch(epoch) || paths.length === 0) return;
      await addPathAttachments(paths);
    } catch (error) {
      if (!isCurrentDraftEpoch(epoch)) return;
      onToast?.(`选择附件失败：${String(error).replace(/^Error:\s*/, "")}`);
    }
  };

  // Cursor tracking for command and mention autocomplete.
  const [cursorPos, setCursorPos] = useState(0);
  const [caretAfterSkill, setCaretAfterSkill] = useState(false);
  const [mentionInputFocused, setMentionInputFocused] = useState(false);
  const composerRef = useRef<HTMLElement>(null);
  const composerWrapRef = useRef<HTMLDivElement>(null);
  const mentionCwd = catalogCwd;
  const mentionsEnabled = mentionInputFocused && !draftOnly && canEditDraft && !awaitingQuestion && !disabled && !expandedDraft;
  const mentionCandidates = useWorkspaceMentions(mentionCwd, mentionsEnabled && filePaths === undefined && Boolean(atTokenAtCursor(text, cursorPos)));
  const updateTextAndCaret = (next: string, cursor: number) => {
    const epoch = scopeEpochRef.current;
    updateText(next);
    setCursorPos(cursor);
    requestAnimationFrame(() => {
      if (!isCurrentDraftEpoch(epoch) || textRef.current !== next) return;
      inputElement()?.focus({ preventScroll: true });
      selectInput(cursor);
    });
  };
  const slashCommandsRef = useRef<SlashCommandsHandle>(null);
  const atMenuRef = useRef<AtMentionHandle>(null);
  const composingRef = useRef(false);
  const isPromptCommand = (value: string) => Boolean(parseSessionControlCommand(value)
    || slashCommandsEnabled && (parseSlashInvocation(value) || value.trim() === "/"));
  const toggleEnhancePrompt = async () => {
    if (enhancementRequest.current) {
      cancelEnhancement();
      return;
    }
    if (originalPrompt !== null) {
      updateTextAndCaret(originalPrompt, originalPrompt.length);
      return;
    }
    const original = textRef.current;
    if (!canEnhancePrompt || composingRef.current || !original.trim() || isPromptCommand(original)) return;
    const epoch = scopeEpochRef.current;
    const scope = draftScopeRef.current;
    const revision = scope === undefined ? 0 : draftRevision(scope);
    const request = new AbortController();
    enhancementRequest.current = request;
    setEnhancingPrompt(true);
    let result: string | null = null;
    try {
      result = await enhancePrompt(original, modelId, request.signal);
    } catch (error) {
      if (!request.signal.aborted) onToast?.(`增强提示词失败：${String(error).replace(/^Error:\s*/, "")}`);
    } finally {
      if (enhancementRequest.current === request) {
        enhancementRequest.current = null;
        setEnhancingPrompt(false);
      }
    }
    if (request.signal.aborted || !result || !isCurrentDraftEpoch(epoch) || textRef.current !== original
      || (scope !== undefined && draftRevision(scope) !== revision)
      || result === original.trim()) return;
    const references = (value: string) => JSON.stringify([
      [...value.matchAll(/(?:^|\s)(@"(?:[^"\\]|\\.)*"|@[^\s]+)(?=\s|$)/gu)].map(match => match[1]),
      [...skillReferences(value, skillLabels)].map(({ command }) => command),
      mentionMembers?.filter(({ name }) => value.includes(`@${name}`)).map(({ id }) => id),
    ]);
    if (isPromptCommand(result) || references(original) !== references(result)) {
      onToast?.("增强结果改动了命令或引用，已保留原草稿");
      return;
    }
    updateText(result);
    setCursorPos(result.length);
    setOriginalPrompt(original);
  };
  // The shared parser skips command arguments and recognizes desktop Skill titles.
  const slashCursor = usesSkillEditor && caretAfterSkill ? 0 : cursorPos;
  const slashVisible = slashCommandsEnabled && !!slashTokenAtCursor(text, slashCursor) && apiReady && !streaming;
  const visiblePrediction = prediction && prediction.sessionId === String(draftKey)
    && predictionKey !== dismissedPrediction && !text.length && !(draft ?? "").length
    && !attachments.length && !allowContextOnly && !voiceActive && !composing && !expandedDraft && !sceneTag
    && apiReady && !streaming && !sending && !cancelling && !sendNowPending
    && !awaitingQuestion && !disabled && !sendDisabled && !slashVisible ? prediction : null;

  const acceptPrediction = (suggestedText: string) => {
    const epoch = scopeEpochRef.current;
    inputElement()?.focus({ preventScroll: true });
    // Filling a suggestion stays separate from sending it.
    updateText(suggestedText);
    setCursorPos(suggestedText.length);
    requestAnimationFrame(() => {
      if (isCurrentDraftEpoch(epoch) && textRef.current === suggestedText) {
        selectInput(suggestedText.length);
      }
    });
  };

  const rememberSkillLabel = (command: string, label: string) => {
    const key = command.toLowerCase();
    setSkillLabels(previous => previous.get(key) === label ? previous : new Map(previous).set(key, label));
  };

  const handleSlashPick = (command: string, skillLabel?: string) => {
    const replacement = replaceSlashToken(text, cursorPos, command);
    if (!replacement) return;
    if (skillLabel) rememberSkillLabel(command, skillLabel);
    updateTextAndCaret(replacement.text, replacement.cursor);
  };

  useLayoutEffect(() => {
    if (mentionInputFocused && !expandedDraft) {
      inputElement()?.focus({ preventScroll: true });
      selectInput(cursorPos);
    }
    // Transfer focus and the text offset only when the input surface changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usesSkillEditor]);

  const handleInputChange = (value: string) => {
    updateText(value);
    histCursorRef.current = histRef.current.items.length;
  };

  const handleInputKeyDown = (e: KeyboardEvent) => {
    // WebView2 can report the IME's final Enter with isComposing=false
    // and keyCode=229. Do not send, choose a menu row or navigate
    // history until composition has actually finished.
    if (composingRef.current || e.isComposing || e.keyCode === 229) return;
    if (draftOnly) {
      if (sendWaitHint && matchesShortcut("send", e)) {
        e.preventDefault();
        if (!e.repeat) void send();
      }
      return;
    }
    if (voiceReady && voiceBinding !== "Alt" && matchesShortcut("voice", e) && !isGlobalShortcutBlocked()) {
      e.preventDefault();
      if (!e.repeat) toggleVoice();
      return;
    }
    if (visiblePrediction && e.key === "Escape") {
      e.preventDefault();
      dismissPrediction();
      return;
    }
    if (atMenuRef.current?.handleKeyDown(e)) {
      if (e.key === "Escape") e.stopPropagation();
      return;
    }
    if (
      !e.isComposing
      && slashCommandsRef.current?.handleKeyDown(e)
    ) {
      return;
    }
    const wantsSend = matchesShortcut("send", e);
    const acceptsPrediction = e.key === "Tab" || e.key === "ArrowRight" || (e.key === "Enter" && wantsSend);
    if (visiblePrediction && acceptsPrediction && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (e.repeat) return;
      acceptPrediction(visiblePrediction.text);
      return;
    }
    if (wantsSend) {
      e.preventDefault();
      if (e.repeat) return;
      if (streaming) void enqueue();
      else void send();
      return;
    }
    if (matchesShortcut("newline", e)) {
      if (!usesSkillEditor && e.key === "Enter" && !e.altKey && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (skillEditor.current) {
        skillEditor.current.insertText("\n");
      } else {
        const input = ref.current;
        if (input) {
          input.setRangeText("\n", input.selectionStart, input.selectionEnd, "end");
          updateText(input.value);
          setCursorPos(input.selectionStart);
        }
      }
      return;
    }
    if (e.key === "Enter" && !e.altKey && !e.ctrlKey && !e.metaKey) e.preventDefault();
    // 输入历史 arrow-key recall(对齐 EchoAgent use-input-history)。
    // 仅在未组合输入(中文输入法)且非 slash 菜单可见时响应。
    if (!slashVisible && !e.isComposing) {
      const [selectionStart] = inputSelection();
      const atFirstLine = selectionStart === 0 || text.length === 0;
      const atLastLine = selectionStart === text.length;
      // 已在历史导航中(cursor < items.length)时,↑/↓ 持续翻页,不受光标位置约束。
      const navigating = histCursorRef.current < histRef.current.items.length;
      if (e.key === "ArrowUp" && (atFirstLine || navigating)) {
        if (histCursorRef.current === histRef.current.items.length) {
          draftRef.current = text; // 进入历史前暂存当前草稿
        }
        const r = navigateHistory(histRef.current, histCursorRef.current, "up", draftRef.current);
        if (r.text !== text) {
          e.preventDefault();
          histCursorRef.current = r.cursor;
          setCursorPos(r.text.length);
          updateText(r.text);
          requestAnimationFrame(() => selectInput(r.text.length));
        }
      } else if (e.key === "ArrowDown" && (atLastLine || navigating)) {
        const r = navigateHistory(histRef.current, histCursorRef.current, "down", draftRef.current);
        if (r.cursor !== histCursorRef.current) {
          e.preventDefault();
          histCursorRef.current = r.cursor;
          setCursorPos(r.text.length);
          updateText(r.text);
          requestAnimationFrame(() => selectInput(r.text.length));
        }
      }
    }
  };

  const showModelPicker = Boolean(onModelChange && models && (models.length > 0 || modelLoading || apiReady || !openSetup));
  const inputDisabled = !canEditDraft || awaitingQuestion || disabled;
  const inputPlaceholder = visiblePrediction ? "" : awaitingQuestion ? "请先处理上方需要确认的事项"
    : !canEditDraft || sceneTag ? ""
    : typeof placeholder === "function" ? placeholder(attachments.length) : placeholder ?? "描述你的任务";

  const composerCls = [
    "echo-composer",
    draftOnly && "echo-composer--draft-only",
    !apiReady && !draftOnly && "echo-composer--disabled",
    !apiReady && !draftOnly && !openSetup && "echo-composer--waiting",
    homeLayout && "echo-composer--home",
    compact && "echo-composer--compact",
    assistantChat && "echo-composer--assistant",
  ].filter(Boolean).join(" ");
  const hasDraft = Boolean(text.trim() || attachments.length || allowContextOnly);
  const showEnhancePrompt = canEnhancePrompt && Boolean(text.trim()) && !isPromptCommand(text);
  const enhancePromptLabel = enhancingPrompt ? "取消增强提示词" : originalPrompt !== null ? "恢复原文" : "增强提示词";
  let voiceTitle = shortcutHint("语音输入", voiceBinding);
  if (voiceStatus === "stopping") voiceTitle = "正在结束语音输入";
  else if (heldVoice.current?.recognition) voiceTitle = "语音输入中，松开结束";
  else if (voiceStatus === "listening") {
    voiceTitle = shortcutHint("停止语音输入", voiceBinding === "Alt" ? null : voiceBinding);
  } else if (voiceBinding === "Alt") {
    voiceTitle = `${shortcutHint("长按开始语音输入", voiceBinding)}，松开结束`;
  }
  const controlCommand = attachments.length === 0 && onControl && parseSessionControlCommand(text);
  const stopAction = streaming && (!hasDraft || controlCommand === "stop");
  const stopBusy = cancelling || stopping;
  const stopDisabled = Boolean(disabled || workspacePicking || replacingTurn || sending || stopBusy);
  const primaryLabel = stopAction ? stopBusy ? "正在停止" : "停止任务"
    : controlCommand ? `${controlCommand === "pause" ? "暂停" : "停止"}任务` : streaming ? "加入队列" : "发送";
  const primaryDisabled = stopAction
    ? stopDisabled
    : Boolean(disabled || sendDisabled || workspacePicking || !(apiReady || sendWaitHint) || sending || stopBusy || awaitingQuestion || sendNowPending || !hasDraft || streaming && !onEnqueue && !controlCommand);
  const primaryTitle = stopAction ? (onControl ? "停止当前执行，保留会话记录。输入 /pause 可暂停任务" : "停止当前执行，保留会话记录")
    : !apiReady && !sendWaitHint ? setupHint
    : controlCommand ? `${controlCommand === "pause" ? "暂停" : "停止"}当前执行`
    : streaming ? "加入队列，当前任务完成后发送（Enter）"
    : sending ? "正在发送" : "发送消息";
  const workspacePicker = showMeta && !permissionInline && !assistantChat && onSelectWorkspace && (
    <WorkspacePicker
      cwd={cwd}
      onSelectWorkspace={selectWorkspace}
      automaticWorkspace={automaticWorkspace}
      defaultWorkspaceCwd={defaultWorkspaceCwd}
      selectionKey={draftKey}
      disabled={composerUnavailable || disabled || sending}
      onBusyChange={busy => { workspacePickingRef.current = busy; setWorkspacePicking(busy); }}
      emptyLabel={homeLayout ? "选择工作区" : undefined}
    />
  );
  const workspaceInHeader = homeLayout && Boolean(workspacePicker);
  const slashCommands = slashCommandsEnabled && apiReady && !streaming && workspaceStatus !== "checking" && (
    <SlashCommands
      ref={slashCommandsRef}
      text={text}
      cursor={slashCursor}
      sessionId={commandSessionId}
      workspaceUnavailable={workspaceUnavailable}
      cwd={cwd}
      refreshKey={commandRefreshKey}
      onPick={handleSlashPick}
    />
  );

  return (
    <div
      ref={composerWrapRef}
      className={
        "echo-composer-wrap" + (homeLayout ? " echo-composer-wrap--home" : "")
      }
    >
      {Object.keys(storageErrors).length > 0 && <div role="alert" className="composer-storage-error">本机保存失败，当前输入仍保留在窗口中。请先复制内容或到「设置 → 数据管理 → 完整数据备份与恢复」导出备份，再重试保存。{Object.values(storageErrors)[0]}</div>}
      {workspaceInHeader && <div className="echo-composer__workspace-header">
        {workspacePicker}
      </div>}
      <section
        ref={composerRef}
        className={composerCls}
        onClick={(event) => {
          const target = event.target as Element;
          if (target.closest('button, input, textarea, select, summary, a, [role="button"], [role="menu"], [role="listbox"], [contenteditable], .composer-attachments, .composer-blocks')) return;
          if (!apiReady && !draftOnly) { openSetup?.(); return; }
          const input = inputElement();
          const [start, end] = inputSelection();
          if (!input || inputDisabled || start !== end) return;
          if (window.getSelection()?.isCollapsed === false) return;
          input.focus({ preventScroll: true });
        }}
        onDragOver={(event) => {
          // SP4: HTML5 fallback for in-webview drag from the file tree.
          // Tauri also fires `onDragDropEvent` with real paths; this branch
          // covers the JS-only event with `application/x-echo-paths` mime.
          if (event.dataTransfer.types.includes("application/x-echo-paths")) {
            event.preventDefault();
            event.dataTransfer.dropEffect = draftOnly ? "none" : "copy";
          }
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes("application/x-echo-paths")) return;
          event.preventDefault();
          if (draftOnly) return;
          const raw = event.dataTransfer.getData("application/x-echo-paths");
          if (!raw) return;
          try {
            const parsed = JSON.parse(raw) as string[];
            if (Array.isArray(parsed) && parsed.length > 0) {
              void addPathAttachments(parsed);
            }
          } catch {
            // Tauri drop fires its own event with real paths; ignore duplicate
            // payloads carrying only a text/plain representation here.
          }
        }}
      >
        {!apiReady && !sendWaitHint && (
          <div className="echo-composer__setup-hint">
            <span role="status">{setupHint}</span>
            {openSetup && <Button size="compact" onClick={openSetup}>打开模型设置</Button>}
          </div>
        )}

        {activeExpertName && (
          <span className="echo-composer__expert-badge" title={`当前专家：${activeExpertName}`}>
            <ThumbImg name={activeExpertName} local={activeExpertAvatar} size={18} shape="circle" />
            <span className="echo-composer__expert-badge__name">{activeExpertName}</span>
            {onDismissExpert && (
              <InlineButton
                type="button"
                className="echo-composer__expert-badge__remove"
                onClick={(event) => {
                  event.stopPropagation();
                  onDismissExpert();
                  if (!inputDisabled) inputElement()?.focus({ preventScroll: true });
                }}
                aria-label="移除已选专家"
                title="移除已选专家"
              >
                <X size={11} strokeWidth={2} />
              </InlineButton>
            )}
          </span>
        )}

        {draftAttachmentControls}
        <AttachmentList key={draftKey ?? "unsaved"} paths={attachments} cwd={cwd} sizes={attachmentSizesRef.current}
          onRemove={path => {
            discardOwnedAttachments([path]);
            updateAttachments(prev => prev.filter(item => item !== path));
            if (attachments.length === 1) inputElement()?.focus({ preventScroll: true });
          }} />
        {documentBlock && <div className="composer-blocks project-chat-echo">
          <small className="project-document-recipient">{documentBlock}</small>
          {scope?.error && <Button type="button" size="compact" onClick={() => setDocumentRetry(n => n + 1)}>重新核对</Button>}
        </div>}
        {reading && !documentBlock && <AttachmentAnalysis key={documentKey} count={attachments.length}
          summary={!readingPlan?.allowTransfer ? "仅在本机" : readingPlan.visual === "none" || !scope?.caps?.maxImages
            ? "仅文字" : reading.mode === "layout" ? "核对版式" : "自动"}>
          <DocumentReadingMode mode={reading.mode} disabled={disabled || sending} onChange={setReadingMode} />
          <span className="project-document-recipient">{!readingPlan?.allowTransfer ? "仅在本机提取，不发给模型"
            : `本机解析 · ${scope?.caps?.recipient} 可接收${readingPlan.visual === "none" || !scope?.caps?.maxImages ? "文字" : "文字和所选范围图像"} · 不发原件，发送后无法收回`}</span>
        </AttachmentAnalysis>}
        {slashCommandsEnabled && canReadAllAttachments(attachments, sharedTask) && (!text.trimStart().startsWith("/") ||
          parseSlashInvocation(text)?.name === "read-all") && <div className="composer-blocks composer-blocks--read-all">
          <Button type="button" size="compact" variant="secondary" disabled={disabled || sending}
            aria-pressed={parseSlashInvocation(text)?.name === "read-all"}
            aria-label={sharedTask ? "全文核对任务附件（仅可见正文）" : undefined}
            title={sharedTask ? "仅核对本轮已授权任务附件的可见正文，不含图像和版式" : "核对每份附件的全部内容，结束时显示核对范围"}
            onClick={() => {
              const current = textRef.current;
              const command = parseSlashInvocation(current);
              const next = command?.name === "read-all"
                ? current.replace(/^\s*\/read-all(?:\s|$)/i, "")
                : `/read-all ${current}`;
              updateTextAndCaret(next, next.length);
            }}>{sharedTask ? "全文核对" : "全文核对附件"}</Button>
        </div>}

        {/* "操作类型"黑色标签(首页选中能力分类后插入,× 可删除) */}
        {sceneTag && (
          <div className="echo-composer__scene-tag" role="group" aria-label={`操作类型 ${sceneTag.label}`}>
            <span className="echo-composer__scene-tag-icon" aria-hidden="true">
              <sceneTag.icon size={14} />
            </span>
            <span className="echo-composer__scene-tag-text">{sceneTag.label}</span>
            <InlineButton
              type="button"
              className="echo-composer__scene-tag-remove"
              aria-label={`移除 ${sceneTag.label}`}
              onClick={(e) => {
                e.stopPropagation();
                onClearSceneTag?.();
              }}
            >
              <X size={12} strokeWidth={2} />
            </InlineButton>
          </div>
        )}

        {/* 拖拽悬停时显示的提示层。仅在 Tauri 投递的 enter/over 事件期间出现,
            DOM 级别的 dragenter 不会触发它,所以非桌面环境自动降级为「无提示」。

            文案同步支持类型范围:之前只说「松开添加附件」暗示仅图片,
            现在明确列出支持的类型(图片 / PDF / 现代 Office / 代码 / 文本 / 数据),
            并在 hover/over 时如能拿到 paths 则即时给出「已添加 N / 跳过 M」的
            预览反馈(只是 hover 提示,真正的反馈在 drop 后的 toast)。 */}
        {!draftOnly && dragHovering && (
          <div
            className="echo-composer__dropzone"
            role="status"
            aria-live="polite"
            data-testid="composer-dropzone"
          >
            <div className="echo-composer__dropzone-title">松开添加附件</div>
            <div className="echo-composer__dropzone-hint">
              支持图片、PDF、DOCX、XLSX、PPTX、代码、文本与数据文件
            </div>
          </div>
        )}

        <div className="echo-composer__editor" data-empty={text.length === 0 || undefined}
          onCompositionStart={() => {
            if (recognitionRef.current || heldVoice.current) cancelVoice();
            cancelEnhancement();
            composingRef.current = true;
            setComposing(true);
            dismissPrediction();
          }}
          onCompositionEnd={() => { composingRef.current = false; setComposing(false); }}
          onFocus={() => setMentionInputFocused(true)}
          onBlur={() => {
            setMentionInputFocused(false);
            if (heldVoice.current && !heldVoice.current.recognition) clearHeldVoice();
            composingRef.current = false;
            setComposing(false);
          }}
        >
          {usesSkillEditor ? <ComposerSkillEditor
            ref={skillEditor}
            value={text}
            labels={skillLabels}
            inputLabel={inputLabel}
            describedBy={visiblePrediction ? predictionDescriptionId : undefined}
            disabled={Boolean(inputDisabled)}
            placeholder={inputPlaceholder}
            onChange={handleInputChange}
            onSelect={(offset, afterSkill) => {
              setCursorPos(offset);
              setCaretAfterSkill(afterSkill);
            }}
            onKeyDown={handleInputKeyDown}
            onPaste={event => { if (!draftOnly) void handlePaste(event); }}
          /> : <textarea
            ref={ref}
            className="echo-composer__input"
            aria-label={inputLabel}
            aria-describedby={visiblePrediction ? predictionDescriptionId : undefined}
            rows={1}
            value={text}
            disabled={inputDisabled}
            placeholder={inputPlaceholder}
            onChange={event => {
              handleInputChange(event.currentTarget.value);
              setCursorPos(event.currentTarget.selectionStart);
            }}
            onSelect={event => setCursorPos(event.currentTarget.selectionStart)}
            onClick={event => setCursorPos(event.currentTarget.selectionStart)}
            onKeyUp={event => setCursorPos(event.currentTarget.selectionStart)}
            onPaste={draftOnly ? undefined : handlePaste}
            onKeyDown={event => {
              handleInputKeyDown(event.nativeEvent);
              if (event.nativeEvent.cancelBubble) event.stopPropagation();
            }}
          />}
          {visiblePrediction && <div className="echo-composer__prediction" aria-hidden="true" data-testid="composer-prediction">
            {visiblePrediction.text}
          </div>}
          {visiblePrediction && <span className="sr-only" id={predictionDescriptionId} role="status">输入建议「{visiblePrediction.text}」。按 Tab、右方向键或 Enter 填入草稿。</span>}
        </div>
        {visiblePrediction && <InlineButton type="button" className="echo-composer__prediction-accept"
          onClick={() => acceptPrediction(visiblePrediction.text)}><Kbd>Tab</Kbd> 填入建议</InlineButton>}
        {(text.length > 400 || text.split("\n").length > 8) && <InlineButton type="button" className="composer-expand-draft"
          disabled={!apiReady || awaitingQuestion || disabled} onClick={event => {
            event.stopPropagation();
            setExpandedDraft({ scope: draftKey === undefined ? undefined : String(draftKey), selection: inputSelection() });
          }}>展开编辑</InlineButton>}
        {!workspaceInHeader && slashCommands}
        {mentionsEnabled && <AtMentionMenu
          key={JSON.stringify([draftKey, mentionCwd])}
          ref={atMenuRef}
          anchorRef={workspaceInHeader ? composerWrapRef : composerRef}
          text={text}
          cursor={cursorPos}
          filePaths={filePaths ?? mentionCandidates.filePaths}
          loading={filePaths === undefined ? mentionCandidates.loading : filePathsLoading}
          fileNotice={filePaths === undefined ? mentionCandidates.notice : filePathsNotice}
          members={mentionMembers}
          onPick={(mention, relativePath, memberId) => {
            if (memberId) onMentionMember?.(memberId);
            if (!memberId && !cwd && automaticWorkspace && mentionCwd) {
              // The workspace is created at send time. Bind this reference to
              // the file shown in the picker before that directory changes.
              const path = `${normalizeWorkspacePath(mentionCwd).replace(/\/+$/, "")}/${relativePath}`;
              mention = `@${/[\s"'`]/.test(path) ? JSON.stringify(path) : path}`;
            }
            const result = replaceAtToken(text, cursorPos, mention);
            if (result) updateTextAndCaret(result.text, result.cursor);
          }}
        />}
        {(showMeta || permissionInline) && <AutomationBoundaryNotice role={boundaryRole} automationMode={automationMode} />}
        <div className="echo-composer__footer">
          {!assistantChat && <div className="echo-composer__context">
            <InputAddMenu
              filesOnly={filesOnly}
              knowledge={filesOnly ? undefined : {
                sessionId: knowledgeSessionId,
                deferRuntimeSync: knowledgeDeferred || workspaceUnavailable,
                disabled: !apiReady || awaitingQuestion || disabled || sendDisabled || workspacePickingRef.current || streaming,
                onManage: onOpenKnowledgeBase,
                onOpenOrganization,
                onToast,
              }}
              disabled={!apiReady || awaitingQuestion || disabled}
              allowMeetingHistoryWhileDisabled={!apiReady && !awaitingQuestion && !disabled}
              onPickFiles={pickFiles}
              onSelectExpert={onSelectExpert}
              onSelectSkill={(name, displayName) => {
                if (onSelectSkill) { onSelectSkill(name); return; }
                const command = `/${name}`;
                rememberSkillLabel(command, displayName || name);
                const current = textRef.current;
                const separator = current && !/\s$/.test(current) ? " " : "";
                const next = `${current}${separator}${command} `;
                updateTextAndCaret(next, next.length);
              }}
              cwd={catalogCwd}
              onInstallSkill={() => setInstallSkillOpen(true)}
              onOpenCapability={openCapability ?? undefined}
              meetingMinutesAvailable={Boolean(onOpenMeetingMinutes)}
              onOpenMeetingMinutes={onOpenMeetingMinutes}
            />
            {leadingTools}
            {showMeta && !permissionInline && (
              <div className="echo-composer-meta" role="group" aria-label="任务执行设置">
                {!workspaceInHeader && workspacePicker}
                <PermissionPicker onToast={onToast} sessionId={commandSessionId}
                  deferred={workspaceUnavailable}
                  disabled={draftOnly || composerUnavailable || permissionDisabled} />
              </div>
            )}
            {permissionInline && (permissionControl ?? <PermissionPicker onToast={onToast} sessionId={commandSessionId} deferred={workspaceUnavailable} />)}
          </div>}
          <div className="composer-primary-tools">
            {voiceActive && <span className="echo-composer__voice-status" role="status">
              <AudioLines size={14} aria-hidden="true" />{voiceStatus === "listening" ? "正在聆听" : "正在结束"}
            </span>}
            {!assistantChat && <ContextUsagePill key={usageSessionId ?? "new-task"} sessionId={usageSessionId} active={streaming}
              onRefreshSignal={contextRefreshSignal} showPlaceholder={compact} estimate={text.trim() ? cost : undefined} />}
            {showEnhancePrompt && <InlineButton
              type="button"
              className="echo-composer__tool"
              aria-label={enhancePromptLabel}
              aria-busy={enhancingPrompt}
              title={enhancingPrompt ? "增强中，点击取消" : enhancePromptLabel}
              disabled={!enhancingPrompt && (sending || composing || voiceActive)}
              onClick={event => {
                event.stopPropagation();
                void toggleEnhancePrompt();
              }}>
              {enhancingPrompt ? <Loader size={14} className="echo-icon--spin" aria-hidden="true" />
                : originalPrompt !== null ? <Undo2 size={16} aria-hidden="true" />
                : <Sparkles size={16} aria-hidden="true" />}
            </InlineButton>}
            {!assistantChat && <>
              {showModelPicker ? (
                <ModelSelector
                  modelId={modelId}
                  modelLoading={modelLoading}
                  showCurrentWhileLoading={draftOnly}
                  disabled={draftOnly || modelDisabled}
                  models={models!}
                  onModelChange={onModelChange!}
                />
              ) : onOpenSettings && (apiReady || !openSetup) ? (
                <InlineButton
                  type="button"
                  className="echo-composer__model"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSettings?.();
                  }}
                >
                  {modelSummary ?? "模型设置"} <ChevronDownIcon size="sm" />
                </InlineButton>
              ) : (apiReady || !openSetup) && <span className="echo-composer__model-summary">{modelSummary ?? "自动选择"}</span>}
            </>}
            <InlineButton
              className={
                "echo-composer__tool" + (voiceActive ? " echo-composer__tool--active" : "")
              }
              onClick={(e) => {
                e.stopPropagation();
                void toggleVoice();
              }}
              disabled={!voiceReady}
              aria-label="语音输入"
              aria-pressed={voiceActive}
              aria-keyshortcuts={voiceBinding && voiceBinding !== "Alt" ? ariaShortcut(voiceBinding) : undefined}
              title={voiceTitle}
            >
              {voiceActive ? <Square size={16} /> : <Mic size={16} />}
            </InlineButton>
            {streaming && !stopAction && <InlineButton type="button"
              className="echo-composer__send echo-composer__send--stop"
              onClick={event => { event.stopPropagation(); if (event.detail <= 1) void stop(); }}
              disabled={stopDisabled} aria-label={stopBusy ? "正在停止" : "停止任务"} aria-busy={stopBusy}
              title="停止当前执行，保留草稿和附件">
              <Square size={13} fill="currentColor" />
            </InlineButton>}
            <InlineButton type="button"
              className={"echo-composer__send" + (stopAction ? " echo-composer__send--stop" : streaming ? " echo-composer__send--queue" : !hasDraft ? " echo-composer__send--empty" : "")}
              onClick={event => {
                event.stopPropagation();
                // A double-click must not enqueue and then stop the active turn
                // when this same button switches back to its empty-draft action.
                if (event.detail > 1) return;
                if (stopAction && !controlCommand) void stop();
                else if (streaming) void enqueue();
                else void send();
              }}
              disabled={primaryDisabled} aria-label={primaryLabel} aria-busy={sending || stopBusy || (stopAction ? replacingTurn : sendNowPending)}
              title={primaryTitle}>
              {stopAction || controlCommand === "stop" ? <Square size={13} fill="currentColor" />
                : controlCommand === "pause" ? <Pause size={16} />
                : streaming ? <ListPlus size={18} /> : <ArrowUp size={19} />}
            </InlineButton>
          </div>
        </div>
      </section>
      {workspaceInHeader && slashCommands}
      {workspaceDialog}
      {installSkillOpen && createPortal(
        <Suspense fallback={null}>
          <ImportSkillModal onClose={() => setInstallSkillOpen(false)} onToast={onToast} />
        </Suspense>, document.body,
      )}
      {expandedDraft && expandedDraft.scope === (draftKey === undefined ? undefined : String(draftKey)) && <ExpandedDraftEditor
        value={text} onChange={value => { updateText(value); histCursorRef.current = histRef.current.items.length; }}
        onPaste={handlePaste} disabled={!apiReady || awaitingQuestion || disabled} selection={expandedDraft.selection} returnFocus={inputElement() ?? null}
        onClose={selection => {
          setExpandedDraft(null);
          selectInput(...selection);
          setCursorPos(selection[0]);
        }} />}
      {showDisclaimer && (
        <div className="echo-composer__disclaimer">
          AI 可能出错，请核实重要信息
        </div>
      )}
    </div>
  );
}

// Web Speech is the built-in fallback. Explicitly registered providers always
// take precedence, including on the first use of voice input.
type VoiceRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): VoiceRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: VoiceRecognitionCtor;
    webkitSpeechRecognition?: VoiceRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const webSpeechAsr = createWebSpeechAsrProvider({
  isAvailable: () => getSpeechRecognitionCtor() !== null,
  createRecognition: () => {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) throw new Error("Speech recognition is unavailable");
    return new Ctor();
  },
});
