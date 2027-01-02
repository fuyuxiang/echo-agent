import { invoke } from "@tauri-apps/api/core";
import { isTauriAvailable } from "./tauri-kb-reader";
import { collectSessionArtifacts, isTemporaryWorkFile, type SessionArtifact } from "@/lib/session-artifacts";
import type { ChatMessage, SessionTranscript } from "@/stores/session-store";
import type { DocumentExportReceipt } from "@/lib/document-export";
import { artifactFileKey, sessionPlanOwner } from "./artifact-file-key";

export interface TaskArtifact extends SessionArtifact {
  sessionId: string;
  sessionTitle: string;
  cwd: string;
  updatedAt: number;
  canonicalPath?: string;
}

const STORAGE_KEY = "echoagent.task-artifacts.v1";
export const ARTIFACT_CATALOG_EVENT = "echoagent:artifact-catalog-changed";

/** Keep output-producing tools and reject obvious read/search-only paths. */
export function isTaskArtifact(artifact: SessionArtifact, cwd?: string): boolean {
  if (artifact.pendingVerification || artifact.removed || artifact.status !== "completed") return false;
  if (artifact.kind === "observed_output" && artifact.outputSource !== "receipt") return false;
  if (sessionPlanOwner(artifact.path, cwd) || isTemporaryWorkFile(artifact, cwd)) return false;
  if (artifact.verifiedOutput) return true;
  const label = `${artifact.kind} ${artifact.title}`.toLowerCase();
  if (/\b(read|open|view|list|search|find|grep|glob|stat)\b/.test(label)) {
    return false;
  }
  return /\b(write|edit|create|apply[_ -]?patch|save|export|generate|move|rename|copy|download)\b/.test(label);
}

export function taskArtifactsFromMessages(
  sessionId: string,
  sessionTitle: string,
  cwd: string,
  messages: ChatMessage[],
  updatedAt = Date.now(),
  catalog: SessionArtifact[] = [],
): TaskArtifact[] {
  return collectSessionArtifacts(messages, cwd, catalog)
    .filter(artifact => isTaskArtifact(artifact, cwd))
    .map((artifact) => ({ ...artifact, sessionId, sessionTitle, cwd, updatedAt }));
}

export function loadTaskArtifacts(): TaskArtifact[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((item): item is TaskArtifact =>
        !!item
        && typeof item === "object"
        && typeof item.path === "string"
        && typeof item.sessionId === "string"
        && isTaskArtifact(item as TaskArtifact, typeof item.cwd === "string" ? item.cwd : undefined))
      : [];
  } catch {
    return [];
  }
}

/** Replace one session's catalog slice so rewinds and retries cannot leave stale duplicates. */
export function indexTaskArtifacts(
  sessionId: string,
  sessionTitle: string,
  cwd: string,
  messages: ChatMessage[],
): TaskArtifact[] {
  const existing = loadTaskArtifacts();
  const retained = existing.filter((item) => item.sessionId !== sessionId);
  const exports = existing.filter(item => item.sessionId === sessionId
    && (item.restoredCopy || item.toolCallId.startsWith("document-export:")))
    .map(item => ({...item, producedAt: item.producedAt ?? item.updatedAt}));
  const next = mergeTaskArtifacts(
    taskArtifactsFromMessages(sessionId, sessionTitle, cwd, messages, Date.now(), exports),
    retained,
  );
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent(ARTIFACT_CATALOG_EVENT));
    } catch {
      // Private mode/storage quota: live transcript results remain available.
    }
  }
  if (isTauriAvailable()) void resolveArtifactPaths(sessionId, next.filter((item) => item.sessionId === sessionId));
  return next;
}

/** Register a verified native export independently of transcript tool heuristics. */
export function registerDocumentArtifact(
  receipt: DocumentExportReceipt | {format:"html";path:string;sha256:string;byteSize:number},
  sessionId: string,
  sessionTitle: string,
  cwd: string,
): TaskArtifact {
  const artifact: TaskArtifact = {
    id: `document-export:${receipt.sha256}:${receipt.path}`,
    path: receipt.path,
    kind: "document_export",
    title: `导出 ${receipt.format.toUpperCase()}`,
    toolCallId: `document-export:${receipt.sha256}`,
    status: "completed",
    verifiedOutput: true,
    sessionId,
    sessionTitle,
    cwd,
    updatedAt: Date.now(),
    producedAt: Date.now(),
  };
  const next = mergeTaskArtifacts([artifact], loadTaskArtifacts());
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch { /* The native session history already owns this receipt. */ }
    window.dispatchEvent(new CustomEvent(ARTIFACT_CATALOG_EVENT, { detail: { sessionId, source: "document-export" } }));
  }
  return artifact;
}

export function artifactsFromTranscripts(
  transcripts: Record<string, SessionTranscript>,
  sessionMeta: Record<string, { title: string; cwd: string; updatedAt?: number }>,
): TaskArtifact[] {
  return Object.entries(transcripts).flatMap(([sessionId, transcript]) => {
    const meta = sessionMeta[sessionId];
    return taskArtifactsFromMessages(
      sessionId,
      meta?.title ?? "未命名任务",
      meta?.cwd ?? "",
      transcript.messages,
      meta?.updatedAt ?? 0,
    );
  });
}

