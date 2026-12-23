import { invoke } from "@tauri-apps/api/core";
import type { SessionStatus } from "./types";

const MAX_AUTOMATIC_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [250, 1_000] as const;

interface PendingStatusWrite {
  sessionId: string;
  status: SessionStatus;
  updatedAt: string;
  revision: number;
  attempts: number;
  inFlight: boolean;
  timer?: ReturnType<typeof setTimeout>;
  failure?: { error: unknown };
}

export interface SessionStatusPersistenceIssue {
  sessionId: string;
  status: SessionStatus;
  pendingCount: number;
  error: unknown;
}

const pending = new Map<string, PendingStatusWrite>();
type IssueListener = (issue: SessionStatusPersistenceIssue | null) => void;
const issueListeners = new Set<IssueListener>();

function tauriAvailable(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

// In-flight writes and automatic retries do not need user intervention.
function failedWrites() {
  return [...pending.values()].filter(entry => entry.failure);
}

function notifyIssues(latest?: PendingStatusWrite): void {
  const failed = failedWrites();
  const entry = latest ?? failed[0];
  const issue = entry ? {
    sessionId: entry.sessionId,
    status: entry.status,
    pendingCount: failed.length,
    error: entry.failure?.error,
  } : null;
  for (const listener of issueListeners) {
    try {
      listener(issue);
    } catch (listenerError) {
      console.warn("[EchoAgent] 会话状态持久化失败监听器异常", listenerError);
    }
  }
}

async function flushSessionStatus(sessionId: string): Promise<void> {
  const entry = pending.get(sessionId);
  if (!entry || entry.inFlight || !tauriAvailable()) return;

  entry.inFlight = true;
  const revision = entry.revision;
  const status = entry.status;
  const updatedAt = entry.updatedAt;
  try {
    await invoke<void>("agent_set_session_status", { sessionId, status, updatedAt });
    if (pending.get(sessionId) !== entry) return;
    entry.inFlight = false;
    if (entry.revision === revision) {
      pending.delete(sessionId);
    } else {
      void flushSessionStatus(sessionId);
    }
  } catch (error) {
    if (pending.get(sessionId) !== entry) return;
    entry.inFlight = false;
    if (entry.revision !== revision) {
      void flushSessionStatus(sessionId);
      return;
    }

    entry.attempts += 1;
    if (entry.attempts < MAX_AUTOMATIC_ATTEMPTS) {
      const delay = RETRY_DELAYS_MS[entry.attempts - 1] ?? RETRY_DELAYS_MS[1];
      entry.timer = setTimeout(() => {
        if (pending.get(sessionId) !== entry || entry.revision !== revision) return;
        entry.timer = undefined;
        void flushSessionStatus(sessionId);
      }, delay);
      return;
    }
    entry.failure = { error };
    console.warn("[EchoAgent] 会话状态持久化失败", { sessionId, status, error });
    notifyIssues(entry);
  }
}

/**
 * Persist a lifecycle transition without blocking streaming. Writes are
 * coalesced per session, retried in order, and keep the newest timestamp so an
 * earlier slow IPC response can never overwrite a newer terminal state.
 */
export function persistSessionStatus(
  sessionId: string,
  status: SessionStatus,
  updatedAt: string,
): void {
  if (!tauriAvailable()) return;

  const existing = pending.get(sessionId);
  if (existing) {
    existing.status = status;
    existing.updatedAt = updatedAt;
    existing.revision += 1;
    existing.attempts = 0;
    clearTimeout(existing.timer);
    existing.timer = undefined;
    if (existing.failure) {
      existing.failure = undefined;
      notifyIssues();
    }
    if (!existing.inFlight) void flushSessionStatus(sessionId);
    return;
  }

  pending.set(sessionId, {
    sessionId,
    status,
    updatedAt,
    revision: 1,
    attempts: 0,
    inFlight: false,
  });
  void flushSessionStatus(sessionId);
}

/** Only forget a write after the native deletion has succeeded. Late IPC
 * results are ignored by identity, even if the same id is later imported. */
export function discardSessionStatus(sessionId: string): void {
  const entry = pending.get(sessionId);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(sessionId);
  if (entry.failure) notifyIssues();
}

/** Retry only writes that exhausted their automatic attempts. */
export function retryPendingSessionStatuses(): number {
  const failed = failedWrites();
  for (const entry of failed) {
    entry.attempts = 0;
    entry.failure = undefined;
    void flushSessionStatus(entry.sessionId);
  }
  if (failed.length) notifyIssues();
  return failed.length;
}

/** Changes to actionable failures. Null clears a previously issued warning. */
export function onSessionStatusPersistenceIssue(
  listener: IssueListener,
): () => void {
  issueListeners.add(listener);
  return () => issueListeners.delete(listener);
}

/** Test-only cleanup for module-level retry queues and timers. */
export function resetSessionStatusPersistenceForTests(): void {
  for (const entry of pending.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  pending.clear();
  issueListeners.clear();
}
