import { groupPublicSeq } from "./group-presentation";
import { create } from "zustand";
import { useEffect } from "react";
import { groupCleanupAck, groupCleanupPending, groupDelete, groupList, groupSnapshot, onGroupChanged, type Group } from "./group-client";
import { readDurable, writeDurable, isStringMap, useStorageHealth } from "@/lib/durable-ui-state";
import { invalidateAgentKnowledgeSourceSync } from "@/lib/agent-client";
import { draftRevision, touchDraft } from "@/lib/draft-lifecycle";
import { draftAttachments, saveDraftAttachments } from "@/lib/draft-attachments";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { useSessionStore } from "@/stores/session-store";
import { usePermissionStore } from "@/stores/permission-store";
import { useQuestionStore } from "@/stores/question-store";
import { usePermissionModeStore } from "@/stores/permission-mode-store";
import { useMessageQueueStore } from "@/stores/message-queue-store";
import { useSubagentStore } from "@/stores/subagent-store";
import { useSessionsStore } from "@/stores/sessions-store";

export interface GroupDraftOptions { targets: string[]; discussion: boolean; replyTo: string | null; newTopic?: boolean; requestId?: string | null; newRound?: boolean; sourceAttachments?: { requestId: string; paths: string[] } }
export type GroupSelectionResult = { group: Group } | { error: string } | undefined;
interface GroupState {
  groups: Group[]; currentId: string | null; current: Group | null; error: string | null; loading: boolean;
  selectionError: string | null;
  snapshotChanges: ReadonlyMap<string, number | "deleted">;
  directoryGeneration: number;
  drafts: Record<string, string>;
  outbox: Record<string, string>;
  requestId: (id: string, fingerprint: string) => string;
  acknowledgeSend: (id: string, requestId: string, submittedRevision?: number) => boolean;
  readRevisions: Record<string, number>;
  markRead: (id: string, revision: number) => void;
  cleanupError: string | null;
  retryCleanup: () => Promise<void>;
  forget: (id: string, sessionIds?: string[]) => boolean;
  remove: (id: string, stopWork: boolean) => Promise<void>;
  refresh: (changedIds?: readonly string[]) => Promise<void>;
  select: (id: string | null, options?: {
    refreshIfPending?: boolean;
    assertCurrent?: () => void;
    validate?: (group: Group) => void;
  }) => Promise<GroupSelectionResult>;
  setDraft: (id: string, text: string) => void;
  draftOptions: (id: string) => GroupDraftOptions;
  setDraftOptions: (id: string, options: GroupDraftOptions) => void;
}
interface SelectionFallback {
  group: Group;
  error: string | null;
  refreshRequested: boolean;
}
let listGeneration = 0, selectionGeneration = 0;
let pendingSelection: {
  id: string;
  refreshRequested: boolean;
  restore?: SelectionFallback;
} | undefined;
const deletedGroups = new Set<string>();
const pendingCleanup = new Map<string, string[]>();
let cleanupRunning: Promise<void> | null = null;
function availableFallback(fallback?: SelectionFallback): SelectionFallback | undefined {
  return fallback && !deletedGroups.has(fallback.group.id) ? fallback : undefined;
}

const DRAFTS_KEY = "echoagent.group-drafts.v1";
const OUTBOX_KEY = "echoagent.group-outbox.v1";
function submissionFingerprint(value: string): string {
  try {
    const input = JSON.parse(value);
    if (input && typeof input === "object" && !Array.isArray(input)) {
      return JSON.stringify({...input,newTopic:input.newTopic ?? false,selectedRequest:input.selectedRequest ?? null});
    }
  } catch { /* Older callers may use an opaque fingerprint. */ }
  return value;
}

interface GroupSubmission {
  id: string;
  fingerprint: string;
  acceptedDraft?: { text: string; attachments: string[] };
}

