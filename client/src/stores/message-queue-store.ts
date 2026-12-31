import type { DocumentEditContext } from "@/lib/document-workspace";
import type { ConversationEditTarget } from "@/lib/message-retry";
import { isFailedTurn } from "@/lib/turn-status";
import { isReplyQuote, type ReplyQuote } from "@/lib/user-message";
/**
 * 消息队列 store —— 对齐 EchoAgent `session:enqueueMessage/getMessageQueue/...`。
 *
 * agent 工作时仍可继续排队多条 prompt:编辑/重排/暂停/恢复/取消/立即发送。
 * 每条队列为「按会话隔离」的有序列表;完成一轮对话后由调用方(App)取下一条
 * active(非 paused)项继续 `agentSend`,实现「回完一条自动发下一条」。
 *
 * 持久化待发送内容；重启后暂停恢复，发送结果不确定的行需用户检查记录。
 */
import { create } from "zustand";
import { readDurable, writeDurable } from "@/lib/durable-ui-state";
import { isRetiredQueueRow } from "@/lib/legacy-workspace";
import { queueRecipient, queueRecipientUnavailable, recipientMatches, QUEUE_RECIPIENT_CHANGED, type QueueRecipient } from "@/lib/queue-recipient";

export type QueueItemStatus = "queued" | "paused" | "sending" | "accepted";
type EditableQueueItemStatus = "queued" | "paused";
export type SendingSettlement = "consume" | "retry";
export type FinishQueueEdit = (abandoned?: boolean) => void;

/** Accepted prompts remain internally owned until completion, but are no longer pending sends. */
export function isQueueItemInFlight(item: QueueItem): boolean {
  return item.status === "sending" || item.status === "accepted";
}

export interface QueueTerminalPolicy {
  /** How the owned queue item is settled after a terminal event. */
  settlement: SendingSettlement;
  /** Whether this terminal event may advance the queue. */
  autoAdvance: boolean;
  /** Whether the conversation should be presented as failed. */
  failed: boolean;
}

export interface PendingConversationEdit extends ConversationEditTarget {
  requestId: string;
}

export interface QueueItem {
  recipient?: QueueRecipient;
  /** 稳定 id(用于 React key 与操作寻址)。 */
  id: string;
  /** 排队的 prompt 文本。 */
  text: string;
  /** Local paths that must travel with this queued prompt. */
  attachments?: string[];
  replyQuotes?: ReplyQuote[];
  documentEdit?: DocumentEditContext;
  pendingConversationEdit?: PendingConversationEdit;
  editTarget?: ConversationEditTarget;
  status: QueueItemStatus;
  recovery?: "queued" | "uncertain" | "failed";
  sendError?: string;
  /** Prompt correlation id while this exact row is owned by an Agent turn. */
  promptId?: string;
  /** 入队时间戳(ms)。 */
  createdAt: number;
}

/** sessionId → 有序队列。 */
type QueueMap = Record<string, QueueItem[]>;
type StoredQueueMap = Record<string, Array<QueueItem & { coding?: unknown }>>;
export type UnsentDraft = Pick<QueueItem, "text" | "attachments" | "replyQuotes" | "editTarget" | "documentEdit">;
export type WithdrawnDraft = { draft: UnsentDraft; prior?: { row: QueueItem; index: number } };

