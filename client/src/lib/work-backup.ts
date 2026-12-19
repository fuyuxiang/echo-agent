import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { flushProjectPersistence, hydrateProjectsFromBackend } from "@/stores/projects-store";
import { useSessionsStore } from "@/stores/sessions-store";

export type WorkBackupRequest =
  | { mode: "export"; projectId?: string; discussionId?: string; sessionIds?: string[] }
  | { mode: "import" };
export type WorkSession = { id: string; title: string; archived: boolean; organization?: boolean };
export type WorkCatalog = {
  projects: { id: string; name: string; discussion: boolean; sessions: WorkSession[]; excludedOrganizationTasks?: number }[];
  sessions: WorkSession[];
  excludedOrganizationTasks?: number;
};
export type WorkSelection = {
  all: boolean;
  projectIds: string[];
  discussionIds: string[];
  sessionIds: string[];
};
export type WorkPreview = {
  token: string;
  fileName: string;
  projects: number;
  conversations: number;
  files: number;
  added: number;
  skipped: number;
  missingFolders: string[];
  /** While locked, the other counts describe the personal portion only. */
  organizationCount?: number;
  organizationLocked?: boolean;
};
export type WorkImportResult = {
  added: number;
  skipped: number;
  sessionId?: string;
  projectId?: string;
  filesDirectory?: string;
  pendingFolders?: { id: string; name: string }[];
  refreshWarning?: string;
  sideChats?: Record<string, string | string[]>;
};

export const useWorkBackup = create<{ request: WorkBackupRequest | null; revision: number }>(() => ({
  request: null, revision: 0,
}));
export function openWorkBackup(request: WorkBackupRequest) {
  if (!useWorkBackup.getState().request) useWorkBackup.setState({ request });
}

// Draft text, model configuration and pending actions do not travel with a conversation.
function sideChatIds() {
  return Object.fromEntries(Object.entries(useSessionsStore.getState().sideChats)
    .flatMap(([parent, chat]) => {
      const childIds = chat.threads.flatMap(thread => thread.childId ? [thread.childId] : []);
      return childIds.length ? [[parent, childIds]] : [];
    }));
}

export async function listWorkRecords(): Promise<WorkCatalog> {
  await flushProjectPersistence();
  return invoke("work_backup_catalog", { sideChats: sideChatIds() });
}

export async function exportWorkBackup(selection: WorkSelection, artifactPaths: string[], password?: string): Promise<string | null> {
  await flushProjectPersistence();
  return invoke("work_backup_export", { selection, artifactPaths, sideChats: sideChatIds(), ...(password && { password }) });
}

export async function inspectWorkBackup(): Promise<WorkPreview | null> {
  await flushProjectPersistence();
  return invoke("work_backup_inspect");
}

export async function unlockWorkBackup(token: string, password: string): Promise<WorkPreview> {
  await flushProjectPersistence();
  return invoke("work_backup_unlock", { token, password });
}

export function resolveImportedExecution(sessionId: string, projectId: string, taskId: string) {
  return invoke<string | null>("work_backup_resolve_execution", { sessionId, projectId, taskId });
}

export function discardWorkPreview(token: string): Promise<void> {
  return invoke("work_backup_discard", { token });
}

async function refreshRecords() {
  try {
    await hydrateProjectsFromBackend();
  } finally {
    useWorkBackup.setState(state => ({ revision: state.revision + 1 }));
  }
}

export async function importWorkBackup(token: string): Promise<WorkImportResult> {
  await flushProjectPersistence();
  const result = await invoke<WorkImportResult>("work_backup_import", { token });
  const sessions = useSessionsStore.getState();
  const previousActive = new Map(Object.entries(sessions.sideChats).map(([parent, chat]) => [parent, chat.activeThreadId]));
  for (const [parent, children] of Object.entries(result.sideChats ?? {})) {
    for (const childId of Array.isArray(children) ? children : [children]) {
      const current = useSessionsStore.getState().sideChats[parent];
      if (current?.threads.some(thread => thread.childId === childId)) continue;
      const threadId = useSessionsStore.getState().createSideChatThread(parent);
      if (threadId) useSessionsStore.getState().updateSideChatThread(parent, threadId, { childId });
    }
    const activeThreadId = previousActive.get(parent);
    if (activeThreadId) useSessionsStore.getState().setActiveSideChatThread(parent, activeThreadId);
  }
  try {
    await refreshRecords();
    return result;
  } catch {
    // The native merge has committed. Do not encourage replaying the archive.
    return { ...result, refreshWarning: "记录已导入，项目列表暂时无法刷新。请重启应用后查看。" };
  }
}

export async function linkWorkFolder(projectId: string, cwd: string): Promise<void> {
  await flushProjectPersistence();
  await invoke("work_backup_link_folder", { projectId, cwd });
  try {
    await refreshRecords();
  } catch {
    throw new Error("文件夹已关联，请重启应用刷新项目列表。");
  }
}
