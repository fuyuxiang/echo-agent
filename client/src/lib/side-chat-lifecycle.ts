import { agentDeleteSession } from "@/lib/agent-client";
import { friendlyError } from "@/lib/error-format";
import { useSessionStore } from "@/stores/session-store";
import { getSideChatThread, sideChatDraftKey, useSessionsStore } from "@/stores/sessions-store";

type DeleteSession = (id: string, cwd?: string) => Promise<void>;

export const SESSION_DELETION_NOTICE = "删除后，对话、摘要、侧边聊天和草稿均无法恢复。项目资料和原文件保留。";

const workByThread = new Map<string, Promise<void>>();
const closingThreads = new Map<string, Promise<void>>();
const sessionDeletions = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

export function subscribeSideChatActivity(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notifySideChatActivity() {
  listeners.forEach(listener => listener());
}

export function sideChatWorkPending(key: string) {
  return workByThread.has(key);
}

export function sideChatClosing(parentId: string, key: string) {
  return sessionDeletions.has(parentId) || closingThreads.has(key);
}

export function beginSideChatWork(key: string) {
  let resolve!: () => void;
  workByThread.set(key, new Promise<void>(done => { resolve = done; }));
  notifySideChatActivity();
  return () => {
    workByThread.delete(key);
    resolve();
    notifySideChatActivity();
  };
}

async function deleteStandaloneSideChat(id: string, cwd?: string) {
  await agentDeleteSession(id, cwd);
  useSessionsStore.getState().remove(id);
  useSessionStore.getState().dropSessionCache(id);
}

export function closeWorkspaceSideChat(
  parentId: string, threadId: string, cwd?: string, deleteSession: DeleteSession = deleteStandaloneSideChat,
  onClosed?: () => void,
): Promise<void> {
  const key = sideChatDraftKey(parentId, threadId);
  const pending = closingThreads.get(key);
  if (pending) return pending;

  const closing = Promise.resolve().then(async () => {
    // A first send may still be creating the native child session.
    await workByThread.get(key);
    const state = useSessionsStore.getState();
    const child = getSideChatThread(state.sideChats[parentId], threadId)?.childId;
    if (child === parentId) throw new Error("侧边聊天会话标识无效");
    if (child && !state.deletedSessionIds.includes(child)) await deleteSession(child, cwd);
    onClosed?.();
    state.removeSideChatThread(parentId, threadId);
  }).finally(() => {
    closingThreads.delete(key);
    notifySideChatActivity();
  });
  closingThreads.set(key, closing);
  notifySideChatActivity();
  return closing;
}

export function deleteSessionWithSideChats(sessionId: string, cwd: string | undefined, deleteSession: DeleteSession): Promise<void> {
  const pending = sessionDeletions.get(sessionId);
  if (pending) return pending;

  const deletion = Promise.resolve().then(async () => {
    const state = useSessionsStore.getState();
    if (state.deletedSessionIds.includes(sessionId)) return;
    for (const { id } of state.sideChats[sessionId]?.threads ?? []) {
      const key = sideChatDraftKey(sessionId, id);
      await workByThread.get(key);
      const current = getSideChatThread(useSessionsStore.getState().sideChats[sessionId], id);
      // Keep draft-only threads until the parent delete succeeds.
      if (current?.childId || closingThreads.has(key)) {
        try {
          await closeWorkspaceSideChat(sessionId, id, undefined, deleteSession);
        } catch (error) {
          throw new Error(`侧边聊天未能全部删除，主会话已保留：${friendlyError(error)}`);
        }
      }
    }
    await deleteSession(sessionId, cwd);
  }).finally(() => {
    sessionDeletions.delete(sessionId);
    useSessionsStore.getState().setSessionDeleting(sessionId, false);
    notifySideChatActivity();
  });
  sessionDeletions.set(sessionId, deletion);
  useSessionsStore.getState().setSessionDeleting(sessionId, true);
  notifySideChatActivity();
  return deletion;
}
