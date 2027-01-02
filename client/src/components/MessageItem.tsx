import type { AutomationStatus } from "@/lib/automation-client";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useMemo, type ReactNode } from "react";
import {
  Check,
  CircleAlert,
  Pencil,
  Play,
  FileText,
  MoreHorizontal,
  MessageSquarePlus,
  Copy,
  FileCode2,
  FileType,
  Presentation,
  Table2,
  RefreshCw,
  Square,
  Volume2,
  GitFork,
  Info,
  Sparkles,
} from "lucide-react";
import { Markdown, type MarkdownConfig } from "./markdown/index";
import { GenUI } from "./genui/GenUI";
import { LoadingRow } from "./LoadingRow";
import { ExecutionProcess } from "./ExecutionProcess";
import { DeliveryCards, type SaveProjectArtifact } from "./DeliveryCards";
import { ActionMenuItem, ActionMenu } from "./ActionMenu";
import { InlineButton, Button } from "./Button";
import { AttachmentList } from "./AttachmentList";
import { useTheme } from "./ThemeProvider";
import type { ChatMessage, ToolCallView } from "@/stores/session-store";
import type { InlineMessageDraft } from "@/stores/sessions-store";
import { openLocalPath } from "@/lib/agent-client";
import {
  attachmentBasename,
  parseLegacyAttachmentPrompt,
  stripInjectedUserContext,
  appendReplyQuotes,
  type ReplyQuote,
} from "@/lib/user-message";
import { ReplyQuotes } from "./ReplyQuotes";
import { highlightSegments } from "@/lib/extract-text";
import { copyShareText } from "@/lib/share";
import { exportDocument, type DocumentExportFormat } from "@/lib/document-export";
import type { SessionArtifact } from "@/lib/session-artifacts";
import { registerDocumentArtifact } from "@/lib/artifact-catalog";
import { partitionAssistantParts } from "@/lib/execution-process";
import { canReexecuteTurn, getExecutionNotice } from "@/lib/execution-notice";
import { executionToolStates } from "@/lib/tool-execution-state";
import { computerTaskRunning } from "@/lib/computer-task";
import { formatMessageTime } from "@/lib/message-time";
import { friendlyError, modelStreamFailureDetail } from "@/lib/error-format";
import {
  messageRetryKind,
  messageRetryLabel,
  messageRetryTitle,
  type MessageRetryKind,
} from "@/lib/message-retry";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import {
  createWebSpeechTtsProvider,
  getActiveTts,
  registerTtsProvider,
} from "@/lib/voice-contract";

let webSpeechTtsRegistered = false;

const replyExportOptions = [
  { format: "md", label: "Markdown", Icon: FileCode2 },
  { format: "docx", label: "Word", Icon: FileText },
  { format: "pdf", label: "PDF", Icon: FileType },
  { format: "pptx", label: "PPT", Icon: Presentation },
  { format: "xlsx", label: "Excel", Icon: Table2 },
] as const;

function MessageTime({ time, label }: { time: ReturnType<typeof formatMessageTime>; label: string }) {
  if (!time) return null;
  const description = `${label} ${time.exact}`;
  return <time className="msg__time" dateTime={time.iso} title={description} aria-label={description}>{time.text}</time>;
}

function ensureWebSpeechTtsRegistered(): void {
  if (webSpeechTtsRegistered || typeof window === "undefined") return;
  webSpeechTtsRegistered = true;
  if (!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") return;
  registerTtsProvider(createWebSpeechTtsProvider({
    isAvailable: () => "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined",
    synth: window.speechSynthesis as never,
    createUtterance: (text, lang, opts) => {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = lang;
      utterance.rate = opts?.rate ?? 1;
      utterance.pitch = opts?.pitch ?? 1;
      utterance.onend = () => opts?.onEnd?.();
      utterance.onerror = () => opts?.onError?.();
      return utterance as never;
    },
  }));
}

function speechText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, "代码块已省略。")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

type MessageEdit = {
  active: boolean;
  sendDisabled: boolean;
  document?: { title: string; selectedText: string };
  draft?: InlineMessageDraft;
  onDraftChange?: (draft: InlineMessageDraft) => void;
  takeFocus?: () => boolean;
  onOpen: () => void;
  onClose: () => void;
  onSend: (text: string, attachments: string[]) => boolean | void | Promise<boolean | void>;
};

