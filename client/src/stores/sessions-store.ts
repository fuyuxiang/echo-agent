import { create } from "zustand";
import { saveRecoverySessionId } from "@/lib/recovery-context";
import { readDurable, writeDurable, isStringMap } from "@/lib/durable-ui-state";
import type { SessionSummary } from "@/lib/types";
import type { DraftReplyQuote } from "@/lib/user-message";
import type { PermissionMode, WorkspaceInfo } from "@/lib/agent-client";
import {
  persistSessionControl,
  readPersistedSessionControls,
  sessionControlStatus,
  type SessionControl,
} from "@/lib/session-control";
import { discardSessionStatus, persistSessionStatus } from "@/lib/session-status-persistence";
import { touchDraft } from "@/lib/draft-lifecycle";
import { saveDraftAttachments } from "@/lib/draft-attachments";
import { clearLegacyWorkspaceSideChats, legacyOpenSideChatTabs, legacyWorkspaceSideChats } from "@/lib/workspace-presentation";

/**
 * Sentinel draft keys for sessions that don't have a real sessionId yet.
 * Used when the user is typing on HomePage before a session has been created.
 */
export const HOME_DRAFT_KEY = "__home__";
const SIDE_CHAT_KEY = "echoagent.side-chats.v1";
const DRAFTS_KEY = "echoagent.drafts.v1";
const persistedBeforePublish = new WeakSet<Record<string, string>>();
const DRAFT_REPLY_QUOTES_KEY = "echoagent.draft-reply-quotes.v1";
export interface SideChatThread {
  id: string;
  number?: number;
  open?: boolean;
  childId?: string;
  draft?: string;
  reference?: string;
  draftModelId?: string;
  draftPermissionMode?: PermissionMode;
}
interface SideChat {
  threads: SideChatThread[];
  activeThreadId: string;
}
type SideChatFields = Omit<SideChatThread, "id" | "number" | "open">;
type StoredSideChat = SideChatFields & Partial<SideChat>;
const LEGACY_SIDE_CHAT_ID = "legacy";

function isDraftReplyQuoteMap(value: unknown): value is Record<string, DraftReplyQuote[]> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(quotes =>
    Array.isArray(quotes) && quotes.every(quote => quote && typeof quote.id === "string" && typeof quote.text === "string"
      && (quote.source === undefined || quote.source === "sideChat")));
}

function isSideChatFields(value: unknown): value is SideChatFields {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const fields = value as SideChatFields;
  return [fields.childId, fields.draft, fields.reference, fields.draftModelId].every(field => field === undefined || typeof field === "string")
    && (fields.draftPermissionMode === undefined || ["ask", "auto", "always-approve"].includes(fields.draftPermissionMode));
}

function isSideChatMap(value: unknown): value is Record<string, StoredSideChat> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(chat => {
    if (!chat || typeof chat !== "object" || Array.isArray(chat)) return false;
    const entry = chat as StoredSideChat;
    const validThreads = entry.threads === undefined || Array.isArray(entry.threads)
      && entry.threads.every(thread => !!thread && typeof thread.id === "string" && isSideChatFields(thread)
        && (thread.number === undefined || Number.isSafeInteger(thread.number) && thread.number > 0)
        && (thread.open === undefined || typeof thread.open === "boolean"));
    return validThreads && isSideChatFields(entry)
      && (entry.activeThreadId === undefined || typeof entry.activeThreadId === "string");
  });
}

function normalizeSideChats(value: Record<string, StoredSideChat>): Record<string, SideChat> {
  const previousTabs = legacyOpenSideChatTabs();
  return Object.fromEntries(Object.entries(value).flatMap(([parentId, stored]) => {
    if (stored.threads) {
      const tabs = previousTabs.get(parentId);
      const threads = stored.threads.map((thread, index) => ({
        ...thread,
        number: thread.number ?? index + 1,
        open: thread.open ?? Boolean(tabs?.has(`tool:sideChat:${thread.id}`)
          || tabs?.has("tool:sideChat") && thread.id === stored.activeThreadId),
      }));
      const active = threads.find(thread => thread.id === stored.activeThreadId) ?? threads[0];
      return active ? [[parentId, { threads, activeThreadId: active.id }]] : [];
    }
    const { childId, draft, reference, draftModelId, draftPermissionMode } = stored;
    if (!childId && !draft && !reference && !draftModelId && !draftPermissionMode) return [];
    return [[parentId, {
      threads: [{ id: LEGACY_SIDE_CHAT_ID, number: 1, open: true, childId, draft, reference, draftModelId, draftPermissionMode }],
      activeThreadId: LEGACY_SIDE_CHAT_ID,
    }]];
  }));
}