interface QueueState {
  queues: QueueMap;
  /** Keep rejected input editable in memory even when the outbox cannot be saved. */
  restoreUnsent: (sessionId: string, draft: UnsentDraft, prior?: WithdrawnDraft["prior"]) => string;
  /** 入队一条(追加到末尾,默认 queued)。返回新 item 的 id。 */
  enqueue: (sessionId: string, text: string, attachments?: string[], documentEdit?: DocumentEditContext, status?: EditableQueueItemStatus,
    pendingConversationEdit?: PendingConversationEdit, editTarget?: ConversationEditTarget, replyQuotes?: ReplyQuote[]) => string;
  /** Pin a paused row before any asynchronous permission or workspace checks. */
  prepareRetry: (sessionId: string, id: string) => QueueRecipient | undefined;
  /** 编辑某条文本。 */
  update: (sessionId: string, id: string, text: string, attachments?: string[]) => boolean;
  /** Keep an open inline editor on the renderer side of the admission boundary. */
  beginEdit: (sessionId: string, id: string) => FinishQueueEdit | undefined;
  pauseAutomaticAdvanceForEdit: (sessionId: string) => boolean;
  /** 删除某条。 */
  remove: (sessionId: string, id: string) => boolean;
  /** Move an undispatched edit to its newly created conversation in one write. */
  moveConversationEdit: (from: string, to: string, id: string) => boolean;
  /** 移动某条到新位置(0-based)。越界则 clamp。 */
  reorder: (sessionId: string, from: number, to: number) => boolean;
  /** 暂停 / 恢复。 */
  setStatus: (sessionId: string, id: string, status: EditableQueueItemStatus) => boolean;
  /** Hold waiting follow-ups after the user stops or the active turn fails. */
  pauseQueued: (sessionId: string, message?: string) => void;
  /** Atomically reserve the first queued item so completion events cannot
   *  dispatch the same long-running request twice. */
  claimNext: (sessionId: string, promptId?: string) => QueueItem | null;
  /** Atomically reserve a specific row selected by the user. */
  claimById: (sessionId: string, id: string, promptId: string, status?: EditableQueueItemStatus) => QueueItem | null;
  /** Native admission, scoped by both session and prompt; never inferred from an optimistic bubble. */
  acknowledgePrompt: (sessionId: string, promptId: string) => void;
  /** Settle the exact row owned by a terminal Agent event. Consumed items
   *  leave the queue; admitted failures remain paused for explicit recovery. */
  settleSending: (
    sessionId: string,
    settlement: SendingSettlement,
    promptId?: string,
  ) => QueueItem | null;
  /** Preserve one uncertain dispatch for explicit review, without affecting other tasks. */
  holdSending: (sessionId: string, promptId: string, uncertain?: boolean, message?: string) => void;
  /** Pause all process-owned in-flight rows for review after reconnecting. */
  retryAllSending: () => void;
  /** 清空某会话的整个队列。 */
  clear: (sessionId: string) => void;
  /** 读取某会话的队列(只读视图)。 */
  getQueue: (sessionId: string) => QueueItem[];
}