function InlineMessageEditor({ initialText, initialAttachments, replyQuotes, cwd, edit, onCancel }: {
  initialText: string;
  initialAttachments: string[];
  replyQuotes?: ReplyQuote[];
  cwd?: string;
  edit: MessageEdit;
  onCancel: () => void;
}) {
  const [text, setText] = useState(edit.draft?.text ?? initialText);
  const [attachments, setAttachments] = useState(edit.draft?.attachments ?? initialAttachments);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const inFlight = useRef(false);
  const editDisabled = edit.sendDisabled || (!text.trim() && attachments.length === 0 && !replyQuotes?.length);
  const sendDescription = edit.document
    ? `继续修改「${edit.document.title}」的${edit.document.selectedText ? "选中内容" : "全文"}。`
    : undefined;
  const descriptionId = useId();

  useLayoutEffect(() => {
    const field = input.current;
    if (!field || edit.takeFocus?.() === false) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
  }, []);
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    const resize = () => {
      field.style.height = "0px";
      field.style.height = `${field.scrollHeight}px`;
    };
    resize();
    let width = field.getBoundingClientRect().width;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      const next = field.getBoundingClientRect().width;
      if (next === width) return;
      width = next;
      resize();
    });
    observer?.observe(field);
    return () => observer?.disconnect();
  }, [text]);

  async function submit() {
    if (editDisabled || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setError("");
    try {
      const accepted = await edit.onSend(text.trim() || (attachments.length ? "请分析附件。" : ""), attachments);
      if (accepted === false) setError("发送未完成，请重试。");
      else edit.onClose();
    } catch (error) {
      setError(friendlyError(error));
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  return <form className="msg__inline-edit" aria-label="编辑消息"
    onSubmit={(event) => { event.preventDefault(); void submit(); }}
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
        || !event.currentTarget.contains(event.target as Node)) return;
      if (event.key === "Escape" && !inFlight.current) {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && event.target === input.current) {
        event.preventDefault();
        void submit();
      }
    }}>
    {replyQuotes?.length ? <div className="msg__reply-quotes"><ReplyQuotes quotes={replyQuotes} /></div> : null}
    <AttachmentList paths={attachments} cwd={cwd} onRemove={sending ? undefined : (path) => {
      const next = attachments.filter(file => file !== path);
      setAttachments(next);
      edit.onDraftChange?.({ text, attachments: next });
    }} />
    <textarea ref={input} className="msg__inline-edit-input" aria-label="编辑消息内容" aria-describedby={sendDescription ? descriptionId : undefined} rows={1}
      placeholder="补充消息内容…" value={text} readOnly={sending}
      onChange={(event) => {
        const next = event.target.value;
        setText(next);
        edit.onDraftChange?.({ text: next, attachments });
        setError("");
      }} />
    {sendDescription && <p className="msg__inline-edit-description" id={descriptionId}>{sendDescription}</p>}
    <div className="msg__inline-edit-footer">
      {error && <span className="msg__inline-edit-error" role="alert">{error}</span>}
      <div className="msg__inline-edit-actions">
        <Button variant="secondary" size="compact" disabled={sending} onClick={onCancel}>取消</Button>
        <Button type="submit" variant="primary" className="msg__inline-edit-send" size="compact" disabled={editDisabled}
          loading={sending} aria-describedby={sendDescription ? descriptionId : undefined}
          aria-keyshortcuts="Meta+Enter Control+Enter">发送</Button>
      </div>
    </div>
  </form>;
}

/**
 * Renders one chat message. Assistant messages are left-aligned with avatar +
 * name row; user messages are right-aligned bubbles with no avatar / name.
 *
 * Message action bar (对齐 EchoAgent):
 *  - user: 复制 / 编辑消息
 *  - assistant: rendered after the complete answer, so read-then-act follows
 *    the visual and keyboard order.
 */