export function getSideChatThread(chat: SideChat | undefined, threadId?: string): SideChatThread | undefined {
  return chat?.threads.find(thread => thread.id === (threadId ?? chat.activeThreadId));
}

export function getOpenSideChatThread(chat: SideChat | undefined): SideChatThread | undefined {
  const active = getSideChatThread(chat);
  return active && active.open !== false ? active : chat?.threads.find(thread => thread.open !== false);
}

export function sideChatDraftKey(parentId: string, threadId: string): string {
  return threadId === LEGACY_SIDE_CHAT_ID ? `side-chat:${parentId}` : `side-chat:${parentId}:${threadId}`;
}

const storedSideChats = readDurable<Record<string, StoredSideChat> | null>(SIDE_CHAT_KEY, null, isSideChatMap);
const initialSideChats = normalizeSideChats(storedSideChats ?? legacyWorkspaceSideChats());
if (Object.keys(initialSideChats).length && (!storedSideChats || Object.values(storedSideChats)
  .some(chat => !chat.threads || chat.threads.some(thread => thread.open === undefined)))) {
  if (writeDurable(SIDE_CHAT_KEY, initialSideChats) && !storedSideChats) clearLegacyWorkspaceSideChats();
}

export type TaskStatusFilter = "working" | "completed" | "failed" | "attention" | "planning";

export type InlineMessageDraft = { text: string; attachments: string[] };
const inlineMessageDrafts = new Map<string, Map<string, InlineMessageDraft>>();

export function getInlineMessageDraft(sessionId: string, messageKey: string) {
  return inlineMessageDrafts.get(sessionId)?.get(messageKey);
}

export function saveInlineMessageDraft(sessionId: string, messageKey: string, draft?: InlineMessageDraft) {
  const drafts = inlineMessageDrafts.get(sessionId) ?? new Map<string, InlineMessageDraft>();
  if (draft && !useSessionsStore.getState().deletedSessionIds.includes(sessionId)) drafts.set(messageKey, draft);
  else drafts.delete(messageKey);
  if (drafts.size) inlineMessageDrafts.set(sessionId, drafts);
  else inlineMessageDrafts.delete(sessionId);
}

// Status writes cross an async IPC boundary. Give every transition for one
// session a monotonic timestamp so a slower earlier request cannot overwrite a
// newer terminal state when native commands complete out of order.
const lastStatusTimestampBySession = new Map<string, number>();

function withLifecycleTimestamp<T extends Partial<SessionSummary> & { sessionId: string }>(
  incoming: T,
): T {
  if (incoming.status === undefined) return incoming;
  const requested = incoming.updatedAt ? new Date(incoming.updatedAt).getTime() : Date.now();
  const safeRequested = Number.isFinite(requested) ? requested : Date.now();
  const previous = lastStatusTimestampBySession.get(incoming.sessionId) ?? 0;
  const timestamp = Math.max(safeRequested, previous + 1);
  lastStatusTimestampBySession.set(incoming.sessionId, timestamp);
  return { ...incoming, updatedAt: new Date(timestamp).toISOString() };
}

/**
 * Session catalog and sidebar presentation state.
 *
 * `independent` holds loaded history pages and sessions hydrated by ID.
 * A cwd is execution context for the agent and never decides whether a row is
 * a task or a project. The sidebar derives project membership from explicit
 * project references. `workspaces` only supplies the Composer's working-directory
 * picker, while `homeCwd` is the default target for newly created sessions.
 */