export function mergeTaskArtifacts(...groups: TaskArtifact[][]): TaskArtifact[] {
  const byKey = new Map<string, TaskArtifact>();
  for (const group of groups) {
    for (const item of group) {
      const key = `${item.sessionId}:${artifactFileKey(item.canonicalPath ?? item.path, item.cwd)}`;
      const previous = byKey.get(key);
      const previousTime = previous?.producedAt ?? previous?.updatedAt ?? 0;
      const itemTime = item.producedAt ?? item.updatedAt;
      const latest = !previous || itemTime >= previousTime ? item : previous;
      byKey.set(key, !latest.restoredCopy && (previous?.restoredCopy || item.restoredCopy)
        ? { ...latest, restoredCopy: true } : latest);
    }
  }
  return [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

const identityGeneration = new Map<string, number>();
async function resolveArtifactPaths(sessionId: string, items: TaskArtifact[]): Promise<void> {
  const generation = (identityGeneration.get(sessionId) ?? 0) + 1;
  identityGeneration.set(sessionId, generation);
  const resolved: TaskArtifact[] = [];
  for (const item of items) {
    if (identityGeneration.get(sessionId) !== generation) return;
    try {
      const path = /^(?:[/\\]|[a-z]:)/i.test(item.path) ? item.path : `${item.cwd}/${item.path}`;
      const identity = await invoke<{ canonicalPath: string }>("filesystem_resource_identity", { path, directory: false });
      resolved.push({ ...item, canonicalPath: identity.canonicalPath });
    } catch { resolved.push(item); } // Deleted/offline outputs retain their original identity.
  }
  if (identityGeneration.get(sessionId) !== generation) return;
  // An async identity response must not replace a newer session snapshot or
  // resurrect outputs removed by rewind. Enrich only rows that still match.
  const current = loadTaskArtifacts();
  const next = mergeTaskArtifacts(current.map(item => {
    if (item.sessionId !== sessionId) return item;
    return resolved.find(old => old.id === item.id && old.path === item.path && old.updatedAt === item.updatedAt) ?? item;
  }));
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent(ARTIFACT_CATALOG_EVENT));
  } catch { /* The live transcript remains available. */ }
}

export interface DurableSessionExport {
  receipt: Omit<DocumentExportReceipt, "format"> & { format: string };
  title: string;
  createdAt: number;
}

export async function loadObservedOutputs(sessionId: string): Promise<SessionArtifact[]> {
  if (!("__TAURI_INTERNALS__" in window)) return [];
  const changes = await invoke<{ path: string; promptId: string; size: number; producedAt: number; removed: boolean; source?: "observation" | "receipt"; pendingVerification?: boolean }[]>(
    "session_output_changes", { sessionId });
  return (changes ?? []).filter(row => !sessionPlanOwner(row.path)).map(({ pendingVerification, source, ...row }): SessionArtifact => ({
    ...row, id: row.path, title: row.path.split(/[\\/]/).pop() ?? row.path,
    kind: "observed_output", status: "completed",
    outputSource: source,
    ...(source === "receipt" && !pendingVerification && !row.removed ? { verifiedOutput: true } : { pendingVerification: true }),
    toolCallId: "output:" + row.promptId,
  }));
}

/** Read the native session history; the local catalog is a search cache only. */
export async function loadSessionDocumentArtifacts(sessionId: string): Promise<SessionArtifact[]> {
  const entries = await invoke<DurableSessionExport[]>("session_exports_list", { sessionId });
  return (entries ?? []).map(({ receipt, title, createdAt }) => ({
    id: `document-export:${receipt.sha256}:${receipt.path}`,
    path: receipt.path, kind: "document_export", title: `${title} · ${receipt.format.toUpperCase()}`,
    toolCallId: `document-export:${receipt.sha256}`, status: "completed", verifiedOutput: true,
    producedAt: createdAt,
  }));
}

/** Restore only the clicked manual export's exact-file capability after restart. */
export async function authorizeDocumentArtifact(sessionId: string, artifact: SessionArtifact): Promise<void> {
  // Native filesystem checks already scope restored copies to the validated backup directory.
  if (artifact.restoredCopy || artifact.kind !== "document_export" || !artifact.toolCallId.startsWith("document-export:")) return;
  await invoke("session_export_authorize", {
    sessionId, path: artifact.authorizationPath ?? artifact.path, sha256: artifact.toolCallId.slice("document-export:".length),
  });
}

/** Recover native exports independently of localStorage and loaded transcripts. */
export async function loadDocumentArtifactCatalog(): Promise<TaskArtifact[]> {
  const entries = await invoke<(DurableSessionExport & { sessionId: string; sessionTitle: string; cwd: string })[]>("session_exports_catalog");
  return (entries ?? []).map(({ receipt, title, createdAt, sessionId, sessionTitle, cwd }) => ({
    id: `document-export:${receipt.sha256}:${receipt.path}`, path: receipt.path,
    kind: "document_export", title: `${title} · ${receipt.format.toUpperCase()}`,
    toolCallId: `document-export:${receipt.sha256}`, status: "completed", verifiedOutput: true,
    updatedAt: createdAt, sessionId, sessionTitle, cwd,
    producedAt: createdAt,
  }));
}