function pendingSubmission(value?: string): GroupSubmission | undefined {
  if (value === undefined) return undefined;
  try {
    const entry = JSON.parse(value);
    if (typeof entry?.id === "string" && typeof entry.fingerprint === "string") {
      const draft = entry.acceptedDraft;
      return { id: entry.id, fingerprint: entry.fingerprint, ...(typeof draft?.text === "string"
        && Array.isArray(draft.attachments) && draft.attachments.every((path: unknown) => typeof path === "string")
        ? { acceptedDraft: draft } : {}) };
    }
  } catch { /* Replace invalid records when preparing the next send. */ }
}

function settleAcceptedDraft(id: string, saved: GroupSubmission, drafts: GroupState["drafts"], outbox: GroupState["outbox"]) {
  let draftCleared = true;
  const accepted = saved.acceptedDraft;
  if (accepted) {
    const scope = `group:${id}`;
    const paths = draftAttachments(scope);
    const text = drafts[id] ?? "";
    // A process may have cleared one key before exiting. Keep any newer draft.
    if ((!text || text === accepted.text) && (!paths.length || (
      paths.length === accepted.attachments.length && paths.every((path, index) => path === accepted.attachments[index])
    ))) {
      const remainingDrafts = { ...drafts };
      delete remainingDrafts[id];
      if (writeDurable(DRAFTS_KEY, remainingDrafts)) {
        drafts = remainingDrafts;
        draftCleared = saveDraftAttachments(scope, []);
      } else draftCleared = false;
    }
  }
  if (!draftCleared) return { drafts, outbox, draftCleared };
  const remainingOutbox = { ...outbox };
  delete remainingOutbox[id];
  if (writeDurable(OUTBOX_KEY, remainingOutbox)) outbox = remainingOutbox;
  return { drafts, outbox, draftCleared };
}

function restoreGroupDrafts() {
  let drafts = readDurable(DRAFTS_KEY, {}, isStringMap);
  let outbox = readDurable(OUTBOX_KEY, {}, isStringMap);
  for (const [id, record] of Object.entries(outbox)) {
    const saved = pendingSubmission(record);
    if (saved?.acceptedDraft) ({ drafts, outbox } = settleAcceptedDraft(id, saved, drafts, outbox));
  }
  return { drafts, outbox };
}