interface SessionsState {
  /** Loaded task summaries across historical working directories. */
  independent: SessionSummary[];
  /** Renderer-lifetime deletion barriers against stale native events/lists. */
  deletedSessionIds: string[];
  /** Recent working directories shown only in cwd pickers. */
  workspaces: WorkspaceInfo[];
  /** 任务分组 collapsed? (default expanded). */
  tasksOpen: boolean;
  /** 项目分组 collapsed? (default expanded). */
  projectsOpen: boolean;
  /** Default working directory used when a new task has no explicit selection. */
  homeCwd: string;
  currentSessionId: string | null;
  loading: boolean;
  error: string | null;
  /** Search query for the session search overlay (empty = no filter). */
  query: string;
  /** Sidebar task filter: selected status (null = 全部状态). */
  filterStatus: TaskStatusFilter | null;
  /** Sidebar task filter: selected date range (null = 全部时间). */
  filterDate: string | null;
  /**
   * Patches such as `agent://summary` can arrive before the catalog row with its
   * cwd. Keep them until a complete summary arrives.
   */
  pendingSessionPatches: Record<string, Partial<SessionSummary>>;
  /**
   * Per-session Composer drafts (unsent textarea text), keyed by sessionId.
   * UI-only state: EchoAgent has no concept of "user hasn't pressed send yet", so
   * we keep it here the same way we keep pinned/archived (see meta.rs).
   * The `__home__` sentinel covers the HomePage ("新建任务") input.
   */
  drafts: Record<string, string>;
  draftReplyQuotes: Record<string, DraftReplyQuote[]>;
  sideChats: Record<string, SideChat>;
  deletingSessionIds: ReadonlySet<string>;

  setIndependent: (list: SessionSummary[]) => void;
  /** Merge a partial cwd-scoped hydration into the complete catalog. */
  mergeSessions: (list: SessionSummary[]) => void;
  /** Accept an opened or continued native session without writing its status back. */
  hydrateSession: (summary: SessionSummary) => void;
  setWorkspaces: (list: WorkspaceInfo[]) => void;
  setTasksOpen: (b: boolean) => void;
  setProjectsOpen: (b: boolean) => void;
  setHomeCwd: (cwd: string) => void;
  setLoading: (b: boolean) => void;
  setError: (e: string | null) => void;
  setCurrent: (id: string | null) => void;
  setQuery: (q: string) => void;
  setFilterStatus: (s: TaskStatusFilter | null) => void;
  setFilterDate: (d: string | null) => void;
  clearFilters: () => void;
  /** Save the draft for one session id. Empty string deletes the entry so
   *  the map stays tidy and `drafts[id] ?? ""` always reflects truth. */
  setDraft: (id: string, text: string) => void;
  /** A send receipt must survive restart before its request may leave the renderer. */
  persistSendReceipt: (id: string, receipt: string) => boolean;
  /** Drop the draft for one session id (no-op if absent). */
  clearDraft: (id: string) => void;
  updateDraftReplyQuotes: (id: string, update: (quotes: DraftReplyQuote[]) => DraftReplyQuote[]) => void;
  updateSideChat: (parentId: string, patch: SideChatFields) => void;
  createSideChatThread: (parentId: string, draft?: SideChatFields) => void;
  setActiveSideChatThread: (parentId: string, threadId: string) => void;
  updateSideChatThread: (parentId: string, threadId: string, patch: SideChatFields) => void;
  removeSideChatThread: (parentId: string, threadId: string) => void;
  importSideChatThreads: (parentId: string, childIds: string[]) => void;
  setSessionDeleting: (id: string, deleting: boolean) => void;
  /** Apply a live change, persisting any status transition. A cwd-less patch updates an existing row
   *  or waits for a later authoritative catalog hydration. */
  upsert: (s: Partial<SessionSummary> & { sessionId: string }) => void;
  /** Remove a session and update the working-directory picker count. */
  remove: (id: string, cwd?: string) => void;
}

/** Returns true when any sidebar task filter is active. */
export function selectHasFilter(s: {
  filterStatus: TaskStatusFilter | null;
  filterDate: string | null;
}): boolean {
  return s.filterStatus !== null || s.filterDate !== null;
}

