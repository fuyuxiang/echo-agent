import { Fragment, memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Globe, CalendarClock, ArrowDown, Image as ImageIcon, Users, ArrowUp, ArrowUpRight, AtSign, CheckSquare, Copy, Link2, ListChecks, ListTodo, MoreHorizontal, Paperclip, Pencil, Reply, Sparkles, Trash2, X } from "lucide-react";
import { isProjectPlanningRequest, moveMentions, projectAtToken, resolveProjectMentions } from "@/lib/project-mentions";
import { chatFileAccept, removeChatFiles, stageChatFiles, updateChatFileDraft, useChatFileDraft, type ChatFile } from "@/lib/project-chat-files";
import type { ProjectEchoCapabilities } from "@/lib/team-project-client";
import { extractFilesFromClipboard } from "@/lib/clipboard-paste";
import { useElementSize } from "@/lib/use-element-size";
import { ChatFileDrafts, ChatFileLabel, ChatImageDialog, ChatMessageFile, useChatEchoInputs, useProjectFileDrop } from "./ProjectChatFiles";
import { ProjectDocumentReceipts } from "./ProjectDocumentReceipts";
import { DocumentReadingMode } from "./DocumentReadingMode";
import { useProjectDocuments } from "./useProjectDocuments";
import { documentRequest } from "@/lib/project-document-request";
import { needsLocalOnly, planReading } from "../../scripts/vendor/echo-document-core/plan";
import { builtinExpertAvatar } from "@/lib/builtin-capabilities";
import { ExpertAvatar } from "./experts-panel/experts/ExpertAvatar";
import type { ProjectChatAuthor, ProjectChatComposition, ProjectChatDraft, ProjectChatMessage, ProjectChatReference } from "@/lib/project-conversation";
import { ActionMenuItem, ActionMenu } from "./ActionMenu";
import { Select } from "./Select";
import { InlineButton, Button, IconButton } from "./Button";
import { ProjectCollaboration } from "./ProjectCollaboration";
import { Markdown } from "./Markdown";
import { isNearScrollBottom, useStickToBottom } from "./use-stick-to-bottom";
import "@/styles/project-conversation.css";

type Attachment = { id: string; title: string };
type MentionRequest = { member: ProjectChatAuthor; sequence: number; text?: string };

export interface ProjectConversationProps {
  scopeKey?: string;
  sharedProjectId?: string;
  chatFilesEnabled?: boolean;
  taskChatFilesEnabled?: boolean;
  echoCapabilities?: ProjectEchoCapabilities;
  publicSearch?: {host: string; revision: string};
  expertAnalysisReview?: boolean;
  localDocumentModel?: string;
  localVision?: {modelId:string; revision:string};
  onRefreshEchoCapabilities?: () => void;
  messages: ProjectChatMessage[];
  members: ProjectChatAuthor[];
  memberDetails?: Record<string, string>;
  currentUserId?: string;
  visibilityLabel?: string;
  canSend: boolean;
  canModerate?: boolean;
  draft: string;
  composition?: ProjectChatComposition;
  onDraftChange: (text: string) => void;
  onCompositionChange?: (composition: ProjectChatComposition) => void;
  onSend: (message: ProjectChatDraft) => Promise<ProjectChatMessage | void>;
  onAskEcho?: () => void;
  onPlanTasks?: (messages: ProjectChatMessage[], draft?: ProjectChatDraft) => void | Promise<void>;
  assignmentCard?: ReactNode;
  assignmentSourceId?: string;
  decisionSuggestion?: { sourceId: string; card: ReactNode };
  taskOptions?: Attachment[];
  renderTaskCard?: (taskId: string, messageId: string) => ReactNode;
  mentionRequest?: MentionRequest;
  onMentionHandled?: () => void;
  onAddExpert?: () => void;
  onAddFiles?: () => void;
  selectedAttachments?: Attachment[];
  onRemoveAttachment?: (id: string) => void;
  onOpenAttachment?: (id: string) => void;
  onOpenReference?: (reference: ProjectChatReference) => void;
  onProposeDecision?: (message: ProjectChatMessage) => void;
  onSchedule?: (message: ProjectChatMessage) => void;
  onCreateTask?: (message: ProjectChatMessage) => void;
  onExecuteMessage?: (message: ProjectChatMessage) => void;
  onEditMessage?: (message: ProjectChatMessage) => void;
  onRetractMessage?: (message: ProjectChatMessage) => void;
  onOpenTask?: (id: string) => void;
  onOpenMessage?: (id: string) => Promise<boolean>;
  focusMessageId?: string;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  pendingReplies?: number;
  hasOlder?: boolean;
  onLoadOlder?: () => Promise<void> | void;
  onReadLatest?: (sequence: number) => void;
  collaborationEnabled?: boolean;
  collaborationFailures?: { messageId: string; error?: string }[];
  onRetryCollaboration?: (messageId: string) => Promise<void>;
}

const authorLabels = { human: "成员", expert: "AI 专家", echo: "项目助手", system: "系统" };
const mentionLabels = { echo: "项目助手", human: "项目成员", expert: "AI 专家", system: "系统" };
const referenceLabels = { document: "文档", message: "消息", task: "任务", decision: "决定" };
const markdownConfig = { staticRendering: true };
const dayFormat = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric" });
const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const MAX_MESSAGE_LENGTH = 8000;
// The parent owns durable draft state. Keep only the scroll offset in memory.
const offsets = new Map<string, number>();

function remember<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > 40) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function ProjectChatAvatar({ author }: { author: ProjectChatAuthor }) {
  const portrait = author.kind === "expert" ? builtinExpertAvatar(author.name) : undefined;
  // Never load a remote image supplied by another participant.
  const avatar = author.avatarUrl && /^data:image\/(?:png|jpe?g|webp);base64,/i.test(author.avatarUrl) ? author.avatarUrl : undefined;
  return <span className="project-conversation__avatar" data-author={author.kind} aria-hidden="true">
    {author.kind === "echo" ? <img src="/app-icon.png" alt="" draggable={false} />
      : author.kind === "expert" ? portrait ? <ExpertAvatar image={portrait} name={author.name} size={34} /> : <Sparkles size={17} />
      : avatar ? <img src={avatar} alt="" /> : Array.from(author.name.trim())[0] || "人"}
  </span>;
}