export const useGroupStore = create<GroupState>((set, get) => ({
  groups: [], currentId: null, current: null, error: null, selectionError: null, loading: false, cleanupError: null,
  snapshotChanges: new Map(), directoryGeneration: 0,
  ...restoreGroupDrafts(),
  requestId: (id, fingerprint) => {
    if (deletedGroups.has(id)) throw new Error("专家团已删除，无法继续发送");
    const pending = pendingSubmission(get().outbox[id]);
    if (pending && submissionFingerprint(pending.fingerprint) === submissionFingerprint(fingerprint)) return pending.id;
    const requestId = crypto.randomUUID();
    const outbox = { ...get().outbox, [id]: JSON.stringify({ id: requestId, fingerprint }) };
    if (!writeDurable(OUTBOX_KEY, outbox)) throw new Error("暂时无法保存待发送消息，请释放存储空间后重试");
    set({ outbox });
    return requestId;
  },
  acknowledgeSend: (id, requestId, submittedRevision) => {
    const { drafts, outbox } = get();
    const pending = pendingSubmission(outbox[id]);
    if (pending?.id !== requestId) return true;
    const scope = `group:${id}`;
    if (submittedRevision !== undefined && submittedRevision === draftRevision(scope) && !pending.acceptedDraft) {
      pending.acceptedDraft = { text: drafts[id] ?? "", attachments: draftAttachments(scope) };
      const acknowledged = { ...outbox, [id]: JSON.stringify(pending) };
      // Persist the receipt before touching either of the draft keys.
      if (!writeDurable(OUTBOX_KEY, acknowledged)) return false;
      set({ outbox: acknowledged });
    }
    const settled = settleAcceptedDraft(id, pending, get().drafts, get().outbox);
    set({ drafts: settled.drafts, outbox: settled.outbox });
    return settled.draftCleared;
  },
  readRevisions: readDurable<Record<string, number>>("echoagent.group-read.v3", {}, (value): value is Record<string, number> => !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(value => typeof value === "number" && Number.isFinite(value))),
  markRead: (id, revision) => { if (deletedGroups.has(id)) return; if ((get().readRevisions[id] ?? 0) >= revision) return; const readRevisions = { ...get().readRevisions, [id]: revision }; if (writeDurable("echoagent.group-read.v3", readRevisions)) set({ readRevisions }); },
  forget: (id, sessionIds = []) => {
    deletedGroups.add(id);
    ++listGeneration;
    const state = get();
    const local = state.current?.id === id ? state.current : state.groups.find(g => g.id === id);
    const sessions = new Set([...sessionIds, ...(local?.members.flatMap(m => [m.sessionId, m.discussionSessionId].filter((sid): sid is string => !!sid)) ?? [])]);
    const drafts = { ...state.drafts }, outbox = { ...state.outbox }, readRevisions = { ...state.readRevisions };
    delete drafts[id]; delete drafts[`options:${id}`]; delete outbox[id]; delete readRevisions[id];
    const receipt = [...sessions];
    pendingCleanup.set(id, receipt);
    const writes = [writeDurable("echoagent.group-drafts.v1", drafts), writeDurable("echoagent.group-outbox.v1", outbox), writeDurable("echoagent.group-read.v3", readRevisions)];
    const selected = state.currentId === id;
    const restore = selected && pendingSelection?.id === id ? availableFallback(pendingSelection.restore) : undefined;
    if (selected) {
      ++selectionGeneration;
      pendingSelection = undefined;
    }
    const generation = selectionGeneration;
    const snapshotChanges = new Map(state.snapshotChanges);
    snapshotChanges.set(id, "deleted");
    set({ groups: state.groups.filter(g => g.id !== id), drafts, outbox, readRevisions, snapshotChanges,
      ...(selected ? { currentId: restore?.group.id ?? null, current: restore?.group ?? null, loading: false,
        selectionError: restore?.error ?? null } : {}) });
    if (restore?.refreshRequested && generation === selectionGeneration) void get().select(restore.group.id);
    for (const sid of [`group:${id}`, ...sessions]) {
      writes.push(saveDraftAttachments(sid, []));
      touchDraft(sid);
      invalidateAgentKnowledgeSourceSync(sid);
      writes.push(useKnowledgeStore.getState().forgetSession(sid));
      useSessionStore.getState().dropSessionCache(sid);
      usePermissionStore.getState().clearSession(sid);
      useQuestionStore.getState().clearSession(sid);
      usePermissionModeStore.getState().clearSession(sid);
      useMessageQueueStore.getState().clear(sid);
      useSubagentStore.getState().clearSession(sid);
    }
    for (const sid of sessions) useSessionsStore.getState().remove(sid);
    const errors = useStorageHealth.getState().errors;
    const saved = writes.every(Boolean) && !errors["echoagent.knowledge-preferences.v3"];
    if (!saved) set({ cleanupError: "专家团已删除，本机草稿清理尚未完成。存储恢复后可重试，重启也会继续清理。" });
    else void groupCleanupAck(id).then(() => {
      // A newer failed cleanup must not be acknowledged by an older attempt.
      if (pendingCleanup.get(id) === receipt) pendingCleanup.delete(id);
      if (!pendingCleanup.size) set({ cleanupError: null });
    }).catch(() => set({ cleanupError: "本机草稿已清理，清理进度尚未保存，请重试。" }));
    return saved;
  },
  retryCleanup: () => {
    if (cleanupRunning) return cleanupRunning;
    cleanupRunning = (async () => {
      try {
        const receipts = await groupCleanupPending();
        if (!Array.isArray(receipts)) throw new Error("清理记录暂时不可读");
        for (const receipt of receipts) pendingCleanup.set(receipt.groupId, receipt.sessionIds);
        for (const [id,sessions] of [...pendingCleanup]) get().forget(id,sessions);
      } catch (error) { set({ cleanupError: `本机清理尚未完成：${String(error).replace(/^Error:\s*/, "")}` }); }
    })().finally(() => { cleanupRunning = null; });
    return cleanupRunning;
  },
  remove: async (id, stopWork) => {
    const result = await groupDelete(id, stopWork);
    get().forget(id, result.sessionIds);
  },
  refresh: async (changedIds = []) => {
    const generation = ++listGeneration;
    const announced = new Set(changedIds.filter(id => !deletedGroups.has(id)));
    if (announced.size) {
      // The event carries the affected group independently of the directory reply.
      set(state => {
        const snapshotChanges = new Map(state.snapshotChanges);
        for (const id of announced) snapshotChanges.set(id, generation);
        return { snapshotChanges };
      });
    }
    let groups: Group[];
    try {
      groups = await groupList();
      if (!Array.isArray(groups)) throw new Error("专家团列表未返回有效数据，请稍后重试");
    } catch (error) {
      if (generation === listGeneration) set({ error: String(error).replace(/^Error:\s*/, "") });
      return;
    }
    if (generation !== listGeneration) return;
    set({ groups: groups.filter(group => !deletedGroups.has(group.id)), error: null, directoryGeneration: generation });
  },
  select: async (id, options) => {
    if (id && deletedGroups.has(id)) return { error: "专家团已删除" };
    if (id && options?.refreshIfPending && pendingSelection?.id === id && get().currentId === id) {
      pendingSelection.refreshRequested = true;
      return;
    }
    const previous = get();
    const fallback = pendingSelection?.restore;
    const stableSelection = previous.current ? {
      group: previous.current,
      error: previous.selectionError,
      // Replacing an active read can discard a newer snapshot of the fallback.
      refreshRequested: pendingSelection?.id === previous.current.id ||
        Boolean(fallback?.group.id === previous.current.id && fallback.refreshRequested),
    } : fallback;
    const restore = options?.validate ? availableFallback(stableSelection) : undefined;
    const generation = ++selectionGeneration;
    const selection = id ? { id, refreshRequested: false, restore } : undefined;
    pendingSelection = selection;
    set({
      currentId: id,
      ...(previous.current?.id === id ? {} : { current: null }),
      selectionError: id && previous.currentId === id ? previous.selectionError : null,
      loading: !!id,
    });
    if (!id) return;
    let restoreRefreshId: string | undefined;
    try {
      const current = await groupSnapshot(id);
      if (deletedGroups.has(id)) return { error: "专家团已删除" };
      if (generation !== selectionGeneration) return;
      if (!current || current.id !== id || !Array.isArray(current.messages) || !Array.isArray(current.members)) throw new Error("专家团记录未返回有效数据，请稍后重试");
      options?.assertCurrent?.();
      options?.validate?.(current);
      const previous = get().current;
      current.publicSeq ??= groupPublicSeq(current);
      if (previous?.id === current.id) {
        const messages = new Map(previous.messages.map(message => [message.id, message]));
        current.messages = current.messages.map(message => {
          const old = messages.get(message.id);
          return old && JSON.stringify(old) === JSON.stringify(message) ? old : message;
        });
      }
      set({ current, loading: false, selectionError: null });
      return { group: current };
    } catch (cause) {
      if (deletedGroups.has(id)) return { error: "专家团已删除" };
      if (generation !== selectionGeneration) return;
      const error = String(cause).replace(/^Error:\s*/, "");
      if (options?.validate) {
        const saved = availableFallback(restore);
        const restoreId = saved?.group.id;
        if (saved?.refreshRequested) restoreRefreshId = restoreId;
        set({
          loading: false,
          current: saved?.group ?? null,
          currentId: restoreId ?? null,
          selectionError: restoreId === id ? error : saved?.error ?? null,
        });
      } else {
        set({ loading: false, selectionError: error });
      }
      return { error };
    } finally {
      if (pendingSelection === selection) {
        pendingSelection = undefined;
        // A change during a read may not be in that snapshot. Refresh after
        // the open has a result so live updates cannot supersede the open.
        const refreshId = restoreRefreshId ?? (selection?.refreshRequested ? id : undefined);
        if (refreshId && selectionGeneration === generation && get().currentId === refreshId) {
          // Recheck access on live snapshots after the original navigation has completed.
          void get().select(refreshId, { validate: refreshId === id ? options?.validate : undefined });
        }
      }
    }
  },
  setDraft: (id, text) => {
    if (deletedGroups.has(id) || (id.startsWith("options:") && deletedGroups.has(id.slice(8)))) return;
    const previous = get().drafts[id] ?? "";
    const drafts = { ...get().drafts, [id]: text };
    if (writeDurable(DRAFTS_KEY, drafts)) set({ drafts });
    if (!id.startsWith("options:") && previous !== text) touchDraft(`group:${id}`);
  },
  draftOptions: (id) => {
    const raw = get().drafts[`options:${id}`];
    if (raw) try {
      const value = JSON.parse(raw);
      if (Array.isArray(value.targets) && value.targets.every((target: unknown) => typeof target === "string") && typeof value.discussion === "boolean" && (value.replyTo === null || typeof value.replyTo === "string") && (value.newTopic === undefined || typeof value.newTopic === "boolean") && (value.requestId == null || typeof value.requestId === "string")
        && (value.newRound === undefined || typeof value.newRound === "boolean")
        && (value.sourceAttachments === undefined || (value.sourceAttachments && typeof value.sourceAttachments.requestId === "string" && Array.isArray(value.sourceAttachments.paths) && value.sourceAttachments.paths.every((path: unknown) => typeof path === "string")))) return value;
    } catch { /* Preserve the draft text even if its optional selection is invalid. */ }
    return { targets: [], discussion: false, replyTo: null };
  },
  setDraftOptions: (id, options) => {
    const key = `options:${id}`, raw = JSON.stringify(options);
    if (get().drafts[key] !== raw) get().setDraft(key, raw);
  },
}));

