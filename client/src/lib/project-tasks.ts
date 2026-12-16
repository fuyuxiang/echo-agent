import type { ProjectConversation, TaskItem, ProjectMeta, AssetItem, ProjectOrganizationOrigin } from "@/stores/projects-store";
import type { TeamProjectSnapshot, TeamTask, SharedAsset } from "./team-project-client";

/** Session records remain untouched; only their project entry becomes a task. */
export function unifyProjectTasks(tasks: readonly TaskItem[], conversations: readonly ProjectConversation[]): TaskItem[] {
  const result = tasks.map(task => ({ ...task }));
  const represented = new Set(result.map(task => task.sessionId).filter(Boolean));
  for (const conversation of conversations) {
    if (represented.has(conversation.sessionId)) continue;
    let id = `session:${conversation.sessionId}`;
    while (result.some(task => task.id === id)) id = `session:${id}`;
    const origin = conversation.originShared;
    result.push({ id, title: conversation.title, sessionId: conversation.sessionId, modelId: conversation.modelId,
      sessionArchived: conversation.archived, createdAt: conversation.createdAt, source: "conversation", scope: "personal", status: "pending",
      ...(origin && { originShared: origin, sharedTasks: { [origin.account]: { projectId: origin.projectId, taskId: origin.taskId } } }),
    });
    represented.add(conversation.sessionId);
  }
  return result;
}
export interface SharedTaskLink { projectId: string; taskId?: string; requestId?: string }
export interface SharedAssetLink { projectId: string; documentId: string; familyId?: string; discussionSourceId?: string; discussionRequest?: { sourceMessageId: string; id: string } }
export interface UnifiedTask { id: string; title: string; local?: TaskItem; remote?: TeamTask; remoteId?: string; sessionId?: string; private: boolean }

export function isProjectOriginVisible(origin: ProjectOrganizationOrigin | undefined, account: string, sharedId?: string): boolean {
  return !origin || (origin.account === account && origin.projectId === sharedId);
}

function isOrganizationMessageId(id: string | undefined): boolean {
  return typeof id === "string" && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(id);
}

export function taskDiscussionSource(row: UnifiedTask, account: string, sharedId?: string) {
  if (row.remote?.sourceMessageId && sharedId) return { id: row.remote.sourceMessageId, shared: true };
  const task = row.local;
  if (!task?.sourceMessageId) return undefined;
  if (task.originShared) {
    if (!row.remote && task.originShared.account === account && task.originShared.projectId === sharedId) {
      return { id: task.sourceMessageId, shared: true };
    }
    return undefined;
  }
  // Local message IDs have a type prefix. Older shared drafts copied the
  // server's bare UUID into the same field.
  if (isOrganizationMessageId(task.sourceMessageId)) {
    return !row.remote && sharedId && task.sharedTasks?.[account]?.projectId === sharedId
      ? { id: task.sourceMessageId, shared: true } : undefined;
  }
  return { id: task.sourceMessageId, shared: false };
}
export function projectTaskRows(project: ProjectMeta, snapshot: TeamProjectSnapshot | null, account: string, legacyLinks: Record<string, string> = {}, actorId?: string, sharedId = snapshot?.id): UnifiedTask[] {
  const locals = unifyProjectTasks(project.tasks, project.conversations);
  const represented = new Set<string>();
  const executions = new Map<string, TaskItem[]>();
  const visible = locals.filter(local => {
    if (local.originShared) {
      if (!isProjectOriginVisible(local.originShared, account, sharedId)) return false;
      const link = local.sharedTasks?.[account];
      const taskId = link && link.projectId === sharedId ? link.taskId : undefined;
      if (local.source === "conversation" && taskId && snapshot?.tasks.some(task => task.id === taskId)) {
        const group = executions.get(taskId) ?? [];
        group.push(local);
        executions.set(taskId, group);
        return false;
      }
      return true;
    }
    if (local.source === "project-draft" || isOrganizationMessageId(local.sourceMessageId)) {
      return !!sharedId && local.sharedTasks?.[account]?.projectId === sharedId;
    }
    return true;
  });
  function executionFor(taskId: string) {
    const runs = snapshot?.runs?.filter(run => run.taskId === taskId && run.actorId === actorId) ?? [];
    const ownRun = runs[0];
    // After a transfer the server retains the old session ID. Only use
    // a remapped local ID when its task and execution are unambiguous.
    const candidates = executions.get(taskId) ?? [];
    const local = ownRun && (candidates.find(task => task.sessionId === ownRun.sessionId)
      ?? (runs.length === 1 && candidates.length === 1 ? candidates[0] : undefined));
    return { ownRun, local };
  }
  const rows: UnifiedTask[] = visible.map(local => {
    const link = local.sharedTasks?.[account];
    const remoteId = link && link.projectId === sharedId ? link.taskId : legacyLinks[local.id];
    const remote = snapshot?.tasks.find(task => task.id === remoteId);
    if (remote) represented.add(remote.id);
    const execution = remote && executionFor(remote.id);
    const sessionId = execution?.local?.sessionId ?? local.sessionId ?? execution?.ownRun?.sessionId;
    return { id: local.id, title: remote?.title ?? local.title, local, remote, remoteId, sessionId, private: !local.originShared && !remoteId && !(link && link.projectId === sharedId && link.requestId) };
  });
  for (const remote of snapshot?.tasks ?? []) {
    if (represented.has(remote.id)) continue;
    const { ownRun, local } = executionFor(remote.id);
    const sessionId = local?.sessionId ?? ownRun?.sessionId;
    const existing = sessionId && rows.find(row => row.sessionId === sessionId);
    if (existing) { existing.remote = remote; existing.remoteId = remote.id; existing.private = false; existing.title = remote.title; }
    else rows.push({ id: `shared:${remote.id}`, title: remote.title, local, remote, remoteId: remote.id, sessionId, private: false });
  }
  return rows;
}
export interface UnifiedAsset { id: string; name: string; local?: AssetItem; remote?: SharedAsset; previousLocals?: AssetItem[] }
export function projectAssetRows(project: ProjectMeta, snapshot: TeamProjectSnapshot | null, account: string, legacyLinks: Record<string, string> = {}, sharedId = snapshot?.id): UnifiedAsset[] {
  const represented = new Set<string>();
  const rows: UnifiedAsset[] = [];
  for (const local of project.assets) {
    if (!isProjectOriginVisible(local.originShared, account, sharedId)) continue;
    const link = local.sharedAssets?.[account];
    const remote = snapshot?.assets.find(asset => (link?.projectId === snapshot.id && ((link.familyId && asset.familyId === link.familyId) || asset.id === link.documentId)) || asset.id === legacyLinks[local.id]);
    if (remote) {
      const existing = rows.find(row => row.remote?.id === remote.id);
      if (existing) { existing.previousLocals = [...(existing.previousLocals ?? []), existing.local!]; existing.local = local; continue; }
      represented.add(remote.id);
    }
    rows.push({ id: local.id, name: remote?.title ?? local.name, local, remote });
  }
  for (const remote of snapshot?.assets ?? []) if (!represented.has(remote.id)) rows.push({ id: `shared:${remote.id}`, name: remote.title, remote });
  return rows;
}
