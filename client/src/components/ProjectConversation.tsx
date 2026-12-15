import { Fragment, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ArrowDown, ArrowUpRight, AtSign, Bot, FileText, ListChecks, MoreHorizontal, Paperclip, Pencil, Reply, Send, Sparkles, Trash2, X } from "lucide-react";
import { atTokenAtCursor, replaceAtToken } from "@/lib/at-commands";
import type { ProjectChatAuthor, ProjectChatComposition, ProjectChatDraft, ProjectChatMessage, ProjectChatReference } from "@/lib/project-conversation";
import { ActionMenu } from "./ActionMenu";
import { Button, IconButton } from "./Button";
import { ProjectCollaboration } from "./ProjectCollaboration";
import { Markdown } from "./Markdown";
import { isNearScrollBottom, useStickToBottom } from "./use-stick-to-bottom";
import "@/styles/project-conversation.css";

type Attachment = { id: string; title: string };
type SelectedMention = ProjectChatComposition["mentions"][number];

export interface ProjectConversationProps {
  scopeKey?: string;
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
  onSend: (message: ProjectChatDraft) => Promise<void>;
  onAskEcho?: () => void;
  onAddExpert?: () => void;
  onAddFiles?: () => void;
  selectedAttachments?: Attachment[];
  onRemoveAttachment?: (id: string) => void;
  onOpenAttachment?: (id: string) => void;
  onOpenReference?: (reference: ProjectChatReference) => void;
  onProposeDecision?: (message: ProjectChatMessage) => void;
  onCreateTask?: (message: ProjectChatMessage) => void;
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

const authorLabels = { human: "成员", expert: "专家", echo: "项目助手", system: "系统" };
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

function moveMentions(mentions: SelectedMention[], before: string, after: string) {
  if (!mentions.length || before === after) return mentions;
  let start = 0;
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
  let end = before.length;
  let afterEnd = after.length;
  while (start < end && start < afterEnd && before[end - 1] === after[afterEnd - 1]) {
    end--;
    afterEnd--;
  }
  const delta = after.length - before.length;
  return mentions.flatMap(mention => {
    if (mention.end <= start) return [mention];
    if (mention.start >= end) return [{ ...mention, start: mention.start + delta, end: mention.end + delta }];
    return [];
  });
}

function mentionRecipients(text: string, members: ProjectChatAuthor[], selected: SelectedMention[]) {
  const groups = new Map<string, ProjectChatAuthor[]>();
  for (const member of members) {
    const name = member.name.toLocaleLowerCase();
    const group = groups.get(name) ?? [];
    group.push(member);
    groups.set(name, group);
  }
  const names = [...groups.keys()].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!names.length) return [];
  const pattern = new RegExp(`(^|[\\s([{，。？！、:：,；;])@(${names.join("|")})(?=$|[\\s)\\]}.!?，。？！、:：,；;])`, "giu");
  const ids = new Set<string>();
  for (const match of text.matchAll(pattern)) {
    const candidates = groups.get(match[2].toLocaleLowerCase()) ?? [];
    const start = (match.index ?? 0) + match[1].length;
    const chosen = selected.find(mention => mention.start === start && mention.end === start + match[2].length + 1);
    const member = chosen ? candidates.find(candidate => candidate.id === chosen.id) : candidates.length === 1 ? candidates[0] : undefined;
    if (!member && candidates.length > 1) throw new Error(`「${match[2]}」有重名，请用提及菜单选择具体成员。`);
    if (member) ids.add(member.id);
  }
  return [...ids];
}

function AuthorAvatar({ author }: { author: ProjectChatAuthor }) {
  return <span className="project-conversation__avatar" data-author={author.kind} aria-hidden="true">
    {author.kind === "echo" ? <Bot size={16} /> : author.kind === "expert" ? <Sparkles size={15} /> : Array.from(author.name.trim())[0] || "人"}
  </span>;
}

function messageSummary(message: ProjectChatMessage) {
  if (message.retracted) return "消息已撤回";
  const summary = message.text.trim() || message.attachments?.map(file => file.title).join("、") || "项目消息";
  return summary.length > 160 ? `${Array.from(summary).slice(0, 140).join("")}…` : summary;
}

