/**
 * 消息队列面板 —— 对齐 EchoAgent `echo-chat-ui/message-queue-panel`。
 *
 * agent 流式工作时,用户仍可继续排队 prompt。本面板渲染某会话的队列条目,
 * 支持编辑/删除/上移下移/暂停/恢复/立即发送。流式结束后由 App 自动续发
 * 下一条 active 项(本面板的「立即发送」是手动触发)。
 */
import { InlineButton } from "@/components/Button";
import { Textarea } from "@/components/ui/textarea";
import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, ListOrdered } from "lucide-react";
import { useAppDialog } from "./AppDialog";
import { ReplyQuotes } from "./ReplyQuotes";
import { useMessageQueueStore, type FinishQueueEdit, type QueueItem } from "@/stores/message-queue-store";
import { attachmentBasename } from "@/lib/user-message";
import { QUEUE_RECIPIENT_CHANGED, queueRecipient, queueRecipientUnavailable, recipientMatches } from "@/lib/queue-recipient";
import { modelChoiceLabel, type PresentableModel } from "@/lib/model-presentation";
import { duplicateFileNames } from "@/lib/file-utils";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  XCloseIcon,
  PauseIcon,
  PlayIcon,
} from "@/foundation/components/Icon/icons";

interface QueuePanelProps {
  sessionId: string;
  modelId?: string;
  models?: readonly PresentableModel[];
  hint?: string;
  blockedReason?: string;
  collapsible?: boolean;
  /** agent 正在回复时，「立即发送」使用 Runtime 的原子 sendNow。 */
  streaming?: boolean;
  sendNowPending?: boolean;
  /** A structured Runtime question must be answered before any new turn. */
  awaitingQuestion?: boolean;
  /** 手动发送一条；处理器按 queueItemId 认领，面板不自行删除。 */
  onSendNow?: (
    text: string,
    attachments?: string[],
    queueItemId?: string,
  ) => boolean | void | Promise<boolean | void>;
  onSendConversationEdit?: (id: string) => boolean | Promise<boolean>;
}

function isConversationEdit(item: QueueItem): boolean {
  return Boolean(item.editTarget || item.pendingConversationEdit);
}

const recipientUnavailable = "暂时无法确认接收方，请检查模型和授权。";

// A recipient change can pause a whole batch. Show its destination once, even
// after the first row (which carries the pause reason) has been removed.
function recipientReviewHint(queue: QueueItem[], sessionId: string, modelId?: string, models?: readonly PresentableModel[]) {
  const paused = queue.filter(item => item.status === "paused" && !isConversationEdit(item));
  if (!paused.length) return;
  const current = queueRecipient(sessionId);
  if (!current && queueRecipientUnavailable(sessionId)) return recipientUnavailable;
  const affected = paused.filter(({ recipient, sendError }) => {
    if (sendError === QUEUE_RECIPIENT_CHANGED) return true;
    // recipientMatches revokes stale bindings. Rendering must only read them.
    return current && (!recipient || recipient.modelId !== current.modelId
      || recipient.authority !== current.authority || recipient.boundary !== current.boundary);
  });
  if (!affected.length) return;
  const model = models?.find(entry => entry.id === modelId);
  if (!model || (current && current.modelId !== modelId)) return recipientUnavailable;
  const attachments = affected.some(item => item.attachments?.length);
  return `接收方有变化，请核对「${modelChoiceLabel(model, models)}」${attachments ? "和附件" : ""}后恢复。`;
}