function addWorkspaceSession(workspaces: WorkspaceInfo[], { cwd, title }: SessionSummary) {
  if (!workspaces.some(workspace => workspace.cwd === cwd)) {
    return [{ cwd, sessionCount: 1, lastTitle: title }, ...workspaces];
  }
  return workspaces.map(workspace => workspace.cwd === cwd
    ? { ...workspace, sessionCount: workspace.sessionCount + 1, lastTitle: title }
    : workspace);
}

// Opening history can race a live change, including one still awaiting a
// retry. Read the status and its timestamp together, without generating a
// new observation or writing a native snapshot back to disk.
function hydrateSummary(
  entry: SessionSummary,
  existing: SessionSummary | undefined,
  patch: Partial<SessionSummary> | undefined,
  control: SessionControl | undefined,
): SessionSummary {
  const merged = { ...entry, ...patch, cwd: entry.cwd };
  const local = patch?.status ? patch : existing;
  if (local?.status) {
    const localTime = Date.parse(local.updatedAt ?? "");
    const snapshotTime = Date.parse(entry.updatedAt ?? "");
    // Native summaries can share the same last activity time even when
    // status changes. Only a live transition wins a tie against a snapshot.
    const liveTie = localTime === snapshotTime && lastStatusTimestampBySession.get(entry.sessionId) === localTime;
    if (Number.isFinite(localTime) && (!Number.isFinite(snapshotTime) || localTime > snapshotTime || liveTie)) {
      merged.status = local.status;
      merged.updatedAt = local.updatedAt;
    } else {
      merged.status = entry.status ?? local.status;
      merged.updatedAt = entry.updatedAt;
    }
  }
  if (control) merged.status = sessionControlStatus(control);
  return merged;
}

function mergeSessionSummaries(state: SessionsState, incoming: SessionSummary[]) {
  const independent = [...state.independent];
  const pendingSessionPatches = { ...state.pendingSessionPatches };
  const persistedControls = readPersistedSessionControls();
  for (const entry of incoming) {
    const id = entry.sessionId;
    if (state.deletedSessionIds.includes(id)) continue;
    const index = independent.findIndex(item => item.sessionId === id);
    const existing = independent[index];
    const merged = hydrateSummary(entry, existing, pendingSessionPatches[id], persistedControls[id]);
    delete pendingSessionPatches[id];
    if (index === -1) independent.unshift(merged);
    else independent[index] = { ...existing, ...merged };
  }
  return { independent, pendingSessionPatches };
}