export function ProjectConversation({ scopeKey, messages, members, memberDetails, currentUserId, visibilityLabel, canSend, canModerate, draft,
  composition, onDraftChange, onCompositionChange, onSend, onAddFiles, selectedAttachments = [], onRemoveAttachment, onOpenAttachment,
  onOpenReference, onProposeDecision, onCreateTask, onEditMessage, onRetractMessage, onOpenTask, onOpenMessage, focusMessageId, loading, error, onRetry,
  pendingReplies = 0, hasOlder, onLoadOlder, onReadLatest, collaborationEnabled, collaborationFailures, onRetryCollaboration }: ProjectConversationProps) {
  const textarea = useRef<HTMLTextAreaElement>(null);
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
  const [pending, setPending] = useState(false);
  const [olderPending, setOlderPending] = useState(false);
  const [sendError, setSendError] = useState("");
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
  const recipients = useMemo(() => members.filter(member => member.kind !== "system" && member.id !== currentUserId), [members, currentUserId]);
  const latest = messages[messages.length - 1];
  const token = focused ? atTokenAtCursor(draft, caret) : null;
  const tokenKey = token ? `${token.start}:${token.value}` : "";
  const options = token && dismissedToken !== tokenKey
    ? recipients.filter(member => member.name.toLocaleLowerCase().includes(token.query)
      || memberDetails?.[member.id]?.toLocaleLowerCase().includes(token.query)).slice(0, 12)
    : [];
  const activeIndex = options.length ? activeMention % options.length : 0;
  const hasSuggestions = options.length > 0;
  const replyingTo = replyTo ? history.get(replyTo) : undefined;
  const { scrollRef, contentRef, readingHistory, pauseFollowing, scrollToBottom } = useStickToBottom({
    sessionId: scope, streaming: pendingReplies > 0, contentVersion: messages,
  });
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
    if (!onReadLatest || !latest || loading || error || readingHistory || pendingJump) return;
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
  }, [error, focusMessageId, latest?.sequence, loading, onReadLatest, pendingJump, readingHistory, scrollRef]);

  useEffect(() => {
    if (draftRef.current === draft) return;
    mentions.current = moveMentions(mentions.current, draftRef.current, draft);
    draftRef.current = draft;
  }, [draft]);

  const saveComposition = (replyToId = replyRef.current) => {
    onCompositionChange?.({ text: draftRef.current, mentions: mentions.current, replyTo: replyToId });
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
      if (draftRef.current === expected) textarea.current?.setSelectionRange(position, position);
    });
  };

  const pickMention = (member: ProjectChatAuthor) => {
    if (!token) return;
    const replacement = replaceAtToken(draft, caret, `@${member.name}`);
    if (!replacement || replacement.text.length > MAX_MESSAGE_LENGTH) return;
    updateText(replacement.text, replacement.cursor);
    mentions.current = [...mentions.current, { id: member.id, start: token.start, end: replacement.cursor - 1 }];
    saveComposition();
    restoreCaret(replacement.cursor);
  };

  const insertMention = () => {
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
    replyRef.current = id;
    setReplyTo(id);
    saveComposition(id);
    textarea.current?.focus({ preventScroll: true });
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
  let showCollaboration = false;
  if (collaborationEnabled && draft.includes("@")) {
    try { showCollaboration = canCollaborate(mentionRecipients(draft, recipients, mentions.current)); }
    catch { /* Ambiguous names are reported on send. */ }
  }
  const send = async (collaborate = false) => {
    if (!canSend || inFlight.current || composing.current || (!draft.trim() && !selectedAttachments.length)) return;
    const submitting = draft;
    const target = replyTo;
    inFlight.current = true;
    setPending(true);
    setSendError("");
    try {
      if (target && history.get(target)?.retracted) throw new Error("原消息已撤回，请取消引用后发送。");
      const mentionIds = mentionRecipients(submitting, recipients, mentions.current);
      if (collaborate && (!collaborationEnabled || !canCollaborate(mentionIds))) throw new Error("请重新选择协作专家");
      await onSend({ text: submitting.trim(), mentionIds, ...(collaborate ? { collaborate: true } : {}), ...(target ? { replyTo: target } : {}),
        ...(selectedAttachments.length ? { attachmentIds: selectedAttachments.map(file => file.id) } : {}) });
      if (!mounted.current || contextRef.current !== scope) return;
      if (draftRef.current === submitting) updateText("", 0);
      if (replyRef.current === target) selectReply(undefined);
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

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (options.length) {
      if (event.key === "Escape") { event.preventDefault(); setDismissedToken(tokenKey); return; }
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

  return <section className="project-conversation" aria-label="项目对话">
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
          const agent = message.author.kind === "expert" || message.author.kind === "echo";
          const quoted = message.replyTo ? history.get(message.replyTo) : undefined;
          const isEditable = !message.retracted && message.author.kind === "human" && message.revision !== undefined;
          const normalActions = canSend && !message.retracted && message.author.kind !== "system";
          const edit = isEditable && canSend && own ? onEditMessage : undefined;
          const retract = isEditable && ((canSend && own) || canModerate) ? onRetractMessage : undefined;
          const actions = normalActions || edit || retract;
          return <Fragment key={message.id}>
            {showDay && <div className="project-conversation__day"><time dateTime={date.toISOString()}>{day}</time></div>}
            <article className="project-conversation__message" data-author={message.author.kind} data-own={own || undefined} data-msg-id={message.id} tabIndex={-1}>
              {message.author.kind !== "system" && <AuthorAvatar author={message.author} />}
              <div className="project-conversation__message-body">
                <header className="project-conversation__message-header">
                  <strong>{message.author.name}</strong>
                  {agent && <span className="project-conversation__identity">{authorLabels[message.author.kind]}</span>}
                  {validDate && <time dateTime={date.toISOString()}>{timeFormat.format(date)}</time>}
                  {isEditable && (message.revision ?? 0) > 1 && <small>已编辑</small>}
                  {actions && <ActionMenu label={`操作 ${message.author.name} 的消息`} menuLabel="项目消息操作" resetKey={scope}
                    trigger={<MoreHorizontal size={16} aria-hidden="true" />} triggerClassName="project-conversation__actions-trigger">
                    {({ close }) => <>
                      {normalActions && <button type="button" role="menuitem" className="topbar-actions__item" onClick={() => { close(); selectReply(message.id); }}><Reply size={15} aria-hidden="true" />引用回复</button>}
                      {normalActions && onProposeDecision && message.text.trim() && <button type="button" role="menuitem" className="topbar-actions__item" aria-haspopup="dialog" onClick={() => { close(true); onProposeDecision(message); }}><ListChecks size={15} aria-hidden="true" />提议为项目决定</button>}
                      {normalActions && onCreateTask && <button type="button" role="menuitem" className="topbar-actions__item" aria-haspopup="dialog" onClick={() => { close(true); onCreateTask(message); }}><ArrowUpRight size={15} aria-hidden="true" />从消息创建任务</button>}
                      {edit && <button type="button" role="menuitem" className="topbar-actions__item" aria-haspopup="dialog" onClick={() => { close(true); edit(message); }}><Pencil size={15} aria-hidden="true" />编辑消息</button>}
                      {retract && <button type="button" role="menuitem" className="topbar-actions__item" aria-haspopup="dialog" onClick={() => { close(true); retract(message); }}><Trash2 size={15} aria-hidden="true" />撤回消息</button>}
                    </>}
                  </ActionMenu>}
                </header>
                {message.retracted && <span className="project-conversation__retracted">消息已撤回</span>}
                {!message.retracted && message.replyTo && <button type="button" className="project-conversation__quoted" disabled={!quoted && !onOpenMessage} onClick={() => jumpToMessage(message.replyTo!)}>
                  <Reply size={13} aria-hidden="true" /><span>{quoted ? `${quoted.author.name} · ${messageSummary(quoted)}` : "查看原消息"}</span>
                </button>}
                {!message.retracted && message.text && <div className="project-conversation__text">{agent ? <Markdown config={markdownConfig}>{message.text}</Markdown> : message.text}</div>}
                {!message.retracted && !!message.attachments?.length && <div className="project-conversation__attachments" aria-label="附加文档">
                  {message.attachments.map(file => <button className="project-conversation__file" type="button" key={`${file.id}:${file.version ?? ""}`} disabled={!onOpenAttachment}
                    aria-label={`查看文档 ${file.title}${file.version != null ? ` 版本 ${file.version}` : ""}`} onClick={() => onOpenAttachment?.(file.id)}>
                    <FileText size={17} aria-hidden="true" /><span>{file.title}{file.version != null && <small>版本 {file.version}</small>}</span><span className="project-conversation__file-action">查看文档</span>
                  </button>)}
                </div>}
                {!message.retracted && !!message.references?.length && <div className="project-conversation__references" aria-label="引用来源">
                  {message.references.map(reference => {
                    const open = referenceAction(reference);
                    const title = reference.kind === "message" && history.get(reference.id)?.retracted ? "已撤回消息" : reference.title;
                    return <Button key={`${reference.kind}:${reference.id}`} size="compact" variant="ghost" onClick={open} disabled={!open}>
                      {referenceLabels[reference.kind]} · {title}
                    </Button>;
                  })}
                </div>}
                {message.collaboration && <ProjectCollaboration key={message.collaboration.groupId}
                  messageId={message.id} link={message.collaboration}
                  failure={collaborationFailures?.find(item => item.messageId === message.id)?.error}
                  onRetry={message.retracted || !canSend ? undefined : onRetryCollaboration} />}
              </div>
            </article>
          </Fragment>;
        })}
        {pendingReplies > 0 && <p className="project-conversation__status" role="status">{pendingReplies === 1 ? "正在处理项目回复…" : `${pendingReplies} 条项目回复等待处理…`}</p>}
      </div>
    </div>
    <div className="project-conversation__bottom">
      {readingHistory && latest && <Button className="project-conversation__latest" onClick={scrollToBottom} size="compact"><ArrowDown size={14} aria-hidden="true" />返回最新消息</Button>}
      {error && <div className="project-conversation__issue" role="alert"><span>{error}</span>{onRetry && <Button size="compact" onClick={onRetry}>重新连接</Button>}</div>}
      {sendError && <div className="project-conversation__issue" role="alert">{sendError}</div>}
      {canSend && <form className="project-conversation__composer" ref={composer} onSubmit={event => { event.preventDefault(); void send(); }}
        onBlur={event => { if (!composer.current?.contains(event.relatedTarget)) setFocused(false); }}>
        {options.length > 0 && <div className="project-conversation__suggestions">
          <div className="project-conversation__suggestions-label"><strong>提及项目成员</strong><span>↑ ↓ 选择 · Enter 确认</span></div>
          <div id={menuId} role="listbox" aria-label="提及项目成员" className="project-conversation__suggestions-list">
            {options.map((member, index) => <div key={member.id} id={`${menuId}-${index}`} role="option" aria-selected={index === activeIndex}
              className="project-conversation__suggestion" onMouseDown={event => event.preventDefault()} onMouseEnter={() => setActiveMention(index)} onClick={() => pickMention(member)}>
              <AuthorAvatar author={member} /><span><strong>{member.name}</strong><small>{authorLabels[member.kind]}{memberDetails?.[member.id] && ` · ${memberDetails[member.id]}`}</small></span>
            </div>)}
          </div>
        </div>}
        {replyTo && <div className="project-conversation__reply">
          <Reply size={15} aria-hidden="true" /><span>{replyingTo ? `回复 ${replyingTo.author.name} · ${messageSummary(replyingTo)}` : "回复所选消息"}</span>
          <IconButton label="取消引用回复" onClick={() => selectReply(undefined)}><X size={15} aria-hidden="true" /></IconButton>
        </div>}
        {selectedAttachments.length > 0 && <div className="project-conversation__selected" aria-label="即将发送的资料">
          {selectedAttachments.map(file => <div key={file.id}><Paperclip size={13} aria-hidden="true" /><span>{file.title}</span>{onRemoveAttachment && <IconButton label={`移除附件 ${file.title}`} disabled={pending} onClick={() => onRemoveAttachment(file.id)}><X size={14} aria-hidden="true" /></IconButton>}</div>)}
        </div>}
        <label className="project-conversation__sr" id={composerLabel} htmlFor={`${composerLabel}-field`}>项目消息</label>
        <textarea id={`${composerLabel}-field`} ref={textarea} value={draft} rows={2} maxLength={MAX_MESSAGE_LENGTH} placeholder={collaborationEnabled ? "输入消息，@ 两位或更多专家可发起协作" : "输入消息，或用 @ 提及成员和专家"}
          aria-autocomplete="list" aria-controls={options.length ? menuId : undefined} aria-activedescendant={options.length ? `${menuId}-${activeIndex}` : undefined}
          onChange={event => updateText(event.target.value, event.target.selectionStart)}
          onFocus={event => { setFocused(true); setCaret(event.target.selectionStart); }}
          onSelect={event => { setCaret(event.currentTarget.selectionStart); }}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} onKeyDown={keyDown} />
        <div className="project-conversation__tools">
          {onAddFiles && <IconButton label="添加项目资料" disabled={pending} onClick={onAddFiles}><Paperclip size={17} aria-hidden="true" /></IconButton>}
          {recipients.length > 0 && <IconButton label="提及成员" onClick={insertMention}><AtSign size={17} aria-hidden="true" /></IconButton>}
          <span className="project-conversation__keyhint">{showCollaboration ? "Enter 普通发送" : "Enter 发送 · Shift + Enter 换行"}</span>
          {showCollaboration && <Button type="button" size="compact" disabled={pending}
            title="发送并启动选中的专家协作" onClick={() => void send(true)}>发起协作</Button>}
          <IconButton label="发送项目消息" type="submit" variant="primary" loading={pending} disabled={!draft.trim() && !selectedAttachments.length}><Send size={16} aria-hidden="true" /></IconButton>
        </div>
      </form>}
      {visibilityLabel && <p className="project-conversation__visibility">{visibilityLabel}</p>}
    </div>
  </section>;
}