export function QueuePanel({
  sessionId,
  modelId,
  models,
  hint,
  blockedReason,
  collapsible = false,
  streaming = false,
  sendNowPending = false,
  awaitingQuestion = false,
  onSendNow,
  onSendConversationEdit,
}: QueuePanelProps) {
  const queue = useMessageQueueStore((s) => s.queues[sessionId] ?? []);
  const remove = useMessageQueueStore((s) => s.remove);
  const reorder = useMessageQueueStore((s) => s.reorder);
  const setStatus = useMessageQueueStore((s) => s.setStatus);
  const update = useMessageQueueStore((s) => s.update);
  const beginEdit = useMessageQueueStore((s) => s.beginEdit);
  const { requestConfirmation, dialog } = useAppDialog(sessionId);
  const [sendingBySession, setSendingBySession] = useState<Record<string, string>>({});
  const sendingId = sendingBySession[sessionId] ?? null;
  const bodyId = useId();
  const [openScope, setOpenScope] = useState<string | null>(null);
  const expanded = !collapsible || openScope === sessionId;
  // Accepted prompts are tracked for completion/recovery, not counted as
  // waiting messages. Keep original indices when moving visible neighbours.
  const waiting = queue.map((item, index) => ({ item, index })).filter(({ item }) => item.status !== "accepted");
  const [saveError, setSaveError] = useState<{ sessionId: string; message: string } | null>(null);
  const mutate = (action: () => boolean) => {
    const saved = action();
    setSaveError(saved ? null : { sessionId, message: "队列修改未能保存，已保留原有消息和当前输入。请检查本机存储空间后重试。" });
    return saved;
  };

  if (waiting.length === 0) {
    if (openScope === sessionId) setOpenScope(null);
    return null;
  }

  const paused = waiting.every(({ item }) => item.status === "paused");
  const recipientHint = recipientReviewHint(queue, sessionId, modelId, models);
  const needsReview = !!recipientHint || waiting.some(({ item }) => item.recovery || isConversationEdit(item));
  const onlyConversationEdits = waiting.every(({ item }) => isConversationEdit(item));
  const immediateSendHintId = streaming && !paused ? `${bodyId}-send-now` : undefined;
  return (
    <section className={collapsible ? "queue-disclosure" : undefined}>
      {collapsible && <InlineButton type="button" className="queue-disclosure__trigger"
        aria-expanded={expanded} aria-controls={bodyId}
        onClick={() => setOpenScope(expanded ? null : sessionId)}>
        <ListOrdered size={15} aria-hidden="true" />
        <span>待发送 {waiting.length} 条</span>
        {needsReview ? <span className="queue-disclosure__attention">待检查</span> : paused && <span>已暂停</span>}
        <ChevronDown size={14} aria-hidden="true" />
      </InlineButton>}
      {dialog}
      {saveError?.sessionId === sessionId && <p role="alert" className="queue-panel__error">{saveError.message}</p>}
      <div id={bodyId} className="queue-panel" role="list" aria-label="待发送队列" hidden={!expanded}>
        <div className="queue-panel__head">
          {!collapsible && <span className="queue-panel__title">待发送队列({waiting.length})</span>}
          <span className="queue-panel__hint" role={recipientHint ? "status" : undefined}>{recipientHint ?? hint ?? (onlyConversationEdits
            ? "编辑稿需要逐条发送"
            : paused
            ? "队列已暂停，恢复条目后可发送"
            : streaming ? "当前任务完成后按顺序发送"
            : "选择一条消息发送，其他未暂停的消息将按顺序接续")}</span>
          {immediateSendHintId && <span id={immediateSendHintId} className="queue-panel__hint queue-panel__hint--interrupt">
            立即发送会中断当前执行，已有结果保留
          </span>}
        </div>
        {waiting.some(({ item }) => !isConversationEdit(item) && item.recovery && item.recovery !== "failed") && <p role="status" className="queue-panel__hint">部分消息已暂停。请检查任务记录后逐条恢复。</p>}
        {waiting.some(({ item }) => item.editTarget && (item.recovery === "uncertain" || item.recovery === "failed")) && <p role="status" className="queue-panel__hint">请核对对话中的执行记录，再从对应的消息重新编辑。</p>}
        {waiting.map(({ item, index }, idx) => {
          const conversationEdit = isConversationEdit(item);
          return <QueueRow
            key={`${sessionId}:${item.id}`}
            item={item}
            conversationEdit={conversationEdit}
            sendingEdit={conversationEdit && sendingId === item.id}
            index={idx}
            total={waiting.length}
            onRemove={() => mutate(() => remove(sessionId, item.id))}
            onUp={() => mutate(() => reorder(sessionId, index, waiting[idx - 1]?.index ?? index))}
            onDown={() => mutate(() => reorder(sessionId, index, waiting[idx + 1]?.index ?? index))}
            onTogglePause={() => {
              const target = queueRecipient(sessionId);
              const toggle = () => {
                if (item.status === "paused" && (queueRecipientUnavailable(sessionId)
                  || (target && (!recipientMatches(sessionId, target) || (modelId && target.modelId !== modelId))))) {
                  if (recipientHint !== recipientUnavailable) setSaveError({ sessionId, message: recipientUnavailable });
                  return;
                }
                mutate(() => setStatus(sessionId, item.id, item.status === "paused" ? "queued" : "paused"));
              };
              if (item.recovery === "uncertain" || item.recovery === "failed") {
                requestConfirmation({ title: "重新发送这条消息？", description: item.recovery === "failed"
                  ? "上次执行失败，部分操作可能已完成。请先检查任务记录，避免重复执行。"
                  : "上次执行结果未知。请先检查任务记录，避免重复执行。", confirmLabel: "重新发送", action: async () => toggle() });
              } else toggle();
            }}
            onCommitEdit={(text) => mutate(() => update(sessionId, item.id, text))}
            onBeginEdit={() => beginEdit(sessionId, item.id)}
            sendDescriptionId={conversationEdit ? undefined : immediateSendHintId}
            sendLabel={
              sendingId === item.id
                ? "发送中"
                : streaming && !conversationEdit ? "立即发送" : "发送"
            }
            sendTitle={
              awaitingQuestion && blockedReason ? blockedReason : conversationEdit
                ? "发送"
                : streaming
                ? "中断当前回复并立即发送这条"
                : "立即发送"
            }
            sendDisabled={
              sendingId !== null
              || sendNowPending
              || awaitingQuestion
              || (conversationEdit
                ? streaming || !onSendConversationEdit || item.recovery === "uncertain" || item.recovery === "failed"
                : item.status === "paused" || !onSendNow)
            }
            onSendNow={async () => {
              if (sendingId !== null) return;
              setSendingBySession((current) => ({ ...current, [sessionId]: item.id }));
              try {
                if (conversationEdit) await onSendConversationEdit?.(item.id);
                else await onSendNow?.(item.text, item.attachments ?? [], item.id);
              } catch {
                // Sending failed: retain the item so the user can retry or edit it.
              } finally {
                setSendingBySession((current) => {
                  if (current[sessionId] !== item.id) return current;
                  const next = { ...current };
                  delete next[sessionId];
                  return next;
                });
              }
            }}
          />;
        })}
      </div>
    </section>
  );
}

