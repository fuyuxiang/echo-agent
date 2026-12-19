import { create } from "zustand";
import { saveRecoverySessionId } from "@/lib/recovery-context";
import { readDurable, writeDurable, isStringMap } from "@/lib/durable-ui-state";
import type { SessionSummary } from "@/lib/types";
import type { PermissionMode, WorkspaceInfo } from "@/lib/agent-client";
import {
  persistSessionControl,
  readPersistedSessionControls,
  sessionControlStatus,
} from "@/lib/session-control";
import { persistSessionStatus } from "@/lib/session-status-persistence";
import { touchDraft } from "@/lib/draft-lifecycle";
import { saveDraftAttachments } from "@/lib/draft-attachments";
import { clearLegacyWorkspaceSideChats, legacyWorkspaceSideChats } from "@/lib/workspace-presentation";

/**
 * Sentinel draft keys for sessions that don't have a real sessionId yet.
 * Used when the user is typing on HomePage before a session has been created.
 */
export const HOME_DRAFT_KEY = "__home__";
const SIDE_CHAT_KEY = "echoagent.side-chats.v1";
const DRAFT_REPLY_QUOTES_KEY = "echoagent.draft-reply-quotes.v1";
export interface SideChatThread {
  id: string;
  childId?: string;
  draft?: string;
  reference?: string;
  draftModelId?: string;
  draftPermissionMode?: PermissionMode;
}
export interface SideChat {
  threads: SideChatThread[];
  activeThreadId?: string;
  /** Kept as aliases for older callers and stored data during migration. */
  childId?: string;
  draft?: string;
  reference?: string;
  draftModelId?: string;
  draftPermissionMode?: PermissionMode;
}
type SideChatFields = Omit<SideChatThread, "id">;
interface DraftReplyQuote { id: string; text: string }

function isDraftReplyQuoteMap(value: unknown): value is Record<string, DraftReplyQuote[]> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(quotes =>
    Array.isArray(quotes) && quotes.every(quote => quote && typeof quote.id === "string" && typeof quote.text === "string"));
}

function isSideChatFields(value: unknown): value is SideChatFields {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const fields = value as SideChatFields;
  return [fields.childId, fields.draft, fields.reference, fields.draftModelId].every(field => field === undefined || typeof field === "string")
    && (fields.draftPermissionMode === undefined || ["ask", "auto", "always-approve"].includes(fields.draftPermissionMode));
}

function isSideChatMap(value: unknown): value is Record<string, SideChat> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(chat => {
    if (!chat || typeof chat !== "object" || Array.isArray(chat)) return false;
    const entry = chat as SideChat;
    const validThreads = entry.threads === undefined || Array.isArray(entry.threads)
      && entry.threads.every(thread => !!thread && typeof thread.id === "string" && isSideChatFields(thread));
    return validThreads && isSideChatFields(entry)
      && (entry.activeThreadId === undefined || typeof entry.activeThreadId === "string");
  });
}

function activeThread(chat: SideChat): SideChatThread | undefined {
  return chat.threads.find(thread => thread.id === chat.activeThreadId) ?? chat.threads[0];
}

function withActiveAliases(chat: Omit<SideChat, "childId" | "draft" | "reference" | "draftModelId" | "draftPermissionMode">): SideChat {
  const active = activeThread(chat as SideChat);
  return {
    ...chat,
    childId: active?.childId,
    draft: active?.draft,
    reference: active?.reference,
    draftModelId: active?.draftModelId,
    draftPermissionMode: active?.draftPermissionMode,
  };
}

function normalizeSideChats(value: Record<string, SideChat> | null): Record<string, SideChat> {
  if (!value) return normalizeSideChats(legacyWorkspaceSideChats() as Record<string, SideChat>);
  return Object.fromEntries(Object.entries(value).flatMap(([parentId, stored]) => {
    if (Array.isArray(stored.threads)) {
      const threads = stored.threads.map(thread => ({ ...thread }));
      const activeThreadId = threads.some(thread => thread.id === stored.activeThreadId)
        ? stored.activeThreadId : threads[0]?.id;
      return threads.length ? [[parentId, withActiveAliases({ threads, activeThreadId })]] : [];
    }
    const { childId, draft, reference, draftModelId, draftPermissionMode } = stored;
    if (!childId && !draft && !reference && !draftModelId && !draftPermissionMode) return [];
    const id = `legacy:${childId ?? parentId}`;
    return [[parentId, withActiveAliases({
      threads: [{ id, childId, draft, reference, draftModelId, draftPermissionMode }], activeThreadId: id,
    })]];
  }));
}

export function getSideChatThread(chat: SideChat | undefined, threadId?: string): SideChatThread | undefined {
  if (!chat) return undefined;
  if (threadId) return chat.threads.find(thread => thread.id === threadId);
  return activeThread(chat);
}

const storedSideChats = readDurable<Record<string, SideChat> | null>(SIDE_CHAT_KEY, null, isSideChatMap);
const initialSideChats = normalizeSideChats(storedSideChats);
if (!storedSideChats && Object.keys(initialSideChats).length && writeDurable(SIDE_CHAT_KEY, initialSideChats)) clearLegacyWorkspaceSideChats();