export const MessageItem = memo(function MessageItem({
  message,
  assistantChat = false,
  messageDay,
  automationStatus,
  executionLabel,
  executionDescription,
  streaming,
  waitingForModel = true,
  waitingReason,
  markdownConfig,
  cwd,
  sessionId,
  ensureWorkspace,
  onOpenTool,
  onOpenArtifact,
  deliveryFiles,
  onSaveProjectArtifact,
  shareInProjectGroup,
  compactIdentity = false,
  hideIdentity = false,
  compactActions = false,
  onReferenceReply,
  onWidgetQuote,
  workspaceWidget,
  edit,
  onRetry,
  onContinueInNewConversation,
  onExtractSkill,
  continuationDisabled = false,
  continuationDisabledReason,
  retrying = false,
  retryDisabled = false,
  retryDisabledReason,
  latest = false,
  onToast,
  findQuery,
  findProcessMatch,
  findProcessSelection,
  authorName,
  autoExpandProcess = false,
  onReviewProcess,
  currentStageTitle,
  runtimeError,
  suppressStoppedNotice = false,
  onContinueInterruptedTurn,
  onOpenModelSettings,
  onOpenSecuritySettings,
  turnFeedback,
}: {
  message: ChatMessage;
  assistantChat?: boolean;
  messageDay?: number;
  executionLabel?: string;
  executionDescription?: string;
  authorName?: string;
  compactIdentity?: boolean;
  /** The containing group message already provides the speaker and role. */
  hideIdentity?: boolean;
  compactActions?: boolean;
  onReferenceReply?: (text: string) => void;
  onWidgetQuote?: (text:string)=>void;
  workspaceWidget?: string;
  onOpenArtifact?: (artifact: SessionArtifact) => void;
  deliveryFiles?: SessionArtifact[];
  onSaveProjectArtifact?: SaveProjectArtifact;
  shareInProjectGroup?: boolean;
  streaming: boolean;
  /** Suppress model-wait copy while a decision, cancellation or error takes priority. */
  waitingForModel?: boolean;
  waitingReason?: string;
  autoExpandProcess?: boolean;
  onReviewProcess?: () => void;
  currentStageTitle?: string | null;
  runtimeError?: string;
  suppressStoppedNotice?: boolean;
  onContinueInterruptedTurn?: () => void;
  onOpenModelSettings?: () => void;
  onOpenSecuritySettings?: () => void;
  turnFeedback?: ReactNode;
  markdownConfig?: MarkdownConfig;
  /** Workspace used to resolve relative attachment paths. */
  cwd?: string;
  /** Current session id — needed to key feedback entries. */
  sessionId?: string;
  ensureWorkspace?: () => Promise<unknown>;
  automationStatus?: AutomationStatus;
  onToast?: (msg: string) => void;
  /** Open tool detail in the right-side panel (Phase 2). */
  onOpenTool?: (tc: ToolCallView) => void;
  /** Inline editor controls for this user message. */
  edit?: MessageEdit;
  /** Retry the latest turn using semantics derived from whether it used tools. */
  onRetry?: (kind: MessageRetryKind) => void;
  onContinueInNewConversation?: () => void;
  onExtractSkill?: () => void;
  continuationDisabled?: boolean;
  continuationDisabledReason?: string;
  /** Prevent duplicate retry gestures and expose progress in the local action. */
  retrying?: boolean;
  retryDisabled?: boolean;
  retryDisabledReason?: string;
  /** The latest completed assistant reply keeps its actions more discoverable. */
  latest?: boolean;
  /** 会话内查找的当前关键词,Markdown 渲染时把命中处染出。 */
  findQuery?: string;
  findProcessMatch?: boolean;
  findProcessSelection?: number;
}) {
  const { theme } = useTheme();
  const editTrigger = useRef<HTMLButtonElement>(null);
  const restoreEditFocus = useRef(false);
  useLayoutEffect(() => {
    if (edit?.active || !restoreEditFocus.current) return;
    restoreEditFocus.current = false;
    editTrigger.current?.focus({ preventScroll: true });
  }, [edit?.active]);
  const [speaking, setSpeaking] = useState(false);
  const [copied, setCopied] = useState(false);
  const [exportedArtifact, setExportedArtifact] = useState<SessionArtifact | null>(null);
  const exportedName = exportedArtifact && attachmentBasename(exportedArtifact.path);
  const [exporting, setExporting] = useState<DocumentExportFormat | null>(null);
  const [preparingSkill, setPreparingSkill] = useState(false);
  const [processReveal, setProcessReveal] = useState(0);
  const outcome = useMemo(() => getExecutionNotice(message, streaming, runtimeError), [message, streaming, runtimeError]);
  const desktopWaiting = automationStatus?.task?.phase === "waiting_user" && !automationStatus.task.authorized && automationStatus.task.outcome;
  const notice = desktopWaiting || (outcome?.kind === "stopped" && suppressStoppedNotice)
    || outcome?.kind === "empty" && automationStatus?.task?.scope ? null : outcome;
  const detailTool = notice?.pendingTool ?? notice?.tools[0];
  const canOpenToolDetails = Boolean(detailTool && onOpenTool);
  const failureDetails = [message.agentResult, runtimeError].flatMap(detail => detail ? [modelStreamFailureDetail(detail)] : []);
  const executionResult = [...new Set(failureDetails)].join("\n") || undefined;
  const NoticeIcon = notice?.tone === "neutral" ? Info : CircleAlert;
  const hasToolWork = message.parts.some((part) => part.kind === "tool_call");
  // Never replay a failed or uncertain tool call from an error notice.
  // A confirmed, successful turn still has the explicit re-execution dialog.
  const retryAction = Boolean(onRetry && !hasToolWork && !message.cancellationCategory
    && !notice?.modelSettings && (notice?.kind === "empty" || (notice?.kind === "runtime"
      && (message.stopReason === "error" || message.stopReason === "rate_limit" || message.stopReason === "rate_limited"))));
  const knowledgeTrace = useKnowledgeStore((state) => (
    sessionId && message.promptId
      ? state.turnTraces[sessionId]?.[message.promptId]
      : undefined
  ));
  const stopSpeakingRef = useRef<(() => void) | null>(null);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exportInFlight = useRef(false);

  useEffect(() => () => {
    stopSpeakingRef.current?.();
    if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
  }, []);

  const markCopied = useCallback(() => {
    setCopied(true);
    if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    copyResetTimerRef.current = setTimeout(() => {
      copyResetTimerRef.current = null;
      setCopied(false);
    }, 1600);
  }, []);

  const copyText = useCallback(
    async (text: string) => {
      try {
        let copied: boolean;
        try {
          copied = await copyShareText(text);
        } catch {
          // Desktop webviews can expose Clipboard API while denying a write.
          // Retry with the DOM fallback before surfacing an error.
          copied = await copyShareText(text, { clipboard: null });
        }
        if (!copied) throw new Error("clipboard unavailable");
        // Success feedback stays on the button. Avoid a global Shell update
        // that re-renders the entire transcript and overlays the composer.
        markCopied();
      } catch {
        onToast?.("复制失败");
      }
    },
    [markCopied, onToast],
  );

  const messageActive = streaming && !message.complete;
  const messageExecution = useMemo(() => executionToolStates(message.parts.flatMap(part =>
    part.kind === "tool_call" ? [part.toolCall] : []), !messageActive, automationStatus), [message.parts, messageActive, automationStatus]);
  const assistantGroups = message.role === "assistant"
    ? partitionAssistantParts(message.parts, {
      organizeProgress: true, includePublicProgress: assistantChat, active: messageActive, execution: messageExecution,
    })
    : null;
  const allTextParts = message.parts.filter(
    (part): part is Extract<typeof part, { kind: "text" }> => part.kind === "text",
  );
  const answerParts = assistantGroups ? assistantGroups.responseParts : allTextParts;
  const widgets = message.parts.flatMap(part =>
    part.kind === "tool_call" && part.toolCall.widgetReceipt ? [part.toolCall] : []);
  const widgetSummary = widgets.map(tool => tool.widgetReceipt!.fallbackText).join("\n\n");

  /** Copy the user-visible answer by default; process details stay opt-in. */
  const plainText = (message.role === "assistant" ? answerParts : allTextParts)
    .map((part) => message.role === "user" ? stripInjectedUserContext(part.text) : part.text)
    .join("\n") || widgetSummary;

  /** Export the visible answer with its Markdown block boundaries. */
  const markdownText = answerParts.map((part) => part.text).join("\n\n") || widgetSummary;
  const hasAnswerText = widgets.length > 0 || answerParts.some(part => part.phase !== "commentary" && part.text.trim());
  // A preserved partial response can be commentary before later reasoning or
  // tools. Only trailing answer text signals that the model has moved on to
  // the final response; do not treat that compatibility fallback as completion.
  const hasFinalAnswer = assistantGroups?.answerStarted ?? false;
  const hasTerminalProcessStatus = Boolean(
    message.complete
      && message.stopReason
      && message.cancelTrigger !== "send_now"
      && (message.stopReason !== "end_turn" || message.cancellationCategory),
  );
  const hasKnowledgeTrace = Boolean(
    knowledgeTrace?.personal && knowledgeTrace.personal.state !== "idle"
      || knowledgeTrace?.organization?.state === "unavailable",
  );
  const hasExecutionProcess = Boolean((!assistantChat || messageActive || automationStatus) && assistantGroups && (
    assistantGroups.processParts.length > 0
    || hasTerminalProcessStatus || hasKnowledgeTrace || notice || automationStatus
      || streaming && (waitingReason || currentStageTitle)
  ));
  const generatingAnswer = streaming && waitingForModel && !message.complete && hasFinalAnswer
    && !Array.from(messageExecution.values()).some(execution => execution.state === "in_progress")
    && knowledgeTrace?.personal?.state !== "searching";
  const generatingInProcess = generatingAnswer && hasExecutionProcess && !waitingReason
    && automationStatus?.task?.phase !== "waiting_user" && !computerTaskRunning(automationStatus);
  const retryKind = messageRetryKind(message);
  const retryLabel = notice?.modelStreamFailure && retryKind === "retry" && !retrying
    ? "重试本轮" : messageRetryLabel(retryKind, retrying);
  const copyMainLabel = copied ? "已复制" : "复制纯文本";
  const speechLabel = speaking ? "停止朗读" : "朗读回复";

  const toggleSpeak = useCallback(() => {
    if (speaking) {
      stopSpeakingRef.current?.();
      stopSpeakingRef.current = null;
      setSpeaking(false);
      return;
    }
    ensureWebSpeechTtsRegistered();
    const provider = getActiveTts();
    const text = speechText(plainText);
    if (!provider || !text) {
      onToast?.(provider ? "该回复没有可朗读文本" : "当前系统不支持语音朗读");
      return;
    }
    setSpeaking(true);
    stopSpeakingRef.current = provider.speak(text, "zh-CN", {
      onEnd: () => {
        stopSpeakingRef.current = null;
        setSpeaking(false);
      },
      onError: () => {
        stopSpeakingRef.current = null;
        setSpeaking(false);
        onToast?.("语音朗读失败");
      },
    });
  }, [onToast, plainText, speaking]);

  const extractSkill = async () => {
    if (ensureWorkspace) {
      setPreparingSkill(true);
      try {
        await ensureWorkspace();
      } catch (error) {
        onToast?.(`无法提炼技能：${friendlyError(error)}`);
        return;
      } finally {
        setPreparingSkill(false);
      }
    }
    onExtractSkill?.();
  };

  const exportAnswer = async (format: DocumentExportFormat) => {
    if (exportInFlight.current) return;
    exportInFlight.current = true;
    setExporting(format);
    try {
      if (ensureWorkspace) await ensureWorkspace();
      const heading = markdownText.match(/^#[ \t]+(.+)$/m)?.[1]
        ?? markdownText.split("\n").find((line) => line.trim())?.replace(/^#+\s*/, "");
      const title = Array.from(heading?.trim() || "EchoPilot 报告").slice(0, 80).join("");
      const receipt = await exportDocument(title, markdownText, format, sessionId ?? undefined);
      if (receipt) {
        if (sessionId) setExportedArtifact(registerDocumentArtifact(receipt, sessionId, title, cwd ?? ""));
        onToast?.(receipt.editableSourceWarning ?? `已导出“${receipt.path.split(/[\\/]/).pop()}”${sessionId ? "，可在成果中查看" : ""}`);
      }
    } catch (error) {
      onToast?.(`导出失败：${String(error).replace(/^Error:\s*/, "")}`);
    } finally {
      exportInFlight.current = false;
      setExporting(null);
    }
  };

  if (message.role === "user") {
    if (message.continuationOf) return <div className="msg__continuation-event"><Play size={13} aria-hidden="true" />{plainText || "续做原任务"}</div>;
    const attachments = message.attachments ?? [];
    const hasReplyQuotes = Boolean(message.replyQuotes?.length);
    if (edit?.active) {
      const parsed = parseLegacyAttachmentPrompt(plainText);
      return <div className="msg msg--user msg--user-editing">
        <InlineMessageEditor initialText={parsed.text} replyQuotes={message.replyQuotes}
          initialAttachments={attachments.length ? attachments : parsed.attachments} cwd={cwd} edit={edit}
          onCancel={() => { restoreEditFocus.current = true; edit.onClose(); }} />
      </div>;
    }
    return (
      <div className="msg msg--user">
        <div className={hasReplyQuotes ? "msg__user-content--quoted" : undefined}>
          {message.replyQuotes?.length ? <div className="msg__reply-quotes"><ReplyQuotes quotes={message.replyQuotes} /></div> : null}
          {(!hasReplyQuotes || plainText || attachments.length > 0) && <div className={"msg__bubble" + (attachments.length ? " msg__bubble--with-attachments" : "")}>
            <AttachmentList key={`${sessionId ?? ""}:${message.id}`} paths={attachments} cwd={cwd} variant="message" />
            <div data-reading-selection="">
              {message.parts.map((p, i) => {
                if (p.kind !== "text") return null;
                const visibleText = stripInjectedUserContext(p.text);
                return (
                  <span key={i}>
                    {highlightSegments(visibleText, findQuery ?? "").map((segment, segmentIndex) =>
                      segment.hit
                        ? <mark className="find-hit" key={segmentIndex}>{segment.text}</mark>
                        : <span key={segmentIndex}>{segment.text}</span>
                    )}
                  </span>
                );
              })}
            </div>
          </div>}
          {!assistantChat && <div className="msg__footer">
            <MessageTime time={formatMessageTime(message.sentAt, messageDay)} label="发送于" />
            <div className="msg__actions">
              <InlineButton
                type="button"
                className="msg__action-btn msg__action-btn--copy"
                data-chat-copy="true"
                onClick={() => void copyText(appendReplyQuotes(plainText, message.replyQuotes))}
                title={copied ? "已复制" : "复制"}
                aria-label={copied ? "已复制" : "复制"}
                aria-live="polite"
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </InlineButton>
              {edit && (plainText || attachments.length > 0 || hasReplyQuotes) && (
                <InlineButton
                  ref={editTrigger}
                  type="button"
                  className="msg__action-btn"
                  onClick={edit.onOpen}
                  data-tip="编辑消息" title="编辑消息" aria-label="编辑消息"
                >
                  <Pencil size={14} />
                </InlineButton>
              )}
            </div>
          </div>}
        </div>
      </div>
    );
  }

  const endTime = message.complete && !assistantChat ? formatMessageTime(message.endedAt, messageDay) : undefined;
  const showReplyRetry = onRetry && !outcome && !message.cancellationCategory && message.stopReason !== "cancelled" && canReexecuteTurn(message);
  const showReplyActions = !assistantChat && message.complete && (hasAnswerText || showReplyRetry || onExtractSkill);
  const response = assistantGroups?.responseParts.map((part, index) => (
    <Markdown key={index} complete={message.complete} markdownTheme="loose" theme={theme} config={markdownConfig} findQuery={findQuery} readingSelection>
      {part.text}
    </Markdown>
  ));

  return (
    <div className={"msg msg--assistant" + (compactIdentity ? " msg--continuation" : "")}>
      <div>
        {executionLabel && <div className="execution-turn" aria-label="本次处理说明">
          <span className="execution-turn__label">{executionLabel}</span>
          {executionDescription && <p>{executionDescription}</p>}
        </div>}
        {!hideIdentity && (authorName ? <div className="msg__header">
          <span className="msg__avatar" aria-hidden="true">{authorName.slice(0, 1)}</span>
          <span className="msg__name">{authorName}</span>
        </div> : <span className="sr-only">EchoPilot</span>)}
        <div className="msg__body">
          {streaming && waitingForModel && !runtimeError && !message.complete && message.parts.length === 0 && !hasExecutionProcess && (
            <LoadingRow key={`${sessionId}:${message.id}`} startedAt={message.startedAt} showElapsed={!assistantChat} modelRetry={message.modelRetry} />
          )}
          {assistantGroups && hasExecutionProcess
            && (
              <ExecutionProcess
                sessionId={sessionId}
                cwd={cwd}
                messageId={message.id}
                automationStatus={automationStatus}
                parts={assistantGroups.processParts}
                active={streaming && !message.complete}
                autoExpand={autoExpandProcess}
                onReview={onReviewProcess}
                currentStageTitle={currentStageTitle}
                startedAt={message.startedAt}
                showElapsed={!assistantChat}
                showRecords={!assistantChat}
                completedAt={message.completedAt}
                lastActivityAt={message.lastActivityAt}
                agentResult={executionResult}
                hasResultFeedback={Boolean(notice || turnFeedback || (hasAnswerText && automationStatus?.task?.phase === "failed"))}
                hasFinalAnswer={hasFinalAnswer}
                generatingAnswer={generatingInProcess}
                waitingReason={waitingReason}
                modelRetry={streaming ? message.modelRetry : undefined}
                markdownConfig={markdownConfig}
                findQuery={findQuery}
                findProcessMatch={findProcessMatch}
                findProcessSelection={findProcessSelection}
                onOpenTool={onOpenTool}
                onOpenToolPath={onOpenArtifact ? (tool, path) => onOpenArtifact({
                  id: path, path, kind: tool.kind, title: tool.title, toolCallId: tool.toolCallId, status: tool.status,
                }) : undefined}
                revealRequest={processReveal}
                knowledgeTrace={knowledgeTrace}
                onOpenKnowledgePath={(path) => {
                  void openLocalPath(path, cwd).catch((error) => {
                    onToast?.(`打开知识文件失败：${String(error).replace(/^Error:\s*/, "")}`);
                  });
                }}
              />
            )}
          {assistantChat && response?.length ? <div className="assistant-chat__bubble">
            {widgets.some(tool => tool.toolCallId.startsWith("catalog-") && tool.widgetReceipt?.title === "任务列表")
              ? <details><summary>{plainText.split("\n")[0]} 查看文字清单</summary>{response}</details>
              : response}
          </div> : response}
          {widgets.map(tool => !sessionId
            ? <p key={tool.toolCallId}>{tool.widgetReceipt!.fallbackText}</p>
            : workspaceWidget === tool.toolCallId
              ? <small key={tool.toolCallId}>{tool.widgetReceipt!.title} · 已在工作区打开</small>
              : <GenUI key={sessionId + ":" + tool.toolCallId} sessionId={sessionId} receipt={tool.widgetReceipt!}
                  cwd={cwd} onQuote={onWidgetQuote} onSaveProject={onSaveProjectArtifact}
                  onOpenWorkspace={onOpenTool ? () => onOpenTool(tool) : undefined} />)}
          {deliveryFiles && onOpenArtifact &&
            <DeliveryCards files={deliveryFiles} cwd={cwd} sessionId={sessionId} onOpen={onOpenArtifact} onToast={onToast}
              onSaveProject={onSaveProjectArtifact} shareInProjectGroup={shareInProjectGroup} />}
          {generatingAnswer && !generatingInProcess && (
            <LoadingRow startedAt={message.startedAt} writing showElapsed={!assistantChat} modelRetry={message.modelRetry} />
          )}
          {notice && <div className={`execution-notice execution-notice--${notice.tone}`} role={notice.tone === "neutral" ? "status" : "alert"}>
            <NoticeIcon className="execution-notice__icon" size={14} strokeWidth={1.75} aria-hidden="true" />
            <div className="execution-notice__content">
              <div className="execution-notice__copy">
                <strong>{notice.title}</strong>
                {notice.description && <p>{notice.description}</p>}
              </div>
              <div className="execution-notice__actions">
                {(canOpenToolDetails || !assistantChat && (detailTool || executionResult)) && <Button size="compact" variant="ghost" aria-label="查看详情" data-chat-reading="true" onClick={() => {
                  if (detailTool && onOpenTool) onOpenTool(detailTool);
                  else setProcessReveal((value) => value + 1);
                }}>详情</Button>}
                {assistantChat && !canOpenToolDetails && executionResult && <details className="assistant-chat__failure-detail">
                  <summary>详情</summary>
                  <p>{executionResult}</p>
                </details>}
                {notice.modelSettings && onOpenModelSettings && <Button size="compact" variant="ghost" className="execution-notice__recovery" onClick={onOpenModelSettings}>模型设置</Button>}
                {notice.securitySettings && onOpenSecuritySettings && <Button size="compact" variant="ghost" className="execution-notice__recovery" onClick={onOpenSecuritySettings}>打开权限设置</Button>}
                {onContinueInterruptedTurn && !notice.modelSettings && !notice.securitySettings && <Button size="compact"
                  variant="ghost" className="execution-notice__recovery" onClick={onContinueInterruptedTurn}
                  disabled={retryDisabled || retrying}>从已保存进度继续</Button>}
                {retryAction && <Button size="compact" variant="ghost" className="execution-notice__recovery" onClick={() => onRetry?.(retryKind)}
                  disabled={retrying || retryDisabled} aria-busy={retrying} title={retryDisabledReason}>{retryLabel}</Button>}
              </div>
            </div>
          </div>}
          {turnFeedback}
        </div>
        {(showReplyActions || endTime) && <div className="msg__footer">
          {showReplyActions && <div className={"msg__actions msg__actions--footer" + (latest ? " msg__actions--latest" : "") + (speaking || exporting || retrying ? " msg__actions--active" : "")}
            role="group" aria-label="回复操作">
            {hasAnswerText && <InlineButton type="button" className="msg__action-btn" data-chat-copy="true"
              onClick={() => void copyText(plainText)} title={copied ? copyMainLabel : "复制"} aria-label={copyMainLabel} aria-live="polite">
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </InlineButton>}
            {hasAnswerText && onReferenceReply && <InlineButton type="button" className="msg__action-btn"
              onClick={() => onReferenceReply(markdownText)} aria-label="引用到主会话" title="引用到主会话">
              <MessageSquarePlus size={14} aria-hidden="true" />
            </InlineButton>}
            {!compactActions && <>
            {hasAnswerText && <InlineButton type="button" className="msg__action-btn" onClick={toggleSpeak}
              aria-label={speechLabel} data-tip={speaking ? speechLabel : "朗读"} data-active={speaking || undefined}>
              {speaking ? <Square size={14} aria-hidden="true" /> : <Volume2 size={14} aria-hidden="true" />}
            </InlineButton>}
            {hasAnswerText && onContinueInNewConversation && <InlineButton type="button" className="msg__action-btn"
              aria-label="从这条回复继续" data-tip={continuationDisabledReason ?? "从此处开始新会话"}
              disabled={continuationDisabled} title={continuationDisabledReason} onClick={onContinueInNewConversation}>
              <GitFork size={14} aria-hidden="true" />
            </InlineButton>}
            {onExtractSkill && <InlineButton type="button" className="msg__action-btn" onClick={extractSkill} disabled={preparingSkill}
              aria-label="从任务提炼技能" data-tip="将任务提炼为技能">
              <Sparkles size={14} aria-hidden="true" />
            </InlineButton>}
            {showReplyRetry && <InlineButton type="button" className="msg__action-btn" onClick={() => onRetry(retryKind)}
              aria-label={retryLabel} title={retryDisabledReason ?? messageRetryTitle(retryKind)} disabled={retrying || retryDisabled} aria-busy={retrying}>
              <RefreshCw size={14} className={retrying ? "msg__action-spin" : undefined} />
              {(retryKind === "retry" || !hasAnswerText || message.stopReason && message.stopReason !== "end_turn" || retrying) &&
                <span className="msg__retry-label">{retryLabel}</span>}
            </InlineButton>}
            {exporting && <span className="msg__action-status" role="status">正在导出 {exporting.toUpperCase()}…</span>}
            {hasAnswerText && <ActionMenu label="更多" menuLabel="导出当前回复"
              resetKey={`${sessionId}:${message.id}`}
              triggerClassName="msg__action-btn msg__more-trigger" trigger={<MoreHorizontal size={16} />}
              menuClassName="topbar-actions__menu msg__more-menu">
              {({ close }) => replyExportOptions.map(({ format, label, Icon }) => <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" key={format}
                disabled={Boolean(exporting)}
                onClick={() => { close(true); void exportAnswer(format); }}>
                <Icon size={14} aria-hidden="true" />导出为{label}
              </ActionMenuItem>)}
            </ActionMenu>}
            </>}
          </div>}
          <MessageTime time={endTime} label={message.stopReason === "cancelled" ? "执行停止于" : "本轮结束于"} />
        </div>}
        {exportedArtifact && onOpenArtifact && <InlineButton type="button" className="msg__exported-artifact" onClick={() => onOpenArtifact(exportedArtifact)}>
          <FileText size={15} /><span data-tip-overflow={exportedName}>{exportedName}</span><span>查看成果 →</span>
        </InlineButton>}
      </div>
    </div>
  );
});