const newId = () =>
  `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

/** 安全读写:返回队列的可变副本,缺省为空数组。 */
function queueOf(map: QueueMap, sessionId: string): QueueItem[] {
  return map[sessionId] ?? [];
}

type QueueEditor = { pausesSession: boolean };
const openEditors = new Map<string, Map<string, QueueEditor>>();
const QUEUE_EDITING_PAUSE_MESSAGE = "队列消息正在编辑。请保存或取消编辑，再按顺序恢复发送。";

function nextQueuedIndex(queue: QueueItem[]): number {
  return queue.findIndex((item) => item.status === "queued" && !item.pendingConversationEdit && !item.editTarget);
}

function editBlocksClaim(sessionId: string, id: string): boolean {
  const editors = openEditors.get(sessionId);
  return !!editors && (editors.has(id) || [...editors.values()].some((editor) => editor.pausesSession));
}

const OUTBOX_KEY = "echoagent.outbox.v1";
const validEditTarget = (target: ConversationEditTarget) => Boolean(target
  && typeof target.sourcePromptId === "string" && target.sourcePromptId.length > 0
  && Number.isSafeInteger(target.targetPromptIndex) && target.targetPromptIndex >= 0 && target.targetPromptIndex <= 0xffffffff);

function validQueues(value: unknown): value is StoredQueueMap {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.entries(value).every(([sessionId, items]) => Array.isArray(items) && items.every((item) =>
      isRetiredQueueRow(sessionId, item) || (item && typeof item.id === "string" && typeof item.text === "string"
      && ["queued", "paused", "sending", "accepted"].includes(item.status) && Number.isFinite(item.createdAt)
      && (item.promptId === undefined || typeof item.promptId === "string")
      && (item.replyQuotes === undefined || (Array.isArray(item.replyQuotes)
        && item.replyQuotes.every(isReplyQuote)))
      && (item.pendingConversationEdit === undefined || (item.pendingConversationEdit && item.status === "paused" && !item.documentEdit
        && typeof item.pendingConversationEdit.requestId === "string" && item.pendingConversationEdit.requestId.length > 0
        && typeof item.pendingConversationEdit.sourcePromptId === "string" && item.pendingConversationEdit.sourcePromptId.length > 0
        && Number.isSafeInteger(item.pendingConversationEdit.targetPromptIndex) && item.pendingConversationEdit.targetPromptIndex >= 0))
      && (item.editTarget === undefined || (item.status !== "queued" && !item.pendingConversationEdit
        && !item.documentEdit && validEditTarget(item.editTarget)))
      && (item.documentEdit === undefined || (item.documentEdit
        && item.documentEdit.sessionId === sessionId
        && typeof item.documentEdit.path === "string" && item.documentEdit.path.length > 0
        && typeof item.documentEdit.title === "string"
        && Number.isSafeInteger(item.documentEdit.revision) && item.documentEdit.revision > 0
        && typeof item.documentEdit.selectedText === "string"))
      && (item.attachments === undefined || (Array.isArray(item.attachments) && item.attachments.every((p: unknown) => typeof p === "string"))))));
}
const archivedQueues = new Map<string, StoredQueueMap[string]>();

function restoredQueues(): QueueMap {
  const stored = readDurable<StoredQueueMap>(OUTBOX_KEY, {}, validQueues);
  return Object.fromEntries(Object.entries(stored).flatMap(([id, items]) => {
    const retired = items.filter(item => isRetiredQueueRow(id, item));
    if (retired.length) archivedQueues.set(id, retired);
    const active = items.filter(item => !retired.includes(item));
    if (!active.length) return [];
    return [[id, active.map(item => ({
      ...item, status: "paused" as const,
      recovery: item.recovery ?? (isQueueItemInFlight(item) ? "uncertain" as const : "queued" as const),
    }))]];
  }));
}

function persistQueues(active: QueueMap): boolean {
  // Keep the original archive in the same atomic snapshot as the active outbox.
  // A restore never promotes an archived row into an executable queue.
  const snapshot: StoredQueueMap = { ...active };
  for (const [id, items] of archivedQueues) {
    snapshot[id] = [...items, ...(active[id] ?? [])];
  }
  return writeDurable(OUTBOX_KEY, snapshot);
}

/** User edits are acknowledged only once the restart snapshot is saved. */
function commitQueues(queues: QueueMap, set: (state: { queues: QueueMap }) => void): boolean {
  if (!persistQueues(queues)) return false;
  set({ queues });
  return true;
}

export const useMessageQueueStore = create<QueueState>((set, get) => ({
  queues: restoredQueues(),
  restoreUnsent: (sessionId, draft, prior) => {
    const rows = [...queueOf(get().queues, sessionId)];
    const original = prior?.row ?? { ...draft, id: newId(), createdAt: Date.now() };
    if (rows.some(row => row.id === original.id)) return original.id;
    rows.splice(Math.max(0, prior?.index ?? 0), 0, {
      ...original, status: "paused", promptId: undefined, recovery: undefined, sendError: undefined,
    });
    set({ queues: { ...get().queues, [sessionId]: rows } });
    return original.id;
  },
  beginEdit: (sessionId, id) => {
    const item = queueOf(get().queues, sessionId).find((row) => row.id === id);
    if (!item || isQueueItemInFlight(item)) return;
    const editors = openEditors.get(sessionId) ?? new Map<string, QueueEditor>();
    if (editors.has(id)) return;
    const owner = { pausesSession: false };
    editors.set(id, owner);
    openEditors.set(sessionId, editors);
    return (abandoned = false) => {
      if (editors.get(id) !== owner) return;
      if (abandoned && queueOf(get().queues, sessionId).some((row) => row.id === id
        && (row.status === "queued" || owner.pausesSession))) {
        get().pauseQueued(sessionId, QUEUE_EDITING_PAUSE_MESSAGE);
      }
      editors.delete(id);
      if (editors.size === 0 && openEditors.get(sessionId) === editors) openEditors.delete(sessionId);
    };
  },
  pauseAutomaticAdvanceForEdit: (sessionId) => {
    const queue = queueOf(get().queues, sessionId);
    const index = nextQueuedIndex(queue);
    if (index === -1 || !editBlocksClaim(sessionId, queue[index].id)) return false;
    const editor = openEditors.get(sessionId)?.get(queue[index].id);
    // Once this editor pauses continuation, restoring a later row alone cannot bypass it.
    if (editor) editor.pausesSession = true;
    get().pauseQueued(sessionId, QUEUE_EDITING_PAUSE_MESSAGE);
    return true;
  },
  prepareRetry: (sessionId, id) => {
    const { queues } = get();
    const rows = queueOf(queues, sessionId);
    const row = rows.find(item => item.id === id);
    if (!row || row.status !== "paused" || row.recovery || row.editTarget || row.pendingConversationEdit) return;
    const recipient = queueRecipient(sessionId);
    if (!recipient) return;
    if (commitQueues({ ...queues, [sessionId]: rows.map(item => item === row ? { ...item, recipient } : item) }, set)) {
      return recipient;
    }
  },
  enqueue: (sessionId, text, attachments = [], documentEdit, status = "queued", pendingConversationEdit, editTarget, replyQuotes) => {
    if (sessionId.startsWith("coding:")) throw new Error("旧版队列已归档");
    if (documentEdit && documentEdit.sessionId !== sessionId) throw new Error("文档修改上下文与任务不一致");
    if (pendingConversationEdit && (documentEdit || status !== "paused")) throw new Error("新对话编辑稿需要先完成转入");
    if (editTarget && (documentEdit || pendingConversationEdit || status !== "paused" || !validEditTarget(editTarget))) {
      throw new Error("无法确认要编辑的历史消息");
    }
    const id = newId();
    const recipient = queueRecipient(sessionId);
    const changed = status === "queued" && !recipient && queueRecipientUnavailable(sessionId);
    const item: QueueItem = {
      id,
      text,
      ...(recipient ? { recipient } : {}),
      attachments: [...new Set(attachments)],
      ...(replyQuotes?.length ? { replyQuotes: [...replyQuotes] } : {}),
      ...(documentEdit ? {documentEdit} : {}),
      ...(pendingConversationEdit ? {pendingConversationEdit} : {}),
      ...(editTarget ? { editTarget } : {}),
      status: changed ? "paused" : status,
      ...(changed ? { sendError: QUEUE_RECIPIENT_CHANGED } : {}),
      createdAt: Date.now(),
    };
    const queues = { ...get().queues, [sessionId]: [...queueOf(get().queues, sessionId), item] };
    if (!persistQueues(queues)) throw new Error("队列未能保存，请保留输入并检查本机存储空间");
    set({ queues });
    return id;
  },
  update: (sessionId, id, text, attachments) => {
    const { queues } = get();
    const q = queueOf(queues, sessionId);
    if (!q.some((it) => it.id === id)) return true;
    if (q.some(it => it.id === id && isQueueItemInFlight(it))) return false;
    return commitQueues({ ...queues, [sessionId]: q.map((it) => it.id === id
      ? { ...it, text, ...(attachments ? { attachments: [...new Set(attachments)] } : {}) } : it) }, set);
  },
  remove: (sessionId, id) => {
    const q = queueOf(get().queues, sessionId);
    if (!q.some((it) => it.id === id)) return true;
    if (q.some(it => it.id === id && isQueueItemInFlight(it))) return false;
    const next = q.filter((it) => it.id !== id);
    const queues = { ...get().queues };
    if (next.length === 0) delete queues[sessionId];
    else queues[sessionId] = next;
    return commitQueues(queues, set);
  },
  moveConversationEdit: (from, to, id) => {
    const { queues } = get();
    const original = queueOf(queues, from);
    const target = queueOf(queues, to);
    const item = original.find(row => row.id === id);
    if (from === to || target.some(row => row.id === id) || item?.pendingConversationEdit?.requestId !== to
      || item.status !== "paused" || item.recovery === "uncertain" || item.recovery === "failed") return false;
    const next = { ...queues, [from]: original.filter(row => row.id !== id),
      [to]: [...target, { ...item, pendingConversationEdit: undefined, recovery: undefined }] };
    if (!next[from].length) delete next[from];
    return commitQueues(next, set);
  },
  reorder: (sessionId, from, to) => {
    const { queues } = get();
    const q = queueOf(queues, sessionId);
    if (from < 0 || from >= q.length || q.length === 0) return true;
    if (isQueueItemInFlight(q[from])) return false;
    const clampedTo = Math.max(0, Math.min(to, q.length - 1));
    if (from === clampedTo) return true;
    const next = [...q];
    const [moved] = next.splice(from, 1);
    next.splice(clampedTo, 0, moved);
    return commitQueues({ ...queues, [sessionId]: next }, set);
  },
  setStatus: (sessionId, id, status) => {
    const { queues } = get();
    const q = queueOf(queues, sessionId);
    if (!q.some((it) => it.id === id)) return true;
    if (q.some(it => it.id === id && (isQueueItemInFlight(it) || it.pendingConversationEdit || it.editTarget))) return false;
    const recipient = status === "queued" ? queueRecipient(sessionId) : undefined;
    if (status === "queued" && queueRecipientUnavailable(sessionId)) return false;
    return commitQueues({ ...queues, [sessionId]: q.map((it) => it.id === id
      ? { ...it, status, ...(recipient && it.status === "paused" ? { recipient } : {}),
        promptId: undefined, recovery: undefined, sendError: undefined } : it) }, set);
  },
  claimNext: (sessionId, promptId) => {
    let claimed: QueueItem | null = null;
    set((s) => {
      const q = queueOf(s.queues, sessionId);
      const idx = nextQueuedIndex(q);
      if (idx === -1 || editBlocksClaim(sessionId, q[idx].id)) return s;
      const next = [...q];
      claimed = { ...next[idx], status: "sending", ...(promptId ? { promptId } : {}) };
      next[idx] = claimed;
      if (!persistQueues({ ...s.queues, [sessionId]: next })) { claimed = null; return s; }
      return { queues: { ...s.queues, [sessionId]: next } };
    });
    return claimed;
  },
  claimById: (sessionId, id, promptId, status = "queued") => {
    let claimed: QueueItem | null = null;
    set((s) => {
      const q = queueOf(s.queues, sessionId);
      const idx = q.findIndex((it) => it.id === id && it.status === status && !it.pendingConversationEdit
        && (!it.editTarget || it.recovery !== "uncertain" && it.recovery !== "failed"));
      if (idx === -1 || editBlocksClaim(sessionId, q[idx].id)) return s;
      const next = [...q];
      claimed = { ...next[idx], status: "sending", promptId };
      next[idx] = claimed;
      if (!persistQueues({ ...s.queues, [sessionId]: next })) { claimed = null; return s; }
      return { queues: { ...s.queues, [sessionId]: next } };
    });
    return claimed;
  },
  pauseQueued: (sessionId, message) => set(state => {
    const queue = queueOf(state.queues, sessionId);
    const firstQueued = queue.findIndex(item => item.status === "queued");
    if (firstQueued === -1) return state;
    return { queues: { ...state.queues, [sessionId]: queue.map((item, index) => item.status === "queued"
      ? { ...item, status: "paused" as const, ...(message && index === firstQueued ? { sendError: message } : {}) } : item) } };
  }),
  acknowledgePrompt: (sessionId, promptId) => {
    if (!sessionId || !promptId) return;
    set(state => {
      let changed = false;
      const queues = { ...state.queues };
      for (const [key, items] of Object.entries(queues)) {
        if (key !== sessionId
          || !items.some(item => item.status === "sending" && item.promptId === promptId)) continue;
        queues[key] = items.map(item => item.status === "sending" && item.promptId === promptId
          ? { ...item, status: "accepted" as const } : item);
        changed = true;
      }
      // Native acceptance cannot be rolled back by a disk error. The subscriber
      // persists this state; an older `sending` snapshot still recovers paused.
      return changed ? { queues } : state;
    });
  },
  settleSending: (sessionId, settlement, promptId) => {
    let settled: QueueItem | null = null;
    set((s) => {
      const q = queueOf(s.queues, sessionId);
      const idx = q.findIndex((it) => (
        (isQueueItemInFlight(it) || ((it.recovery === "uncertain" || it.recovery === "failed") && !!promptId)) && (!promptId || it.promptId === promptId)
      ));
      if (idx === -1) return s;
      settled = q[idx];
      const next = settlement === "retry"
        ? q.map((it, itemIndex) => itemIndex === idx
          ? it.status === "accepted" || it.recovery === "uncertain" || it.recovery === "failed"
            ? { ...it, status: "paused" as const, recovery: "failed" as const,
              sendError: "执行失败，等待确认" }
            : { ...it, status: it.editTarget ? "paused" as const : "queued" as const,
              promptId: undefined, recovery: undefined, sendError: undefined }
          : it)
        : q.filter((_, itemIndex) => itemIndex !== idx);
      const queues = { ...s.queues };
      if (next.length === 0) delete queues[sessionId];
      else queues[sessionId] = next;
      return { queues };
    });
    return settled;
  },
  holdSending: (sessionId, promptId, uncertain = true, message) => set(state => {
    const queue = queueOf(state.queues, sessionId);
    if (!queue.some(item => isQueueItemInFlight(item) && item.promptId === promptId)) return state;
    const next = queue.map(item => {
      if (!isQueueItemInFlight(item) || item.promptId !== promptId) return item;
      const needsReview = uncertain || item.status === "accepted";
      return { ...item, status: "paused" as const, recovery: needsReview ? "uncertain" as const : undefined,
        promptId: needsReview ? promptId : undefined, sendError: message };
    });
    const queues = {...state.queues, [sessionId]:next};
    persistQueues(queues);
    return {queues};
  }),
  retryAllSending: () =>
    set((state) => {
      let changed = false;
      const queues = Object.fromEntries(
        Object.entries(state.queues).map(([sessionId, items]) => [
          sessionId,
          items.map((item) => {
            if (!isQueueItemInFlight(item)) return item;
            changed = true;
            return { ...item, status: "paused" as const, recovery: "uncertain" as const };
          }),
        ]),
      );
      return changed ? { queues } : state;
    }),
  clear: (sessionId) =>
    set((s) => {
      if (!(sessionId in s.queues)) return s;
      const queues = { ...s.queues };
      delete queues[sessionId];
      return { queues };
    }),
  getQueue: (sessionId) => queueOf(get().queues, sessionId),
}));

/** 是否存在任意 active(非 paused)项 —— App 判定「回完一条是否自动续发」。 */
useMessageQueueStore.subscribe((state, previous) => {
  if (state.queues !== previous.queues) persistQueues(state.queues);
});

export function hasActiveItems(q: QueueItem[]): boolean {
  return q.some((it) => it.status === "queued");
}

export function pauseChangedQueueRecipients() {
  const queue = useMessageQueueStore.getState();
  for (const [id, rows] of Object.entries(queue.queues)) {
    for (const row of rows) {
      // A failed Send Now remains paused until preparation succeeds. Revoke
      // its captured recipient even when the user switches back before then.
      if (row.status === "paused" && row.recipient) recipientMatches(id, row.recipient);
      if ((row.status === "queued" || row.status === "sending") && !recipientMatches(id, row.recipient)) {
        queue.pauseQueued(id, QUEUE_RECIPIENT_CHANGED);
      }
    }
  }
}

/** Durable terminal updates can arrive before the public completion callback.
 * Release exact ownership on either rail; only App's once-only public handler
 * advances the queue. An old prompt must not pause a newer turn's follow-ups. */
export function settleQueuedPrompt(completion: {
  sessionId: string; promptId: string; stopReason: string; cancellationCategory?: string; pauseWaiting?: boolean;
}): void {
  if (!completion.sessionId || !completion.promptId || !completion.stopReason) return;
  const store = useMessageQueueStore.getState();
  const policy = queueTerminalPolicy(completion.stopReason, completion.cancellationCategory);
  for (const [key, items] of Object.entries(store.queues)) {
    if (key !== completion.sessionId
      || !items.some(item => item.promptId === completion.promptId
        && (isQueueItemInFlight(item) || item.recovery === "uncertain" || item.recovery === "failed"))) continue;
    store.settleSending(key, policy.settlement, completion.promptId);
    if (completion.pauseWaiting && !policy.autoAdvance) store.pauseQueued(key);
  }
}

/**
 * Convert an agent terminal reason into explicit queue semantics.
 *
 * Cancellation consumes an already-admitted queue item (its user bubble is
 * present in history) but deliberately does not launch the next item. Failed
 * requests remain editable/retryable. Only a normal/unknown successful
 * terminal may advance to the next item.
 */
export function queueTerminalPolicy(
  stopReason: string,
  cancellationCategory?: string,
): QueueTerminalPolicy {
  if (isFailedTurn(stopReason, cancellationCategory)) {
    return { settlement: "retry", autoAdvance: false, failed: true };
  }
  if (stopReason === "cancelled") {
    return { settlement: "consume", autoAdvance: false, failed: false };
  }
  return { settlement: "consume", autoAdvance: true, failed: false };
}