export type TaskStatusFilter = "working" | "completed" | "failed" | "attention" | "planning";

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

  setIndependent: (list: SessionSummary[]) => void;
  /** Merge a partial cwd-scoped hydration into the complete catalog. */
  mergeSessions: (list: SessionSummary[]) => void;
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
  /** Drop the draft for one session id (no-op if absent). */
  clearDraft: (id: string) => void;
  updateDraftReplyQuotes: (id: string, update: (quotes: DraftReplyQuote[]) => DraftReplyQuote[]) => void;
  updateSideChat: (parentId: string, patch: SideChatFields) => void;
  createSideChatThread: (parentId: string) => string;
  setActiveSideChatThread: (parentId: string, threadId: string) => void;
  updateSideChatThread: (parentId: string, threadId: string, patch: SideChatFields) => void;
  /** Insert or merge a session entry. A cwd-less patch updates an existing row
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
  drafts: readDurable<Record<string, string>>("echoagent.drafts.v1", {}, isStringMap),
  draftReplyQuotes: readDurable<Record<string, DraftReplyQuote[]>>(DRAFT_REPLY_QUOTES_KEY, {}, isDraftReplyQuoteMap),
  sideChats: initialSideChats,

  setIndependent: (incoming) =>
    set((state) => {
      const pendingSessionPatches = { ...state.pendingSessionPatches };
      const existingById = new Map(
        state.independent.map((entry) => [entry.sessionId, entry]),
      );
      const persistedControls = readPersistedSessionControls();
      const independent = incoming.filter((entry) => !state.deletedSessionIds.includes(entry.sessionId)).map((entry) => {
        const patch = pendingSessionPatches[entry.sessionId];
        const existingStatus = existingById.get(entry.sessionId)?.status;
        const persistedControl = persistedControls[entry.sessionId];
        if (patch) delete pendingSessionPatches[entry.sessionId];
        return {
          ...entry,
          ...(entry.status == null && existingStatus ? { status: existingStatus } : {}),
          ...(patch ?? {}),
          ...(persistedControl ? { status: sessionControlStatus(persistedControl) } : {}),
          cwd: entry.cwd,
        };
      });
      return { independent, pendingSessionPatches };
    }),
  mergeSessions: (incoming) =>
    set((state) => {
      const independent = [...state.independent];
      const pendingSessionPatches = { ...state.pendingSessionPatches };
      const persistedControls = readPersistedSessionControls();
      for (const entry of incoming) {
        if (state.deletedSessionIds.includes(entry.sessionId)) continue;
        const patch = pendingSessionPatches[entry.sessionId];
        delete pendingSessionPatches[entry.sessionId];
        let merged = patch
          ? { ...entry, ...patch, cwd: entry.cwd }
          : entry;
        const persistedControl = persistedControls[entry.sessionId];
        if (persistedControl) {
          merged = { ...merged, status: sessionControlStatus(persistedControl) };
        }
        const index = independent.findIndex((item) => item.sessionId === entry.sessionId);
        if (index === -1) independent.unshift(merged);
        else independent[index] = { ...independent[index], ...merged };
      }
      return { independent, pendingSessionPatches };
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
    const chat = get().sideChats[parentId];
    const thread = activeThread(chat ?? { threads: [] });
    const threadId = thread?.id ?? get().createSideChatThread(parentId);
    get().updateSideChatThread(parentId, threadId, patch);
  },
  createSideChatThread: (parentId) => {
    if (get().deletedSessionIds.includes(parentId)) return "";
    const threadId = crypto.randomUUID();
    set(state => {
      const chat = state.sideChats[parentId] ?? { threads: [] };
      const next = withActiveAliases({ threads: [...chat.threads, { id: threadId }], activeThreadId: threadId });
      return { sideChats: { ...state.sideChats, [parentId]: next } };
    });
    return threadId;
  },
  setActiveSideChatThread: (parentId, threadId) => set(state => {
    const chat = state.sideChats[parentId];
    if (!chat?.threads.some(thread => thread.id === threadId) || chat.activeThreadId === threadId) return state;
    const sideChats = { ...state.sideChats, [parentId]: withActiveAliases({ threads: chat.threads, activeThreadId: threadId }) };
    return { sideChats };
  }),
  updateSideChatThread: (parentId, threadId, patch) => set(state => {
    if (state.deletedSessionIds.includes(parentId) || (patch.childId && state.deletedSessionIds.includes(patch.childId))) return state;
    const chat = state.sideChats[parentId] ?? { threads: [] };
    const index = chat.threads.findIndex(thread => thread.id === threadId);
    if (index === -1) return state;
    const threads = [...chat.threads];
    threads[index] = { ...threads[index], ...patch };
    const sideChats = {
      ...state.sideChats,
      [parentId]: withActiveAliases({ threads, activeThreadId: chat.activeThreadId ?? threadId }),
    };
    return { sideChats };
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
      const existingWorkspace = state.workspaces.find((workspace) => workspace.cwd === cwd);
      const workspaces = existingWorkspace
        ? state.workspaces.map((workspace) => workspace.cwd === cwd
            ? { ...workspace, sessionCount: workspace.sessionCount + 1, lastTitle: inserted.title }
            : workspace)
        : [{ cwd, sessionCount: 1, lastTitle: inserted.title }, ...state.workspaces];
      return {
        independent: [inserted, ...state.independent],
        workspaces,
        pendingSessionPatches,
      };
    });
  },

  remove: (id, explicitCwd) =>
    set((state) => {
      // A deletion also invalidates late submission callbacks, including when
      // the catalog has already been refreshed and no longer contains this id.
      saveDraftAttachments(id, []);
      saveDraftAttachments(`side-chat:${id}`, []);
      touchDraft(id);
      touchDraft(`side-chat:${id}`);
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
        return [[parent, withActiveAliases({ threads, activeThreadId: chat.activeThreadId })]];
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
    writeDurable("echoagent.drafts.v1", state.drafts);
    for (const id of new Set([...Object.keys(state.drafts), ...Object.keys(previous.drafts)])) {
      if (state.drafts[id] !== previous.drafts[id]) touchDraft(id);
    }
  }
});