export const useSessionsStore = create<SessionsState>((set, get) => ({
  independent: [],
  deletedSessionIds: [],
  workspaces: [],
  tasksOpen: true,
  projectsOpen: true,
  homeCwd: "",
  currentSessionId: null,
  loading: false,
  error: null,
  query: "",
  filterStatus: null,
  filterDate: null,
  pendingSessionPatches: {},
  drafts: readDurable<Record<string, string>>(DRAFTS_KEY, {}, isStringMap),
  draftReplyQuotes: readDurable<Record<string, DraftReplyQuote[]>>(DRAFT_REPLY_QUOTES_KEY, {}, isDraftReplyQuoteMap),
  sideChats: initialSideChats,
  deletingSessionIds: new Set(),

  setIndependent: (incoming) =>
    set((state) => {
      const pendingSessionPatches = { ...state.pendingSessionPatches };
      const existingById = new Map(
        state.independent.map((entry) => [entry.sessionId, entry]),
      );
      const persistedControls = readPersistedSessionControls();
      const independent = incoming.filter((entry) => !state.deletedSessionIds.includes(entry.sessionId)).map((entry) => {
        const id = entry.sessionId;
        const merged = hydrateSummary(entry, existingById.get(id), pendingSessionPatches[id], persistedControls[id]);
        delete pendingSessionPatches[id];
        return merged;
      });
      return { independent, pendingSessionPatches };
    }),
  mergeSessions: incoming => set(state => mergeSessionSummaries(state, incoming)),
  hydrateSession: summary => set(state => {
    if (state.deletedSessionIds.includes(summary.sessionId)) return state;
    const merged = mergeSessionSummaries(state, [summary]);
    if (merged.independent.length === state.independent.length) return merged;
    return { ...merged, workspaces: addWorkspaceSession(state.workspaces, merged.independent[0]) };
  }),
  setWorkspaces: (workspaces) => set({ workspaces }),
  setTasksOpen: (tasksOpen) => set({ tasksOpen }),
  setProjectsOpen: (projectsOpen) => set({ projectsOpen }),
  setHomeCwd: (homeCwd) => set({ homeCwd }),
  setLoading: (loading) => set({ loading }),
  setError: (error) => set({ error }),
  setCurrent: (id) => set({ currentSessionId: id }),
  setQuery: (query) => set({ query }),
  setFilterStatus: (filterStatus) => set({ filterStatus }),
  setFilterDate: (filterDate) => set({ filterDate }),
  clearFilters: () => set({ filterStatus: null, filterDate: null }),
  persistSendReceipt: (id, receipt) => {
    const drafts = { ...get().drafts, [id]: receipt };
    if (!writeDurable(DRAFTS_KEY, drafts)) return false;
    persistedBeforePublish.add(drafts);
    set({ drafts });
    return true;
  },
  setDraft: (id, text) =>
    set((state) => {
      // Avoid a new object reference when nothing changes (no text + absent).
      if (text === "") {
        if (!Object.prototype.hasOwnProperty.call(state.drafts, id)) return {};
        const next = { ...state.drafts };
        delete next[id];
        return { drafts: next };
      }
      if (state.drafts[id] === text) return {};
      return { drafts: { ...state.drafts, [id]: text } };
    }),
  clearDraft: (id) =>
    set((state) => {
      saveDraftAttachments(id, []);
      touchDraft(id);
      if (!Object.prototype.hasOwnProperty.call(state.drafts, id) && !state.draftReplyQuotes[id]) return {};
      const drafts = { ...state.drafts };
      const draftReplyQuotes = { ...state.draftReplyQuotes };
      delete drafts[id];
      delete draftReplyQuotes[id];
      return { drafts, draftReplyQuotes };
    }),
  updateDraftReplyQuotes: (id, update) => set(state => {
    if (state.deletedSessionIds.includes(id)) return state;
    const previous = state.draftReplyQuotes[id] ?? [];
    const quotes = update(previous);
    if (quotes === previous || !quotes.length && !previous.length) return state;
    const draftReplyQuotes = { ...state.draftReplyQuotes };
    if (quotes.length) draftReplyQuotes[id] = quotes;
    else delete draftReplyQuotes[id];
    return { draftReplyQuotes };
  }),
  updateSideChat: (parentId, patch) => {
    const state = get();
    if (state.deletingSessionIds.has(parentId) || state.deletedSessionIds.includes(parentId)
      || (patch.childId && state.deletedSessionIds.includes(patch.childId))) return;
    const existing = state.sideChats[parentId];
    if (existing) {
      if (Object.keys(patch).length) get().updateSideChatThread(parentId, existing.activeThreadId, patch);
      return;
    }
    const chat = { threads: [{ ...patch, id: LEGACY_SIDE_CHAT_ID, number: 1, open: true }], activeThreadId: LEGACY_SIDE_CHAT_ID };
    set({ sideChats: { ...state.sideChats, [parentId]: chat } });
  },
  createSideChatThread: (parentId, draft) => set(state => {
    if (state.deletingSessionIds.has(parentId) || state.deletedSessionIds.includes(parentId)) return state;
    const threads = state.sideChats[parentId]?.threads ?? [];
    const id = crypto.randomUUID();
    const used = new Set(threads.filter(thread => thread.open !== false).map(thread => thread.number));
    let number = 1;
    while (used.has(number)) number += 1;
    return { sideChats: { ...state.sideChats, [parentId]: { threads: [...threads, { ...draft, id, number, open: true }], activeThreadId: id } } };
  }),
  setActiveSideChatThread: (parentId, threadId) => set(state => {
    const chat = state.sideChats[parentId];
    if (!chat?.threads.some(thread => thread.id === threadId) || chat.activeThreadId === threadId) return state;
    const sideChats = { ...state.sideChats, [parentId]: { ...chat, activeThreadId: threadId } };
    return { sideChats };
  }),
  updateSideChatThread: (parentId, threadId, patch) => {
    const state = get();
    if (state.deletedSessionIds.includes(parentId) || (patch.childId && state.deletedSessionIds.includes(patch.childId))) return;
    const chat = state.sideChats[parentId];
    if (!chat) return;
    const index = chat.threads.findIndex(thread => thread.id === threadId);
    if (index === -1) return;
    const threads = [...chat.threads];
    threads[index] = { ...threads[index], ...patch };
    set({ sideChats: { ...state.sideChats, [parentId]: { ...chat, threads } } });
    if (threads[index].draft !== chat.threads[index].draft) touchDraft(sideChatDraftKey(parentId, threadId));
  },
  removeSideChatThread: (parentId, threadId) => {
    const { sideChats } = get();
    const chat = sideChats[parentId];
    if (!chat?.threads.some(thread => thread.id === threadId)) return;
    const threads = chat.threads.filter(thread => thread.id !== threadId);
    const next = { ...sideChats };
    if (threads.length) {
      next[parentId] = { threads, activeThreadId: chat.activeThreadId === threadId ? threads[0].id : chat.activeThreadId };
    } else delete next[parentId];
    set({ sideChats: next });
    const draftKey = sideChatDraftKey(parentId, threadId);
    saveDraftAttachments(draftKey, []);
    touchDraft(draftKey);
  },
  importSideChatThreads: (parentId, childIds) => set(state => {
    if (state.deletedSessionIds.includes(parentId)) return state;
    const chat = state.sideChats[parentId];
    const existing = new Set(chat?.threads.map(thread => thread.childId));
    const lastNumber = Math.max(0, ...(chat?.threads.map((thread, index) => thread.number ?? index + 1) ?? []));
    const added = [...new Set(childIds)].filter(id => !existing.has(id) && !state.deletedSessionIds.includes(id))
      .map((childId, index) => ({ id: crypto.randomUUID(), childId, number: lastNumber + index + 1, open: true }));
    if (!added.length) return state;
    return { sideChats: { ...state.sideChats, [parentId]: {
      threads: [...(chat?.threads ?? []), ...added],
      activeThreadId: chat?.activeThreadId ?? added[0].id,
    } } };
  }),
  setSessionDeleting: (id, deleting) => set(state => {
    if (state.deletingSessionIds.has(id) === deleting) return state;
    const deletingSessionIds = new Set(state.deletingSessionIds);
    if (deleting) deletingSessionIds.add(id);
    else deletingSessionIds.delete(id);
    return { deletingSessionIds };
  }),

  upsert: (incoming) => {
    if (get().deletedSessionIds.includes(incoming.sessionId)) return;
    const s = withLifecycleTimestamp(incoming);
    if (s.status !== undefined && s.updatedAt) {
      persistSessionStatus(s.sessionId, s.status, s.updatedAt);
    }
    set((state) => {
      const id = s.sessionId;
      const pending = state.pendingSessionPatches[id];
      const patch = pending ? { ...pending, ...s } : s;
      const pendingSessionPatches = { ...state.pendingSessionPatches };
      delete pendingSessionPatches[id];

      // Update the authoritative catalog row when it has already been hydrated.
      const iIdx = state.independent.findIndex((x) => x.sessionId === id);
      if (iIdx !== -1) {
        const independent = [...state.independent];
        independent[iIdx] = { ...independent[iIdx], ...patch };
        return { independent, pendingSessionPatches };
      }

      // A brand-new event without cwd cannot safely create a complete row.
      const cwd = patch.cwd ?? "";
      if (!cwd) {
        // A summary/title/status notification is not enough to route a brand-new
        // row. Retain it until list_sessions or a caller supplies the cwd.
        return {
          pendingSessionPatches: {
            ...state.pendingSessionPatches,
            [id]: { ...state.pendingSessionPatches[id], ...patch },
          },
        };
      }
      const inserted: SessionSummary = {
        title: "未命名会话",
        cwd,
        ...patch,
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      };
      // Keep the picker useful immediately after a session is created in a
      // manually selected folder. A later backend refresh corrects the count.
      return {
        independent: [inserted, ...state.independent],
        workspaces: addWorkspaceSession(state.workspaces, inserted),
        pendingSessionPatches,
      };
    });
  },

  remove: (id, explicitCwd) =>
    set((state) => {
      inlineMessageDrafts.delete(id);
      discardSessionStatus(id);
      lastStatusTimestampBySession.delete(id);
      // A deletion also invalidates late submission callbacks, including when
      // the catalog has already been refreshed and no longer contains this id.
      const draftKeys = new Set([id, sideChatDraftKey(id, LEGACY_SIDE_CHAT_ID)]);
      for (const thread of state.sideChats[id]?.threads ?? []) {
        draftKeys.add(sideChatDraftKey(id, thread.id));
      }
      for (const key of draftKeys) {
        saveDraftAttachments(key, []);
        touchDraft(key);
      }
      persistSessionControl(id);
      const removed = state.independent.find((x) => x.sessionId === id);
      const independent = state.independent.filter((x) => x.sessionId !== id);
      const deletedSessionIds = [...state.deletedSessionIds.filter((sessionId) => sessionId !== id), id].slice(-512);

      // Optimistically update the matching working-directory picker entry.
      const authoritativeCwd = removed?.cwd ?? explicitCwd ?? null;
      const workspaces =
        authoritativeCwd == null
          ? state.workspaces
          : state.workspaces
              .map((w) => w.cwd === authoritativeCwd
                ? { ...w, sessionCount: Math.max(0, w.sessionCount - 1) }
                : w)
              .filter((w) => w.sessionCount > 0);

      // Drop the deleted session's draft too, so the map doesn't grow forever.
      let drafts = state.drafts;
      if (Object.prototype.hasOwnProperty.call(state.drafts, id)) {
        drafts = { ...state.drafts };
        delete drafts[id];
      }
      let draftReplyQuotes = state.draftReplyQuotes;
      if (draftReplyQuotes[id]) {
        draftReplyQuotes = { ...draftReplyQuotes };
        delete draftReplyQuotes[id];
      }

      const pendingSessionPatches = { ...state.pendingSessionPatches };
      delete pendingSessionPatches[id];

      // If neither the visible lists nor an explicit cwd knew this id, preserve
      // object identity and counts instead of applying a speculative decrement.
      const found = !!removed || !!state.pendingSessionPatches[id];
      const sideChats = Object.fromEntries(Object.entries(state.sideChats).flatMap(([parent, chat]) => {
        if (parent === id) return [];
        const threads = chat.threads.map(thread => thread.childId === id ? { ...thread, childId: undefined } : thread);
        if (threads.every((thread, index) => thread === chat.threads[index])) return [[parent, chat]];
        return [[parent, { ...chat, threads }]];
      }));
      if (!found && !explicitCwd) return { drafts, draftReplyQuotes, deletedSessionIds, sideChats };

      return {
        independent,
        deletedSessionIds,
        workspaces,
        drafts,
        draftReplyQuotes,
        sideChats,
        pendingSessionPatches,
        currentSessionId:
          state.currentSessionId === id ? null : state.currentSessionId,
      };
    }),
}));

useSessionsStore.subscribe((state, previous) => {
  if (state.currentSessionId !== previous.currentSessionId) saveRecoverySessionId(state.currentSessionId);
  if (state.sideChats !== previous.sideChats) writeDurable(SIDE_CHAT_KEY, state.sideChats);
  if (state.draftReplyQuotes !== previous.draftReplyQuotes) writeDurable(DRAFT_REPLY_QUOTES_KEY, state.draftReplyQuotes);
  if (state.drafts !== previous.drafts) {
    if (!persistedBeforePublish.delete(state.drafts)) writeDurable(DRAFTS_KEY, state.drafts);
    for (const id of new Set([...Object.keys(state.drafts), ...Object.keys(previous.drafts)])) {
      if (state.drafts[id] !== previous.drafts[id]) touchDraft(id);
    }
  }
});