function refreshSelectedGroups(state: GroupState, changed?: ReadonlySet<string>) {
  const fallback = pendingSelection?.restore;
  if (fallback && (!changed || changed.has(fallback.group.id))) fallback.refreshRequested = true;
  if (state.currentId && (!changed || changed.has(state.currentId))) {
    void state.select(state.currentId, { refreshIfPending: true });
  }
}

/** Mounted by App, so navigating away does not disconnect group updates. */
export function useGroupEvents(ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    let closed = false, timer: ReturnType<typeof setTimeout> | undefined;
    let unlisten: (() => void) | undefined;
    const dirty = new Set<string>();
    void useGroupStore.getState().retryCleanup();
    const retry = () => { void useGroupStore.getState().retryCleanup(); };
    window.addEventListener("focus",retry);
    void onGroupChanged((id, deleted, sessionIds) => {
      if (closed) return;
      if (deleted) { useGroupStore.getState().forget(id, sessionIds); dirty.delete(id); return; }
      if (deletedGroups.has(id)) return;
      dirty.add(id);
      timer ??= setTimeout(() => {
        timer = undefined;
        if (closed) return;
        const state = useGroupStore.getState();
        void state.refresh([...dirty]);
        refreshSelectedGroups(state, dirty);
        dirty.clear();
      }, 100);
    }).then(stop => {
      if (closed) { stop(); return; }
      unlisten = stop;
      // A snapshot taken while registration is pending can miss a change
      // permanently if the native side has no further events to deliver.
      const state = useGroupStore.getState();
      void state.refresh();
      refreshSelectedGroups(state);
    }).catch(async error => {
      if (closed) return;
      await useGroupStore.getState().refresh();
      if (!closed && !useGroupStore.getState().error) useGroupStore.setState({ error: String(error) });
    });
    return () => { closed = true; unlisten?.(); window.removeEventListener("focus",retry); if (timer) clearTimeout(timer); };
  }, [ready]);
}