interface QueueRowProps {
  item: QueueItem;
  conversationEdit: boolean;
  sendingEdit: boolean;
  index: number;
  total: number;
  onRemove: () => boolean;
  onUp: () => void;
  onDown: () => void;
  onTogglePause: () => void;
  onCommitEdit: (text: string) => boolean;
  onBeginEdit: () => FinishQueueEdit | undefined;
  onSendNow: () => void | Promise<void>;
  sendLabel: string;
  sendTitle: string;
  sendDescriptionId?: string;
  sendDisabled: boolean;
}

function QueueRow({
  item,
  conversationEdit,
  sendingEdit,
  index,
  total,
  onRemove,
  onUp,
  onDown,
  onTogglePause,
  onCommitEdit,
  onBeginEdit,
  onSendNow,
  sendLabel,
  sendTitle,
  sendDescriptionId,
  sendDisabled,
}: QueueRowProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.text);
  const finish = useRef<FinishQueueEdit>();
  const dirty = useRef(false);
  const paused = item.status === "paused";
  const sendError = paused && !conversationEdit && item.sendError === QUEUE_RECIPIENT_CHANGED ? undefined : item.sendError;
  const sending = item.status === "sending" || sendingEdit;
  const duplicates = item.attachments && duplicateFileNames(item.attachments.map(attachmentBasename));

  useEffect(() => () => finish.current?.(dirty.current), []);

  const closeEdit = () => {
    finish.current?.();
    finish.current = undefined;
    setEditing(false);
  };

  const commit = () => {
    if (!finish.current) return;
    const t = draft.trim();
    const saved = t || item.attachments?.length || item.replyQuotes?.length ? onCommitEdit(t) : onRemove();
    if (saved) closeEdit();
  };

  return (
    <div
      className={
        "queue-row"
        + (paused ? " queue-row--paused" : "")
        + (sending ? " queue-row--sending" : "")
      }
      role="listitem"
    >
      <span className="queue-row__index">{index + 1}</span>
      {editing && !sending ? (
        <Textarea embedded
          className="queue-row__edit"
          value={draft}
          autoFocus
          onChange={(e) => {
            dirty.current = e.target.value !== item.text;
            setDraft(e.target.value);
          }}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              commit();
            } else if (e.key === "Escape") {
              setDraft(item.text);
              closeEdit();
            }
          }}
        />
      ) : (
        <span className="queue-row__content">
          <InlineButton
            type="button"
            className="queue-row__text"
            title={sending ? "发送中" : "点击编辑"}
            aria-label={`编辑消息：${item.text || (item.replyQuotes?.length ? "仅引用消息" : "仅附件消息")}`}
            disabled={sending}
            onClick={() => {
              if (sending) return;
              const release = onBeginEdit();
              if (!release) return;
              finish.current = release;
              dirty.current = false;
              setDraft(item.text);
              setEditing(true);
            }}
          >
            {item.text || (item.replyQuotes?.length ? "仅引用消息" : "仅附件消息")}
          </InlineButton>
          {item.replyQuotes?.length ? <ReplyQuotes quotes={item.replyQuotes} /> : null}
          {item.documentEdit && <span className="queue-row__attachment">文档：{item.documentEdit.title}</span>}
          {conversationEdit && <span className="queue-row__attachment">{item.pendingConversationEdit ? "接续对话的编辑稿" : "编辑历史消息"}</span>}
          {item.recovery === "uncertain" && <span className="queue-panel__hint">发送结果待确认</span>}
          {item.recovery === "failed" && !sendError && <span className="queue-panel__hint">执行失败，等待确认</span>}
          {sendError && <span className="queue-panel__hint" role="status">{sendError}</span>}
          {(item.attachments?.length ?? 0) > 0 && (
            <span className="queue-row__attachments" aria-label="队列附件">
              {item.attachments!.map(path => {
                const name = attachmentBasename(path);
                return <span key={path} className="queue-row__attachment"
                  data-tip={duplicates?.has(name) ? path : undefined} data-tip-overflow={name}>
                  📎 {name}
                </span>;
              })}
            </span>
          )}
        </span>
      )}
      <span className="queue-row__actions">
        <InlineButton
          type="button"
          className="queue-row__btn"
          onClick={onUp}
          disabled={sending || index === 0}
          title="上移"
          aria-label="上移"
        >
          <ChevronLeftIcon size="sm" />
        </InlineButton>
        <InlineButton
          type="button"
          className="queue-row__btn"
          onClick={onDown}
          disabled={sending || index === total - 1}
          title="下移"
          aria-label="下移"
        >
          <ChevronRightIcon size="sm" />
        </InlineButton>
        {!conversationEdit && <InlineButton
          type="button"
          className="queue-row__btn"
          onClick={onTogglePause}
          disabled={sending}
          title={sending ? "发送中" : paused ? "恢复" : "暂停"}
          aria-label={sending ? "发送中" : paused ? "恢复" : "暂停"}
          aria-pressed={paused}
        >
          {paused ? <PlayIcon size="sm" /> : <PauseIcon size="sm" />}
        </InlineButton>}
        <InlineButton
          type="button"
          className="queue-row__btn queue-row__btn--send"
          onClick={onSendNow}
          disabled={sending || sendDisabled || editing}
          title={sendTitle}
          aria-label={sendTitle}
          aria-describedby={sendDescriptionId}
        >
          {sending ? "发送中" : sendLabel}
        </InlineButton>
        <InlineButton
          type="button"
          className="queue-row__btn"
          onClick={onRemove}
          disabled={sending}
          title="删除"
          aria-label="删除"
        >
          <XCloseIcon size="sm" />
        </InlineButton>
      </span>
    </div>
  );
}