const MessageText = memo(function MessageText({ text, kind }: Pick<ProjectChatAuthor, "kind"> & { text: string }) {
  if (kind === "system") return <>{text}</>;
  if (kind === "human" && !/[*_`~#>|[\]\n]/u.test(text)) {
    return <>{text.split(/((?:^|(?<=[\s，。！？、：,]))@[^\s，。！？、：,]+)/gu).map((part, index) =>
      index % 2 ? <span key={index} className="project-conversation__mention">{part}</span> : part)}</>;
  }
  return <Markdown config={markdownConfig}>{text}</Markdown>;
});

function messageSummary(message: ProjectChatMessage) {
  if (message.retracted) return "消息已撤回";
  const summary = message.text.trim() || message.files?.map(file => file.name).join("、") || message.attachments?.map(file => file.title).join("、") || "项目消息";
  return summary.length > 160 ? `${Array.from(summary).slice(0, 140).join("")}…` : summary;
}

export function ProjectConversation({ scopeKey, sharedProjectId, chatFilesEnabled, taskChatFilesEnabled, echoCapabilities, publicSearch, expertAnalysisReview, localVision, localDocumentModel, onRefreshEchoCapabilities, messages, members, memberDetails, currentUserId, visibilityLabel, canSend, canModerate, draft,
  onPlanTasks, assignmentCard, assignmentSourceId, decisionSuggestion, taskOptions = [], renderTaskCard, mentionRequest, onMentionHandled,
  composition, onDraftChange, onCompositionChange, onSend, onAddFiles, selectedAttachments = [], onRemoveAttachment, onOpenAttachment,
  onOpenReference, onProposeDecision, onSchedule, onCreateTask, onExecuteMessage, onEditMessage, onRetractMessage, onOpenTask, onOpenMessage, focusMessageId, loading, error, onRetry,
  pendingReplies = 0, hasOlder, onLoadOlder, onReadLatest, collaborationEnabled, collaborationFailures, onRetryCollaboration }: ProjectConversationProps) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const highlights = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLFormElement>(null);
  const menuId = useId();
  const composerLabel = useId();
  const scope = scopeKey ?? null;
  const draftRef = useRef(draft);
  const contextRef = useRef(scope);
  contextRef.current = scope;
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const composing = useRef(false);
  const mentions = useRef(composition?.mentions ?? []);
  const editRevision = useRef(0);
  const hasSavedComposition = Boolean(composition && onCompositionChange);
  const previouslySaved = useRef(hasSavedComposition);
  const [taskIds, setTaskIds] = useState(composition?.taskIds ?? []);
  const taskIdsRef = useRef(taskIds);
  const [selecting, setSelecting] = useState<Map<string, number | undefined>>();
  const [chooseTask, setChooseTask] = useState(false);
  const [expertOnly, setExpertOnly] = useState(false);
  const handledMention = useRef<number>();
  const [pending, setPending] = useState(false);
  const [olderPending, setOlderPending] = useState(false);
  const [sendError, setSendError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const [preparing, setPreparing] = useState(false);
  const [image, setImage] = useState<{file: ChatFile; src: string}>();
  const preview = (file: ChatFile, src: string) => setImage({ file, src });
  const fileScope = sharedProjectId && scopeKey ? scopeKey : "";
  const fileDraft = useChatFileDraft(fileScope);
  const groupFiles = fileDraft.files;
  const inputWidth = useElementSize(textarea, "width", canSend);

  useEffect(() => {
    if (!image) return;
    const stillVisible = groupFiles.some(file => file.id === image.file.id)
      || messages.some(message => !message.retracted && message.files?.some(file => file.id === image.file.id));
    if (!stillVisible) setImage(undefined);
  }, [image, messages, groupFiles]);
  useEffect(() => {
    if (!fileScope || !canSend || focusMessageId) return;
    // The group can finish loading after its panel or drawer has taken focus.
    const frame = requestAnimationFrame(() => {
      const close = textarea.current?.closest(".project-group-panel")?.querySelector(".project-panel-close");
      if (close && document.activeElement === close) textarea.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [canSend, fileScope, focusMessageId]);
  const addFiles = async (sources: File[] | string[]) => {
    if (!canSend || !fileScope || !sources.length || pending || preparing) return;
    if (!chatFilesEnabled) { setSendError("请升级组织服务后再发送群附件"); return; }
    setPreparing(true);
    setSendError("");
    try {
      textarea.current?.focus({ preventScroll: true });
      await stageChatFiles(fileScope, sources, selectedAttachments.length);
    } catch (cause) {
      if (mounted.current && contextRef.current === scope) setSendError(String(cause).replace(/^Error:\s*/, ""));
    } finally { if (mounted.current) setPreparing(false); }
  };
  const { root, over } = useProjectFileDrop(Boolean(fileScope && canSend), addFiles);
  const [pendingJump, setPendingJump] = useState<string>();
  const [loadedJump, setLoadedJump] = useState<string>();
  const [replyTo, setReplyTo] = useState(composition?.replyTo);
  const replyRef = useRef(replyTo);
  replyRef.current = replyTo;
  const [focused, setFocused] = useState(false);
  const [caret, setCaret] = useState(0);
  const [activeMention, setActiveMention] = useState(0);
  const [dismissedToken, setDismissedToken] = useState("");
  const history = useMemo(() => new Map(messages.map(message => [message.id, message])), [messages]);
  const recipients = useMemo(() => (["echo", "human", "expert"] as const).flatMap(kind => members.filter(member =>
    member.kind === kind && member.id !== currentUserId)), [members, currentUserId]);
  const tasks = useMemo(() => new Map(taskOptions.map(item => [item.id, item.title])), [taskOptions]);
  // A human reply carrying a task reference links it to the quoted message.
  // This is a live navigation link, not a change to the task's primary source.
  const taskReplies = useMemo(() => {
    const links = new Map<string, Map<string, ProjectChatReference>>();
    for (const message of messages) {
      if (!message.replyTo || message.retracted || message.author.kind !== "human") continue;
      for (const reference of message.references ?? []) {
        if (reference.kind !== "task" || !tasks.has(reference.id)) continue;
        const related = links.get(message.replyTo) ?? new Map<string, ProjectChatReference>();
        related.set(reference.id, reference);
        links.set(message.replyTo, related);
      }
    }
    return links;
  }, [messages, tasks]);
  const latest = messages[messages.length - 1];
  let draftRecipients: string[] = [];
  let ranges: ProjectChatComposition["mentions"] = [];
  try {
    ({ ids: draftRecipients, ranges } = resolveProjectMentions(draft, recipients, mentions.current));
  } catch { /* Ambiguous names are reported on send. */ }
  const echoRanges = ranges.filter(mention => mention.id === "echo");
  const otherMentions = mentions.current.filter(mention => mention.id !== "echo");
  const insideEcho = echoRanges.some(({ start, end }) => start < caret && caret <= end);
  const token = focused && !insideEcho ? projectAtToken(draft, caret) : null;
  const tokenKey = token ? `${token.start}:${token.value}` : "";
  const options = token && dismissedToken !== tokenKey
    ? recipients.filter(member => (!expertOnly || member.kind === "expert") && (member.name.toLocaleLowerCase().includes(token.query)
      || memberDetails?.[member.id]?.toLocaleLowerCase().includes(token.query)))
    : [];
  const activeIndex = options.length ? activeMention % options.length : 0;
  const hasSuggestions = options.length > 0;
  const replyingTo = replyTo ? history.get(replyTo) : undefined;
  useLayoutEffect(() => {
    const input = textarea.current;
    if (!input) return;
    input.style.height = "0px";
    input.style.height = `${input.scrollHeight}px`;
    if (highlights.current) {
      highlights.current.style.width = `${input.clientWidth}px`;
      highlights.current.scrollTop = input.scrollTop;
    }
  }, [canSend, draft, inputWidth, echoRanges.length]);
  const { scrollRef, contentRef, readingHistory, pauseFollowing, scrollToBottom } = useStickToBottom({
    sessionId: scope, streaming: pendingReplies > 0, contentVersion: messages,
  });
  const lastSeen = useRef(latest?.sequence);
  if (!readingHistory) lastSeen.current = latest?.sequence;
  const hasNewMessages = readingHistory && latest && latest.sequence > (lastSeen.current ?? latest.sequence);
  const restored = useRef<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!scope || !messages.length || restored.current === scope) return;
    restored.current = scope;
    const offset = offsets.get(scope);
    if (offset !== undefined && scrollRef.current) {
      pauseFollowing();
      scrollRef.current.scrollTop = offset;
    }
  }, [messages.length, pauseFollowing, scope, scrollRef]);

  useEffect(() => {
    if (focusMessageId) setPendingJump(focusMessageId);
  }, [focusMessageId]);

  useEffect(() => {
    if (hasSuggestions) document.getElementById(`${menuId}-${activeIndex}`)?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, hasSuggestions, menuId]);

  useEffect(() => {
    if (!pendingJump) return;
    if (!history.has(pendingJump)) {
      if (loadedJump === pendingJump) {
        setPendingJump(undefined);
        setLoadedJump(undefined);
        setSendError("来源消息已移除或当前不可访问。");
      }
      return;
    }
    const row = [...(contentRef.current?.querySelectorAll<HTMLElement>("[data-msg-id]") ?? [])]
      .find(item => item.dataset.msgId === pendingJump);
    if (!row) return;
    pauseFollowing();
    row.focus({ preventScroll: true });
    row.scrollIntoView?.({ block: "center" });
    setPendingJump(undefined);
    setLoadedJump(undefined);
  }, [pendingJump, loadedJump, history, contentRef, pauseFollowing]);

  useEffect(() => {
    if (image || !onReadLatest || !latest || loading || error || readingHistory || pendingJump) return;
    const markIfVisible = () => {
      const viewport = scrollRef.current;
      if (viewport && !document.hidden && document.hasFocus() && viewport.clientHeight > 0 && isNearScrollBottom(viewport, 8)) {
        onReadLatest(latest.sequence);
      }
    };
    const viewport = scrollRef.current;
    const frame = window.requestAnimationFrame(markIfVisible);
    const retry = window.setInterval(markIfVisible, 5000);
    viewport?.addEventListener("scroll", markIfVisible, { passive: true });
    document.addEventListener("visibilitychange", markIfVisible);
    window.addEventListener("focus", markIfVisible);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearInterval(retry);
      viewport?.removeEventListener("scroll", markIfVisible);
      document.removeEventListener("visibilitychange", markIfVisible);
      window.removeEventListener("focus", markIfVisible);
    };
  }, [image, error, focusMessageId, latest?.sequence, loading, onReadLatest, pendingJump, readingHistory, scrollRef]);

  useEffect(() => {
    if (draftRef.current === draft) return;
    mentions.current = moveMentions(mentions.current, draftRef.current, draft);
    draftRef.current = draft;
  }, [draft]);

  // The previous tab instance may finish sending after this instance has
  // restored its draft. Its acknowledgement can clear even an empty-text reply.
  useLayoutEffect(() => {
    const cleared = previouslySaved.current && !hasSavedComposition;
    previouslySaved.current = hasSavedComposition;
    if (!cleared) return;
    editRevision.current++;
    mentions.current = [];
    taskIdsRef.current = [];
    setTaskIds(taskIdsRef.current);
    replyRef.current = undefined;
    setReplyTo(undefined);
  }, [hasSavedComposition]);

  const saveComposition = (replyToId = replyRef.current) => {
    editRevision.current++;
    onCompositionChange?.({ text: draftRef.current, mentions: mentions.current, replyTo: replyToId,
      ...(taskIdsRef.current.length > 0 && { taskIds: taskIdsRef.current }) });
  };

  const changeTasks = (ids: string[]) => {
    taskIdsRef.current = ids;
    setTaskIds(ids);
    saveComposition();
    setSendError("");
  };

  const updateText = (text: string, position: number) => {
    mentions.current = moveMentions(mentions.current, draftRef.current, text);
    draftRef.current = text;
    setCaret(position);
    setActiveMention(0);
    setDismissedToken("");
    setSendError("");
    saveComposition();
    onDraftChange(text);
  };

  const restoreCaret = (position: number) => {
    const expected = draftRef.current;
    textarea.current?.focus();
    requestAnimationFrame(() => {
      const input = textarea.current;
      // A new selection made before this frame takes priority over the mention.
      if (input && input.selectionStart === input.selectionEnd && draftRef.current === expected) {
        input.setSelectionRange(position, position);
      }
    });
  };

  const pickMention = (member: ProjectChatAuthor) => {
    if (!token) return;
    const value = `@${member.name} `;
    const replacement = { text: draft.slice(0, token.start) + value + draft.slice(caret).replace(/^[ \t]/, ""), cursor: token.start + value.length };
    setExpertOnly(false);
    if (replacement.text.length > MAX_MESSAGE_LENGTH) return;
    updateText(replacement.text, replacement.cursor);
    mentions.current = [...mentions.current, { id: member.id, start: token.start, end: replacement.cursor - 1 }];
    saveComposition();
    restoreCaret(replacement.cursor);
  };

  useEffect(() => {
    if (!mentionRequest || !canSend || handledMention.current === mentionRequest.sequence) return;
    handledMention.current = mentionRequest.sequence;
    onMentionHandled?.();
    const member = recipients.find(item => item.id === mentionRequest.member.id && item.kind === mentionRequest.member.kind);
    if (!member) { setSendError("成员或专家不可用，请重新选择。"); return; }
    const start = draft.length + (draft && !/\s$/.test(draft) ? 1 : 0);
    const end = start + member.name.length + 1;
    const text = draft.padEnd(start) + `@${member.name} ` + (mentionRequest.text ?? "");
    if (text.length > MAX_MESSAGE_LENGTH) { setSendError("草稿过长，请缩短后再提及。"); return; }
    updateText(text, text.length);
    mentions.current = [...mentions.current, { id: member.id, start, end }];
    saveComposition();
    restoreCaret(text.length);
  }, [mentionRequest, canSend, recipients]);

  const insertMention = (expert = false) => {
    setExpertOnly(expert);
    const position = textarea.current?.selectionStart ?? draft.length;
    const tail = textarea.current?.selectionEnd ?? position;
    const prefix = draft.slice(0, position);
    const insertion = !prefix || /\s$/.test(prefix) ? "@" : " @";
    const text = prefix + insertion + draft.slice(tail);
    if (text.length > MAX_MESSAGE_LENGTH) return;
    const next = position + insertion.length;
    updateText(text, next);
    restoreCaret(next);
  };

  const selectReply = (id: string | undefined) => {
    if (fileDraft.reply && fileDraft.reply.messageId !== id) updateChatFileDraft(fileScope, { reply: undefined });
    replyRef.current = id;
    setReplyTo(id);
    saveComposition(id);
    textarea.current?.focus({ preventScroll: true });
  };

  const copyMessage = async (text: string) => {
    try { await navigator.clipboard.writeText(text); }
    catch { if (mounted.current && contextRef.current === scope) setSendError("无法复制，请手动选择消息文字。"); }
  };

  const planSelected = async () => {
    if (!onPlanTasks || !canSend || !selecting?.size || inFlight.current) return;
    const selected = messages.filter(message => selecting.has(message.id) && !message.retracted && message.author.kind !== "system"
      && selecting.get(message.id) === message.revision);
    if (selected.length !== selecting.size) {
      setSendError("所选消息已被修改、撤回或移除，请重新选择。");
      return;
    }
    inFlight.current = true;
    setPending(true);
    setSendError("");
    try {
      await onPlanTasks(selected);
      if (mounted.current && contextRef.current === scope) setSelecting(undefined);
    } catch (cause) {
      if (mounted.current && contextRef.current === scope) setSendError(String(cause).replace(/^Error:\s*/, ""));
    } finally {
      inFlight.current = false;
      if (mounted.current && contextRef.current === scope) setPending(false);
    }
  };

  const jumpToMessage = async (id: string) => {
    if (!history.has(id) && !onOpenMessage) return;
    setLoadedJump(undefined);
    setPendingJump(id);
    if (history.has(id) || !onOpenMessage) return;
    try {
      if (!await onOpenMessage(id)) throw new Error("来源消息已移除或当前不可访问。");
      if (mounted.current && contextRef.current === scope) setLoadedJump(id);
    } catch (cause) {
      if (mounted.current && contextRef.current === scope) {
        setPendingJump(current => current === id ? undefined : current);
        setSendError(String(cause).replace(/^Error:\s*/, ""));
      }
    }
  };

  const referenceAction = (reference: ProjectChatReference) => {
    if (reference.kind === "message") return history.has(reference.id) || onOpenMessage ? () => jumpToMessage(reference.id) : undefined;
    if (reference.kind === "task" && onOpenTask) return () => onOpenTask(reference.id);
    if (onOpenReference) return () => onOpenReference(reference);
    if (reference.kind === "document" && onOpenAttachment) return () => onOpenAttachment(reference.id);
    return undefined;
  };

  const canCollaborate = (ids: string[]) => ids.length >= 2 &&
    ids.every(id => recipients.some(member => member.id === id && member.kind === "expert"));
  const mentionsAssistant = draftRecipients.some(id => recipients.some(member => member.id === id && member.kind !== "human"));
  const mentionsEcho = draftRecipients.some(id => recipients.some(member => member.kind === "echo" && member.id === id));
  useLayoutEffect(() => {
    if (!fileScope || mentionsEcho || (!fileDraft.reply && !fileDraft.documentBinding && !fileDraft.full &&
        !fileDraft.documentMode && !groupFiles.some(file => file.echoSelected !== undefined))) return;
    updateChatFileDraft(fileScope, {
      files: groupFiles.map(({echoSelected: _selected, ...file}) => file),
      reply: undefined, gatewayRevision: undefined, full: undefined, documentMode: undefined, documentBinding: undefined,
    });
  }, [fileScope, fileDraft, mentionsEcho, groupFiles]);
  const planning = !groupFiles.length && !!onPlanTasks && isProjectPlanningRequest({ text: draft.trim(), mentionIds: draftRecipients });
  const echo = useChatEchoInputs(fileScope, fileDraft, !!fileScope && canSend && mentionsEcho && !planning,
    echoCapabilities, replyingTo, currentUserId, draft);
  const showCollaboration = collaborationEnabled && canCollaborate(draftRecipients);
  const canSelectTaskFiles = (message: ProjectChatMessage) => taskChatFilesEnabled && !!message.files?.length &&
    message.author.kind === "human" && message.author.id === currentUserId && !!message.revision;
  const localImages = localVision && !sharedProjectId && mentionsEcho && draftRecipients.length === 1 && !planning
    ? selectedAttachments.filter(file => /\.(?:png|jpe?g|webp)$/i.test(file.title)) : [];
  const localKey = localImages.length ? JSON.stringify([scope, currentUserId, localVision, localImages.map(file => file.id)]) : "";
  const [imageGrant, setImageGrant] = useState<{scope:string; ids:string[]}>();
  const selectedImages = localKey && imageGrant?.scope === localKey ? imageGrant.ids : [];
  useEffect(() => setImageGrant(old => old?.scope === localKey ? old : undefined), [localKey]);
  const localDocs = useProjectDocuments(JSON.stringify([scope,currentUserId,localVision?.revision]),
    !sharedProjectId && canSend && mentionsEcho && draftRecipients.length === 1 && !planning ? localDocumentModel : undefined,
    selectedAttachments);
  const reviewExpert = sharedProjectId && expertAnalysisReview && currentUserId && echo.gatewayRevision &&
    replyingTo?.author.kind === "echo" && replyingTo.attachmentAnalysis && !replyingTo.retracted && replyingTo.revision &&
    replyingTo.replyTo && history.get(replyingTo.replyTo)?.author.id === currentUserId &&
    !groupFiles.length && !selectedAttachments.length && !taskIds.length && draftRecipients.length === 1
    ? recipients.find(member => member.kind === "expert" && member.id === draftRecipients[0]) : undefined;
  const reviewKey = reviewExpert && JSON.stringify([scope, currentUserId, reviewExpert.id, replyingTo?.id, replyingTo?.revision, echo.gatewayRevision]);
  const [reviewConsent, setReviewConsent] = useState<string>();
  useEffect(() => setReviewConsent(old => old === reviewKey ? old : undefined), [reviewKey]);
  const searchTarget = mentionsEcho && draftRecipients.length === 1 && !planning && canSend
    ? sharedProjectId ? echo.enabled && publicSearch?.revision ? publicSearch : undefined
      : {host:"Bing / DuckDuckGo", revision:"local"} : undefined;
  const searchScope = searchTarget && JSON.stringify([scope, sharedProjectId, currentUserId, searchTarget.host, searchTarget.revision]);
  const [search, setSearch] = useState<{scope:string; value:string}>();
  const keywords = searchScope && search?.scope === searchScope ? search.value : undefined;
  useEffect(() => { setSearch(previous => previous?.scope === searchScope ? previous : undefined); }, [searchScope]);
  const send = async (collaborate = false) => {
    if (!canSend || preparing || chooseTask || inFlight.current || composing.current || (!draft.trim() && !selectedAttachments.length && !taskIds.length && !groupFiles.length)) return;
    if (groupFiles.length && !chatFilesEnabled) { setSendError("请升级组织服务后再发送群附件"); return; }
    if (groupFiles.length + selectedAttachments.length > 10) { setSendError("一条消息最多添加 10 个附件"); return; }
    const submitting = draft;
    const revision = editRevision.current;
    const target = replyTo;
    inFlight.current = true;
    setPending(true);
    setSendError("");
    try {
      if (target && history.get(target)?.retracted) throw new Error("原消息已撤回，请取消引用后发送。");
      const { ids: mentionIds } = resolveProjectMentions(submitting, recipients, mentions.current);
      if (collaborate && (!collaborationEnabled || !canCollaborate(mentionIds))) throw new Error("请重新选择协作专家");
      const references = taskIds.map(id => {
        const title = tasks.get(id);
        if (!title) throw new Error("引用的任务已移除或无权访问，请移除后再发送。");
        return { id, title: title.slice(0, 130), kind: "task" as const };
      });
      const outgoing: ProjectChatDraft = { text: submitting.trim(), mentionIds, ...(collaborate ? { collaborate: true } : {}), ...(target ? { replyTo: target } : {}),
        ...(groupFiles.length && { pendingFileIds: groupFiles.map(file => file.id) }),
        ...(references.length && { references }), ...(selectedAttachments.length ? { attachmentIds: selectedAttachments.map(file => file.id) } : {}) };
      if (groupFiles.length && needsLocalOnly(outgoing.text)) throw new Error("群附件会上传至组织服务。请移除附件或使用个人助理在本机处理。");
      if (!groupFiles.length && onPlanTasks && isProjectPlanningRequest(outgoing)) {
        if (target && !replyingTo) throw new Error("请先加载原消息，再提取任务。");
        const sources = replyingTo ? [replyingTo] : messages.filter(message =>
          !message.retracted && message.author.kind !== "system" && !message.attachmentAnalysis).slice(-12);
        await onPlanTasks(sources, outgoing);
      } else {
        if (echo.error) throw new Error(echo.error);
        if (localDocs.selected) {
          if (sharedProjectId || selectedImages.length || keywords !== undefined || mentionIds.length !== 1 || mentionIds[0] !== "echo") {
            throw new Error("本机文档请单独交给 Echo 分析，关闭公开搜索和原图识别后再试。");
          }
          const plan = planReading({question:outgoing.text, mode:localDocs.mode, multiFile:localDocs.ids.length > 1});
          if (!plan.allowTransfer) throw new Error(plan.blocked ?? "本次要求仅在本机处理，未发送给项目模型。");
          outgoing.localDocuments = localDocs.selected;
        }
        if (!sharedProjectId && localVision && selectedImages.length && mentionIds.length === 1 && mentionIds[0] === "echo") {
          outgoing.localVision = { ...localVision, assetIds: selectedImages };
        }
        if (reviewKey && reviewConsent === reviewKey && replyingTo?.revision && echo.gatewayRevision &&
          mentionIds.length === 1 && mentionIds[0] === reviewExpert?.id) {
          outgoing.reviewInput = { revision:replyingTo.revision, gatewayRevision:echo.gatewayRevision };
        }
        if (keywords !== undefined && keywords.trim().length < 2) throw new Error("请填写可公开的搜索词，或关闭公开搜索。");
        if (keywords && !sharedProjectId && mentionIds.length === 1 && mentionIds[0] === "echo") outgoing.publicKeywords = keywords.trim();
        if (echo.enabled && echo.gatewayRevision !== undefined && mentionIds.includes("echo")) {
          outgoing.echoRequest = { version: 1, gatewayRevision: echo.gatewayRevision, intent: "auto", inputs: echo.inputs, coverage: echo.full ? "full" : "question", publicSearch: "off" };
          if (keywords && publicSearch && sharedProjectId) {
            outgoing.echoRequest.publicSearch = "policy";
            outgoing.echoRequest.search = {keywords:keywords.trim(), revision:publicSearch.revision};
          }
          if (echo.inputs.length) {
            if (!echo.v2) throw new Error("请先升级组织服务，再分析附件。");
            outgoing.echoRequest = documentRequest(outgoing.echoRequest, echoCapabilities?.documentSettings, echo.mode, outgoing.text);
          }
        }
        await onSend(outgoing);
        if (mounted.current && contextRef.current === scope) { setSearch(undefined); setReviewConsent(undefined); setImageGrant(undefined); localDocs.clear(); }
      }
      if (outgoing.pendingFileIds) removeChatFiles(fileScope, outgoing.pendingFileIds);
      if (fileDraft.reply || fileDraft.full || fileDraft.documentBinding || fileDraft.documentMode) {
        updateChatFileDraft(fileScope, { reply: undefined, full: undefined, documentMode:undefined, documentBinding:undefined });
      }
      if (!mounted.current || contextRef.current !== scope) return;
      if (revision === editRevision.current) {
        if (draftRef.current === submitting) updateText("", 0);
        if (taskIds.length && taskIdsRef.current === taskIds) changeTasks([]);
        if (replyRef.current === target) selectReply(undefined);
      }
      scrollToBottom();
    } catch (cause) {
      if (mounted.current && contextRef.current === scope) setSendError(String(cause).replace(/^Error:\s*/, ""));
    } finally {
      inFlight.current = false;
      if (mounted.current && contextRef.current === scope) setPending(false);
    }
  };

  const loadOlder = async () => {
    if (!onLoadOlder || olderPending) return;
    pauseFollowing();
    setOlderPending(true);
    setSendError("");
    try { await onLoadOlder(); }
    catch (cause) { if (mounted.current && contextRef.current === scope) setSendError(String(cause).replace(/^Error:\s*/, "")); }
    finally { if (mounted.current && contextRef.current === scope) setOlderPending(false); }
  };

  // Expand the native selection so typing, cutting, deletion and undo all use the textarea.
  const selectDraft = (input: HTMLTextAreaElement, deletion?: "Backspace" | "Delete") => {
    if (composing.current) return;
    let { selectionStart: from, selectionEnd: to } = input;
    for (const { start, end } of echoRanges) {
      const after = draft[end] === " " ? end + 1 : end;
      if (from === to && !deletion) {
        if (from > start && from < end) from = to = caret <= start ? end : start;
        continue;
      }
      const touches = from !== to ? from < end && to > start
        : deletion === "Backspace" ? from > start && from <= after : from >= start && from < end;
      if (!touches) continue;
      from = Math.min(from, start);
      to = Math.max(to, deletion ? after : end);
    }
    if (from !== input.selectionStart || to !== input.selectionEnd) {
      input.setSelectionRange(from, to, input.selectionDirection);
    }
    if (!deletion) setCaret(from);
  };

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Backspace" || event.key === "Delete") {
      selectDraft(event.currentTarget, event.key);
      return;
    }
    if (options.length) {
      if (event.key === "Escape") { event.preventDefault(); setDismissedToken(tokenKey); setExpertOnly(false); return; }
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const count = options.length;
        const next = event.key === "Home" ? 0 : event.key === "End" ? count - 1 : activeIndex + (event.key === "ArrowDown" ? 1 : -1);
        setActiveMention((next + count) % count);
        return;
      }
      if ((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) {
        event.preventDefault();
        pickMention(options[activeIndex]);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.altKey) { event.preventDefault(); void send(); }
  };

  return <section className="project-conversation" aria-label="项目对话" ref={root}
    data-project-chat={fileScope ? "shared" : undefined} data-file-over={over || undefined}
    onDragOver={event => { if (fileScope && event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
    onDrop={event => {
      if (!fileScope || !event.currentTarget.contains(event.target as Node) || !event.dataTransfer.files.length) return;
      event.preventDefault();
      void addFiles(Array.from(event.dataTransfer.files));
    }}>
    {image && <ChatImageDialog name={image.file.name} src={image.src} onClose={() => setImage(undefined)} />}
    <div className="project-conversation__scroll" role="region" aria-label="项目消息记录" tabIndex={0} ref={scrollRef} onScroll={event => {
      if (!scope || !latest) return;
      const viewport = event.currentTarget;
      if (isNearScrollBottom(viewport, 8)) offsets.delete(scope);
      else remember(offsets, scope, viewport.scrollTop);
    }}>
      <div className="project-conversation__history" ref={contentRef}>
        {hasOlder && onLoadOlder && <div className="project-conversation__more"><Button size="compact" variant="ghost" loading={olderPending} onClick={() => void loadOlder()}>查看更早消息</Button></div>}
        {loading && !messages.length && <p className="project-conversation__more" role="status">正在读取项目对话…</p>}
        {!messages.length && !loading && !error && <div className="project-conversation__empty">
          <h2>{canSend ? "开始项目讨论" : "暂无项目消息"}</h2>
          {canSend && <p>讨论项目目标、背景和下一步安排。</p>}
        </div>}
        {messages.map((message, index) => {
          const date = new Date(message.createdAt);
          const validDate = Number.isFinite(date.getTime());
          const day = validDate ? dayFormat.format(date) : "";
          const previous = messages[index - 1];
          const showDay = day && (!previous || new Date(previous.createdAt).toDateString() !== date.toDateString());
          const own = message.author.kind === "human" && message.author.id === currentUserId;
          const quoted = message.replyTo ? history.get(message.replyTo) : undefined;
          const isEditable = !message.retracted && message.author.kind === "human" && message.revision !== undefined;
          const related = taskReplies.get(message.id);
          const allReferences = related
            ? [...(message.references ?? []), ...[...related.values()].filter(ref => !message.references?.some(item => item.kind === "task" && item.id === ref.id))]
            : message.references ?? [];
          // A publication event can return the same document as both a file and a citation.
          const references = message.author.kind === "system" && onOpenAttachment
            ? allReferences.filter(ref => ref.kind !== "document" || !message.attachments?.some(file => file.id === ref.id))
            : allReferences;
          const canCopy = !message.retracted && !!message.text;
          const normalActions = canSend && !message.retracted && message.author.kind !== "system";
          const edit = isEditable && canSend && own ? onEditMessage : undefined;
          const retract = isEditable && ((canSend && own) || canModerate) ? onRetractMessage : undefined;
          const actions = canCopy || normalActions || edit || retract;
          return <Fragment key={message.id}>
            {showDay && <div className="project-conversation__day"><time dateTime={date.toISOString()}>{date.toDateString() === new Date().toDateString() ? "今天" : day}</time></div>}
            <article className="project-conversation__message" data-author={message.author.kind} data-own={own || undefined} data-msg-id={message.id} tabIndex={-1}>
              {selecting && normalActions && <input type="checkbox" aria-label={`选择消息 ${messageSummary(message)}`} checked={selecting.has(message.id)}
                disabled={pending || (selecting.size >= 20 && !selecting.has(message.id))} onChange={event => {
                  const next = new Map(selecting);
                  if (event.target.checked) next.set(message.id, message.revision); else next.delete(message.id);
                  setSelecting(next);
                  setSendError("");
                }} />}
              {!own && message.author.kind !== "system" && <ProjectChatAvatar author={message.author} />}
              <div className="project-conversation__message-body">
                <header className="project-conversation__message-header">
                  <strong>{own ? "我" : message.author.name}</strong>
                  {!own && message.author.kind !== "system" && message.author.kind !== "human" &&
                    <span className="project-conversation__identity">{authorLabels[message.author.kind]}</span>}
                  {validDate && <time dateTime={date.toISOString()}>{timeFormat.format(date)}</time>}
                  {isEditable && (message.revision ?? 0) > 1 && <small>已编辑</small>}
                  {actions && <ActionMenu label={`操作 ${message.author.name} 的消息`} menuLabel="项目消息操作" resetKey={scope}
                    trigger={<MoreHorizontal size={16} aria-hidden="true" />} triggerClassName="project-conversation__actions-trigger">
                    {({ close }) => <>
                      {normalActions && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => { close(); selectReply(message.id); }}><Reply size={15} aria-hidden="true" />引用回复</ActionMenuItem>}
                      {canCopy && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => { close(true); void copyMessage(message.text); }}><Copy size={15} aria-hidden="true" />复制消息</ActionMenuItem>}
                      {normalActions && recipients.some(item => item.kind === "expert") && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => {
                        close(); selectReply(message.id); insertMention(true);
                      }}><Sparkles size={15} aria-hidden="true" />交给专家分析</ActionMenuItem>}
                      {normalActions && onProposeDecision && message.text.trim() && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" aria-haspopup="dialog" onClick={() => { close(true); onProposeDecision(message); }}><ListChecks size={15} aria-hidden="true" />提议为项目决定</ActionMenuItem>}
                      {normalActions && onSchedule && /每(?:个?工作日|天|日|周|星期|月)|定期|定时|周期性/.test(message.text) &&
                        <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" aria-haspopup="dialog"
                          onClick={() => { close(true); onSchedule(message); }}><CalendarClock size={15} />创建定时工作</ActionMenuItem>}
                      {normalActions && (message.text.trim() || canSelectTaskFiles(message)) && onExecuteMessage && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" aria-haspopup="dialog" onClick={() => { close(true); onExecuteMessage(message); }}><CheckSquare size={15} aria-hidden="true" />{canSelectTaskFiles(message) ? "交给 Echo 执行（下一步选择附件）" : message.files?.length ? "仅将文字和项目资料交给 Echo 执行" : "交给 Echo 执行"}</ActionMenuItem>}
                      {normalActions && onCreateTask && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" aria-haspopup="dialog" onClick={() => { close(true); onCreateTask(message); }}><ArrowUpRight size={15} aria-hidden="true" />{message.files?.length ? "从消息创建任务（不含群附件）" : "从消息创建任务"}</ActionMenuItem>}
                      {normalActions && tasks.size > 0 && !pending && taskIds.length < 10 &&
                        <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => {
                          close(); selectReply(message.id); setChooseTask(true);
                        }}><Link2 size={15} aria-hidden="true" />关联已有任务</ActionMenuItem>}
                      {normalActions && onPlanTasks && !selecting && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => {
                        close(true); pauseFollowing(); setSelecting(new Map([[message.id, message.revision]]));
                      }}><ListTodo size={15} aria-hidden="true" />多选提取任务</ActionMenuItem>}
                      {edit && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" aria-haspopup="dialog" onClick={() => { close(true); edit(message); }}><Pencil size={15} aria-hidden="true" />编辑消息</ActionMenuItem>}
                      {retract && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" aria-haspopup="dialog" onClick={() => { close(true); retract(message); }}><Trash2 size={15} aria-hidden="true" />撤回消息</ActionMenuItem>}
                    </>}
                  </ActionMenu>}
                </header>
                {message.retracted && <span className="project-conversation__retracted">消息已撤回</span>}
                {!message.retracted && message.replyTo && <InlineButton type="button" className="project-conversation__quoted" disabled={!quoted && !onOpenMessage} onClick={() => jumpToMessage(message.replyTo!)}>
                  <Reply size={13} aria-hidden="true" /><span>{quoted ? `${quoted.author.name} · ${messageSummary(quoted)}` : "查看原消息"}</span>
                </InlineButton>}
                {!message.retracted && sharedProjectId && !!message.files?.length && <div className="project-chat-files">
                  {message.files.map(file => <ChatMessageFile key={file.id} file={file} projectId={sharedProjectId} preview={preview} />)}
                </div>}
                {!message.retracted && !!message.attachments?.length && <div className="project-conversation__attachments" aria-label="附加文档">
                  {message.attachments.map(file => <InlineButton className="project-conversation__file" type="button" key={`${file.id}:${file.version ?? ""}`} disabled={!onOpenAttachment}
                    aria-label={`查看文档 ${file.title}${file.version != null ? ` 版本 ${file.version}` : ""}`} onClick={() => onOpenAttachment?.(file.id)}>
                    <ChatFileLabel name={file.title} version={file.version} /><ArrowUpRight size={17} aria-hidden="true" />
                  </InlineButton>)}
                </div>}
                {!message.retracted && message.text && <div className="project-conversation__text" data-reading-selection=""><MessageText kind={message.author.kind} text={message.text} /></div>}
                {message.documentReceipts?.length ? <ProjectDocumentReceipts message={message} history={history} /> : null}
                {own && !message.retracted && message.echoCancelled && <small className="project-conversation__status" role="status">
                  Echo 已停止本次处理。请核对权限、来源和模型设置后重新发送。
                </small>}
                {!message.retracted && message.missingDocuments && <span className="project-conversation__retracted">部分资料已移除或不可访问，请重新选择任务输入。</span>}
                {!message.retracted && references.length > 0 && <div className="project-conversation__references" aria-label="引用来源">
                  {references.map((reference, index) => {
                    if (reference.kind === "message" && reference.id === message.replyTo) return null;
                    if (reference.kind === "message" && references.findIndex(item => item.kind === "message"
                      && item.id === reference.id && item.title === reference.title) !== index) return null;
                    if (reference.kind === "task" && renderTaskCard) {
                      if (references.findIndex(ref=>ref.kind==="task" && ref.id===reference.id)!==index) return null;
                      const card = renderTaskCard(reference.id,message.id);
                      if (card) return <div className="project-conversation__task" key={`task:${reference.id}`}>{card}</div>;
                    }
                    const open = referenceAction(reference);
                    const title = reference.kind === "message" && history.get(reference.id)?.retracted ? "已撤回消息" : reference.title;
                    return <Button key={`${reference.kind}:${reference.id}:${reference.title}`} size="compact" variant="ghost" onClick={open} disabled={!open}>
                      {referenceLabels[reference.kind]} · {title}
                    </Button>;
                  })}
                </div>}
                {!message.retracted && decisionSuggestion?.sourceId === message.id && decisionSuggestion.card}
                {!message.retracted && assignmentSourceId === message.id && assignmentCard}
                {!message.retracted && message.collaboration && <ProjectCollaboration key={message.collaboration.groupId}
                  messageId={message.id} link={message.collaboration}
                  failure={collaborationFailures?.find(item => item.messageId === message.id)?.error}
                  onRetry={message.retracted || !canSend ? undefined : onRetryCollaboration} />}
              </div>
            </article>
          </Fragment>;
        })}
        {(!assignmentSourceId || !history.has(assignmentSourceId)) && assignmentCard}
        {pendingReplies > 0 && <p className="project-conversation__status" role="status">{pendingReplies === 1 ? "正在处理项目回复…" : `${pendingReplies} 条项目回复等待处理…`}</p>}
      </div>
    </div>
    <div className="project-conversation__bottom">
      {readingHistory && latest && <Button className="project-conversation__latest" onClick={scrollToBottom} size="compact"><ArrowDown size={14} aria-hidden="true" />{hasNewMessages ? "有新消息 · 返回底部" : "返回最新消息"}</Button>}
      {error && <div className="project-conversation__issue" role="alert"><span>{error}</span>{onRetry && <Button size="compact" onClick={onRetry}>重新连接</Button>}</div>}
      {sendError && <div className="project-conversation__issue" role="alert"><span>{sendError}</span>
        {onRefreshEchoCapabilities && sendError.includes("刷新分析能力") &&
          <Button size="compact" onClick={() => {
            updateChatFileDraft(fileScope, { files: groupFiles.map(file => ({ ...file, echoSelected: false })), reply: undefined, full: undefined });
            setSendError("");
            onRefreshEchoCapabilities();
          }}>刷新分析能力</Button>}
      </div>}
      {canSend && selecting && onPlanTasks && <div className="project-conversation__selection">
        <span>已选 {selecting.size} / 20 条消息</span>
        <Button size="compact" disabled={pending} variant="ghost" onClick={() => { setSelecting(undefined); setSendError(""); }}>取消多选</Button>
        <Button size="compact" variant="brand" disabled={!selecting.size || pending} onClick={() => void planSelected()}>提取任务</Button>
      </div>}
      {canSend && <form className="project-conversation__composer" ref={composer} onSubmit={event => { event.preventDefault(); void send(); }}
        onBlur={event => { if (!composer.current?.contains(event.relatedTarget)) { setFocused(false); setExpertOnly(false); } }}>
        {options.length > 0 && <div className="project-conversation__suggestions">
          <div className="project-conversation__suggestions-label"><strong>提及项目成员</strong><span>↑ ↓ 选择 · Enter 确认</span></div>
          <div id={menuId} role="listbox" aria-label="提及项目成员" className="project-conversation__suggestions-list">
            {options.map((member, index) => <Fragment key={member.id}>
              {options[index - 1]?.kind !== member.kind && <div className="project-conversation__group">{mentionLabels[member.kind]}</div>}
              <div id={`${menuId}-${index}`} role="option" aria-selected={index === activeIndex}
              className="project-conversation__suggestion" onMouseDown={event => event.preventDefault()} onMouseEnter={() => setActiveMention(index)} onClick={() => pickMention(member)}>
              <ProjectChatAvatar author={member} /><span><strong>{member.name}</strong><small>{authorLabels[member.kind]}{memberDetails?.[member.id] && ` · ${memberDetails[member.id]}`}</small></span>
            </div></Fragment>)}
          </div>
        </div>}
        {replyTo && <div className="project-conversation__reply">
          <Reply size={15} aria-hidden="true" /><span>{replyingTo ? `回复 ${replyingTo.author.name} · ${messageSummary(replyingTo)}` : "回复所选消息"}</span>
          <IconButton label="取消引用回复" onClick={() => selectReply(undefined)}><X size={15} aria-hidden="true" /></IconButton>
        </div>}
        {chooseTask && <div className="project-conversation__task-picker">
          <Select autoFocus density="compact" value="" aria-label="选择引用任务" onChange={event => {
            if (!tasks.has(event.target.value)) return;
            changeTasks([...taskIds, event.target.value]);
            setChooseTask(false);
            textarea.current?.focus();
          }}>
            <option value="" disabled>选择任务，发送后关联</option>
            {taskOptions.map(task => <option key={task.id} value={task.id} disabled={taskIds.includes(task.id)}>{task.title}</option>)}
          </Select>
          <IconButton label="关闭任务选择" onClick={() => setChooseTask(false)}><X size={14} aria-hidden="true" /></IconButton>
        </div>}
        {(!!selectedAttachments.length || !!taskIds.length || !!otherMentions.length) && <div className="project-conversation__selected" aria-label="即将发送的资料和提及">
          {otherMentions.map(({ id, start, end }) => {
            const text = draft.slice(start, end);
            return <div key={`${id}:${start}`}><span>{text}</span><IconButton label={`移除提及 ${text}`} disabled={pending} onClick={() => {
              updateText(draft.slice(0, start) + draft.slice(end).replace(/^ /, ""), start);
              restoreCaret(start);
            }}><X size={14} aria-hidden="true" /></IconButton></div>;
          })}
          {taskIds.map(id => <div key={id}><CheckSquare size={13} aria-hidden="true" /><span>{tasks.get(id) || "任务暂不可用"}</span>
            <IconButton label={`移除引用任务 ${tasks.get(id) ?? ""}`} disabled={pending} onClick={() => changeTasks(taskIds.filter(taskId => taskId !== id))}><X size={14} aria-hidden="true" /></IconButton></div>)}
          {selectedAttachments.map(file => <div key={file.id}><Paperclip size={13} aria-hidden="true" /><span>{file.title}</span>{onRemoveAttachment && <IconButton label={`移除附件 ${file.title}`} disabled={pending} onClick={() => onRemoveAttachment(file.id)}><X size={14} aria-hidden="true" /></IconButton>}</div>)}
        </div>}
        {(groupFiles.length > 0 || !!replyingTo?.files?.length) &&
          <ChatFileDrafts selection={echo} scope={fileScope} pending={pending} preview={preview} />}
        {localDocs.caps && <div className="project-chat-echo">
          <span className="project-document-recipient">仅将勾选的文档内容发送给 {localDocs.caps.recipient}。
            {localDocs.caps.maxImages && localDocs.mode !== "text" ? "按需发送图像。" : "仅读取文字。"}</span>
          {localDocs.documents.map(file => <label key={file.id}><input type="checkbox"
            disabled={pending || !!selectedImages.length || keywords !== undefined}
            checked={localDocs.ids.includes(file.id)} onChange={event => localDocs.toggle(file.id,event.target.checked)} />阅读 {file.title}</label>)}
          {!!localDocs.selected && <>
            <DocumentReadingMode mode={localDocs.mode} disabled={pending} onChange={localDocs.setMode} />
            <label><input type="checkbox" checked={localDocs.full} disabled={pending}
              onChange={event => localDocs.setFull(event.target.checked)} />逐项分析</label>
          </>}
        </div>}
        {localKey && <div className="project-public-search">
          <small>选中的原图将发送给 {localVision?.modelId}。仅支持已确认识图的模型，合计最多 5 MiB。</small>
          {localImages.map(file => <label key={file.id}><input type="checkbox" disabled={pending || !!localDocs.selected}
            checked={selectedImages.includes(file.id)} onChange={event => setImageGrant({scope:localKey, ids:event.currentTarget.checked
              ? [...selectedImages,file.id] : selectedImages.filter(id => id !== file.id)})} />识别 {file.title}</label>)}
        </div>}
        {reviewKey && <label className="project-conversation__status">
          <input type="checkbox" checked={reviewConsent === reviewKey} disabled={pending}
            onChange={event => setReviewConsent(event.currentTarget.checked ? reviewKey : undefined)} />
          请{reviewExpert?.name}核对这条分析文字（不含原附件）
        </label>}
        {keywords !== undefined && searchScope && <div className="project-public-search">
          <input aria-label="公开搜索词" maxLength={100} autoComplete="off" disabled={pending}
            value={keywords} placeholder="仅填写可以公开的关键词" onChange={event => setSearch({scope:searchScope, value:event.currentTarget.value})} />
          <small>只将上方关键词发给 {searchTarget?.host}。请移除客户名和内部数据。</small>
        </div>}
        {preparing && <small role="status">正在读取本机附件…</small>}
        <label className="project-conversation__sr" id={composerLabel} htmlFor={`${composerLabel}-field`}>项目消息</label>
        <div className="project-conversation__editor">
          {!!echoRanges.length && <div ref={highlights} className="project-conversation__highlights" aria-hidden="true">
            {echoRanges.map(({ start, end }, index) => <Fragment key={start}>
              {draft.slice(echoRanges[index - 1]?.end ?? 0, start)}<mark>{draft.slice(start, end)}</mark>
            </Fragment>)}
            {draft.slice(echoRanges[echoRanges.length - 1].end)}{draft.endsWith("\n") && "\u200b"}
          </div>}
          <textarea id={`${composerLabel}-field`} ref={textarea} value={draft} rows={1} maxLength={MAX_MESSAGE_LENGTH}
            onScroll={event => { if (highlights.current) highlights.current.scrollTop = event.currentTarget.scrollTop; }}
            placeholder={inputWidth !== null && inputWidth < 340 ? "输入 @ 提及同事、专家或 Echo" : "发送消息，@同事、AI 专家或 Echo…"}
            aria-autocomplete="list" aria-controls={options.length ? menuId : undefined} aria-activedescendant={options.length ? `${menuId}-${activeIndex}` : undefined}
            onPaste={event => {
              if (!fileScope) return;
              const items = extractFilesFromClipboard(event.clipboardData.items);
              const files = items.length ? items.map(item => new File([item.blob], item.suggestedName, { type: item.mime }))
                : Array.from(event.clipboardData.files ?? []);
              if (!files.length) return;
              event.preventDefault();
              void addFiles(files);
            }}
            onChange={event => updateText(event.target.value, event.target.selectionStart)}
            onFocus={event => { setFocused(true); setCaret(event.target.selectionStart); }}
            onSelect={event => selectDraft(event.currentTarget)}
            onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} onKeyDown={keyDown} />
        </div>
        <div className="project-conversation__tools">
          {searchScope && <IconButton label="公开搜索" aria-pressed={keywords !== undefined} disabled={pending} type="button"
            onClick={() => setSearch(keywords === undefined ? {scope:searchScope,value:""} : undefined)}><Globe size={16} /></IconButton>}
          {onAddFiles && <IconButton label="添加项目资料" disabled={pending} onClick={onAddFiles}><Paperclip size={17} aria-hidden="true" /></IconButton>}
          {fileScope && chatFilesEnabled && <>
            <input type="file" hidden multiple accept={chatFileAccept} ref={fileInput} onChange={event => {
              void addFiles(Array.from(event.currentTarget.files ?? []));
              event.currentTarget.value = "";
            }} />
            <IconButton label="添加图片或文件" disabled={pending || preparing} onClick={() => fileInput.current?.click()}><ImageIcon size={17} /></IconButton>
          </>}
          {recipients.length > 0 && <Button size="compact" variant="ghost" aria-label="提及成员" onClick={() => insertMention()}><AtSign size={17} aria-hidden="true" />{!fileScope && <span>提及</span>}</Button>}
          {taskOptions.length > 0 && <IconButton label="引用任务" disabled={pending || taskIds.length >= 10}
            onClick={() => setChooseTask(!chooseTask)} aria-expanded={chooseTask}><Link2 size={17} aria-hidden="true" /></IconButton>}
          <span className="project-conversation__keyhint">{showCollaboration ? "Enter 普通发送" : "Enter 发送 · Shift + Enter 换行"}</span>
          {showCollaboration && <Button type="button" size="compact" disabled={pending || chooseTask}
            title="发送并启动选中的专家协作" onClick={() => void send(true)}>发起协作</Button>}
          <IconButton label="发送项目消息" type="submit" variant="primary" loading={pending} disabled={preparing || chooseTask || (!draft.trim() && !selectedAttachments.length && !taskIds.length && !groupFiles.length)}><ArrowUp size={18} aria-hidden="true" /></IconButton>
        </div>
      </form>}
      {mentionsAssistant && (groupFiles.length > 0 || !!replyingTo?.files?.length) && !echo.enabled &&
        <p className="project-conversation__status" role="status">{echo.gatewayRevision !== undefined
          ? planning ? "提取任务不会读取群附件。" : "专家无法读取群附件。如需分析，请提及 Echo。"
          : "Echo 和专家无法读取群附件。如需分析文件，请添加项目资料。"}</p>}
      {visibilityLabel && <p className="project-conversation__visibility">{sharedProjectId && <Users size={12} aria-hidden="true" />}{visibilityLabel}</p>}
    </div>
  </section>;
}
