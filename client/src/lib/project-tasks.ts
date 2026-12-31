import type { ProjectConversation, TaskItem, ProjectMeta, AssetItem, ProjectOrganizationOrigin } from "@/stores/projects-store";
import type { TeamProjectSnapshot, TeamTask, SharedAsset, ProjectRun } from "./team-project-client";
import type { SessionSummary } from "./types";
import { projectTaskState } from "./project-workspace-model";
import type { TaskArtifact } from "./artifact-catalog";

/** Session records remain untouched; only their project entry becomes a task. */
export function unifyProjectTasks(tasks: readonly TaskItem[], conversations: readonly ProjectConversation[]): TaskItem[] {
  const result = tasks.map(task => ({ ...task }));
  const represented = new Set(result.map(task => task.sessionId).filter(Boolean));
  const ids = new Set(result.map(task => task.id));
  for (const conversation of conversations) {
    if (represented.has(conversation.sessionId)) continue;
    let id = `session:${conversation.sessionId}`;
    while (ids.has(id)) id = `session:${id}`;
    ids.add(id);
    const origin = conversation.originShared;
    result.push({ id, title: conversation.title, sessionId: conversation.sessionId, modelId: conversation.modelId,
      sessionArchived: conversation.archived, createdAt: conversation.createdAt, source: "conversation", scope: "personal", status: "pending",
      ...(origin && { originShared: origin }),
      ...(origin?.taskId && { sharedTasks: { [origin.account]: { projectId: origin.projectId, taskId: origin.taskId } } }),
    });
    represented.add(conversation.sessionId);
  }
  return result;
}
export interface SharedTaskLink { projectId: string; taskId?: string; requestId?: string }
export interface SharedAssetLink { projectId: string; documentId: string; familyId?: string; discussionSourceId?: string; reviewCopy?: boolean; discussionRequest?: { sourceMessageId: string; id: string; forReview?: boolean } }
export interface UnifiedTask {
  id: string; title: string; local?: TaskItem; remote?: TeamTask; remoteId?: string; sessionId?: string; private: boolean;
  dependencyStatus?: { total: number; completed: number; issue?: string };
  needsDeliveryCheck?: boolean;
  executionExpired?: boolean;
}

/** A return, handoff or resubmission can happen on another device while this one is offline. */
export function deliveryIsCurrent(local: TaskItem, remote?: TeamTask) {
  const receipt = local.deliveryReceipt;
  if (!local.originShared || !remote || !receipt || receipt.taskId !== remote.id) return false;
  return (receipt.status === remote.status && receipt.revision === remote.revision)
    || (receipt.status === "review" && remote.status === "accepted" && remote.revision === receipt.revision + 1);
}

function projectSharedDelivery(row: UnifiedTask) {
  const { local, remote } = row;
  if (row.private || !local?.delivery || deliveryIsCurrent(local, remote)) return;
  // Keep the persisted record for the original scope but never send it to a dependent execution.
  row.local = { ...local, delivery: undefined };
  if (remote?.status === "accepted" && local.originShared) row.needsDeliveryCheck = true;
}

/** Resolve only visible identity links. A missing or cyclic dependency can never satisfy a gate. */
function resolveDependencies(rows: UnifiedTask[], summaries: readonly SessionSummary[]) {
  if (!rows.some(row => row.local?.dependencyIds?.length)) return;
  const sessions = new Map(summaries.map(s => [s.sessionId, s]));
  const byId = new Map(rows.map(row => [row.id, row]));
  const next = new Map<string, UnifiedTask[]>();
  const pending = new Map<UnifiedTask, number>();
  const queue: UnifiedTask[] = [];
  for (const row of rows) {
    const ids = new Set(row.local?.dependencyIds);
    if (!ids.size) { queue.push(row); continue; }
    const status: NonNullable<UnifiedTask["dependencyStatus"]> = { total: ids.size, completed: 0 };
    row.dependencyStatus = status;
    let remaining = 0;
    for (const id of ids) {
      const parent = byId.get(id);
      if (!parent || parent.private !== row.private) {
        status.issue = "前置任务已移除或不可访问，请重新核对分工";
        continue;
      }
      const children = next.get(id) ?? [];
      children.push(row);
      next.set(id, children);
      remaining++;
    }
    if (remaining) pending.set(row, remaining);
    else queue.push(row);
  }
  for (const row of queue) {
    const state = projectTaskState(row, row.sessionId ? sessions.get(row.sessionId) : undefined);
    for (const child of next.get(row.id) ?? []) {
      const gate = child.dependencyStatus!;
      if (row.dependencyStatus?.issue || ["blocked", "failed", "stopped", "unknown", "syncing"].includes(state)) {
        gate.issue ??= "前置任务「" + row.title + "」需要处理";
      } else if (state === "completed" && !taskIsWaiting(row) && (!child.remote?.dependencyIds || row.remote?.publishedDocument)) gate.completed++;
      const remaining = pending.get(child)! - 1;
      if (!remaining) { pending.delete(child); queue.push(child); }
      else pending.set(child, remaining);
    }
  }
  for (const row of pending.keys()) row.dependencyStatus!.issue = "存在循环依赖，请重新核对前置任务";
}

export function taskIsWaiting(row: UnifiedTask): boolean {
  const gate = row.dependencyStatus;
  return !!row.remote?.dependencyIssue || !!gate && (!!gate.issue || gate.completed < gate.total);
}

/** A catalog refresh can touch every updatedAt. Only receipt times identify new work after a return. */
export function projectReviewOutputs(row: UnifiedTask, outputs: readonly TaskArtifact[], snapshot: TeamProjectSnapshot | null, actor?: string) {
  if (!row.sessionId || row.local?.delivery && (row.private || row.local.originShared)) return [];
  if (!row.private) {
    const last = snapshot?.runs?.filter(run => run.taskId === row.remote?.id).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (!actor || !last || last.sessionId !== row.sessionId || last.actorId !== actor || last.status !== "completed") return [];
  }
  const returned = row.private && (row.local?.returnedAt ?? row.local?.reviewHistory?.slice().reverse().find(entry => entry.action === "returned")?.at);
  return outputs.filter(file => file.sessionId === row.sessionId && file.status === "completed" && !file.removed
    && (file.kind !== "observed_output" || file.outputSource === "receipt" && file.verifiedOutput)
    && !file.pendingVerification && (!returned || !!file.producedAt && file.producedAt > Date.parse(returned)));
}

export function sameTaskOutput(a: TaskArtifact, b: TaskArtifact) {
  return a.sessionId === b.sessionId && a.id === b.id && a.path === b.path && a.toolCallId === b.toolCallId
    && a.updatedAt === b.updatedAt && a.producedAt === b.producedAt && a.authorizationPath === b.authorizationPath;
}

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
export function projectTaskRows(project: ProjectMeta, snapshot: TeamProjectSnapshot | null, account: string, legacyLinks: Record<string, string> = {}, actorId?: string, sharedId = snapshot?.id, summaries: readonly SessionSummary[] = []): UnifiedTask[] {
  if (snapshot && snapshot.id !== sharedId) snapshot = null;
  const locals = unifyProjectTasks(project.tasks, project.conversations);
  const remoteTasks = new Map(snapshot?.tasks.map(task => [task.id, task]));
  const ownedRuns = new Map<string, ProjectRun[]>();
  for (const run of snapshot?.runs ?? []) {
    if (!actorId || run.actorId !== actorId) continue;
    const group = ownedRuns.get(run.taskId) ?? [];
    group.push(run);
    ownedRuns.set(run.taskId, group);
  }
  const represented = new Set<string>();
  const executions = new Map<string, TaskItem[]>();
  const visible = locals.filter(local => {
    if (local.originShared) {
      if (!isProjectOriginVisible(local.originShared, account, sharedId)) return false;
      const link = local.sharedTasks?.[account];
      const taskId = link && link.projectId === sharedId ? link.taskId : undefined;
      // A successful team snapshot omits work whose evidence is no longer
      // visible. A cached task title must not make that work visible again.
      if (snapshot?.taskDependencies && taskId && !remoteTasks.has(taskId)) return false;
      if (local.source === "conversation" && taskId && remoteTasks.has(taskId)) {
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
    const remote = remoteTasks.get(taskId);
    const lease = remote?.activeExecution;
    const candidates = executions.get(taskId) ?? [];
    if (remote?.executionBusy && lease && lease.actorId === actorId && lease.expiresAt > Date.now()) {
      // An acknowledged lease can exist before the first run. Only match a
      // local conversation already bound to this project, account and task.
      return { local: candidates.find(item => item.sessionId === lease.sessionId) };
    }
    const runs = ownedRuns.get(taskId) ?? [];
    const ownRun = runs.reduce<ProjectRun | undefined>((last, run) =>
      !last || run.updatedAt > last.updatedAt ? run : last, undefined);
    // After a transfer the server retains the old session ID. Only use
    // a remapped local ID when its task and execution are unambiguous.
    const local = ownRun && (candidates.find(task => task.sessionId === ownRun.sessionId)
      ?? (runs.length === 1 && candidates.length === 1 ? candidates[0] : undefined));
    return { ownRun, local };
  }
  const rows: UnifiedTask[] = visible.map(local => {
    const link = local.sharedTasks?.[account];
    const personalInTeam = local.source === "conversation" && !!local.originShared && !local.sharedTasks;
    const remoteId = personalInTeam ? undefined : link && link.projectId === sharedId ? link.taskId : legacyLinks[local.id];
    const remote = remoteId ? remoteTasks.get(remoteId) : undefined;
    if (remote) represented.add(remote.id);
    const execution = remote && executionFor(remote.id);
    const sessionId = execution?.local?.sessionId ?? execution?.ownRun?.sessionId ?? local.sessionId;
    return { id: local.id, title: remote?.title ?? local.title, local, remote, remoteId, sessionId, private: personalInTeam || !local.originShared && !remoteId && !(link && link.projectId === sharedId && link.requestId) };
  });
  const bySession = new Map(rows.map(row => [row.sessionId, row]));
  for (const remote of snapshot?.tasks ?? []) {
    if (represented.has(remote.id)) continue;
    const { ownRun, local } = executionFor(remote.id);
    const sessionId = local?.sessionId ?? ownRun?.sessionId;
    const existing = sessionId && bySession.get(sessionId);
    if (existing) { existing.remote = remote; existing.remoteId = remote.id; existing.private = false; existing.title = remote.title; }
    else rows.push({ id: `shared:${remote.id}`, title: remote.title, local, remote, remoteId: remote.id, sessionId, private: false });
  }
  // A colleague may never have opened the originating discussion on this device.
  // Map shared IDs onto the existing local rows without writing another user's
  // work into the local task table or projecting private fields into the team.
  if (snapshot?.taskDependencies) {
    const localIds = new Map(rows.filter(r => r.remote).map(r => [r.remote!.id, r.id]));
    for (const row of rows) {
      const task = row.remote;
      if (!task || !task.assignmentId && !task.dependencyIds && !task.inputResources) continue;
      const prior = row.local?.originShared ? row.local : undefined;
      row.local = {
        ...prior, id: row.id, title: task.title, scope: "shared", status: prior?.status ?? "pending",
        source: prior?.source ?? "assignment", description: task.description, acceptance: task.acceptance,
        originShared: { account, projectId: snapshot.id }, sharedTasks: { [account]: { projectId: snapshot.id, taskId: task.id } },
        assigneeId: task.assigneeId ?? undefined, reviewerId: task.reviewerId, executor: task.executor,
        creatorId: task.creatorId, expertIds: task.expertIds, collaboratorIds: task.collaboratorIds,
        assignmentId: task.assignmentId, assignmentItemId: task.assignmentItemId, assignmentSources: task.assignmentSources, dueAt: task.dueAt,
        expectedOutputs: task.expectedOutputs, sourceMessageIds: task.sourceMessageIds,
        sourceMessageId: task.sourceMessageId ?? task.sourceMessageIds?.[0], sessionId: row.sessionId,
        dependencyIds: task.dependencyIds?.map(id => localIds.get(id) ?? `shared:${id}`),
        inputResources: task.inputResources, inputRevisions: undefined, delivery: undefined,
      };
    }
  }
  for (const row of rows) {
    const task = row.remote;
    if (snapshot?.executionLeases && task?.assignmentId && task.status === "in_progress"
      && !task.executionBusy && !snapshot.runs?.some(run => run.taskId === task.id && run.status === "running" && !run.executionExpired)) {
      row.executionExpired = true;
    }
    projectSharedDelivery(row);
  }
  resolveDependencies(rows, summaries);
  return rows;
}
/** Deduplicate only the same execution and tool receipt. Later revisions remain visible. */
export function unarchivedProjectOutputs(outputs: readonly TaskArtifact[], assets: readonly AssetItem[]) {
  const archived = new Set(assets.filter(asset => asset.sourceSessionId).map(asset =>
    JSON.stringify([asset.sourceSessionId, asset.sourcePath, asset.sourceUpdatedAt, asset.sourceToolCallId])));
  return outputs.filter(output => !archived.has(JSON.stringify([
    output.sessionId, output.path, output.producedAt ?? output.updatedAt, output.toolCallId,
  ])));
}

export interface UnifiedAsset { id: string; name: string; local?: AssetItem; remote?: SharedAsset; previousLocals?: AssetItem[] }
export function projectAssetRows(project: ProjectMeta, snapshot: TeamProjectSnapshot | null, account: string, legacyLinks: Record<string, string> = {}, sharedId = snapshot?.id): UnifiedAsset[] {
  const represented = new Map<string, UnifiedAsset>();
  const remoteById = new Map(snapshot?.assets.map(asset => [asset.id, asset]));
  const byFamily = new Map(snapshot?.assets.map(asset => [asset.familyId, asset]));
  const rows: UnifiedAsset[] = [];
  for (const local of project.assets) {
    if (!isProjectOriginVisible(local.originShared, account, sharedId)) continue;
    const link = local.sharedAssets?.[account];
    const linked = link && link.projectId === snapshot?.id
      ? (link.familyId ? byFamily.get(link.familyId) : undefined) ?? remoteById.get(link.documentId) : undefined;
    const remote = linked ?? remoteById.get(legacyLinks[local.id]);
    const existing = remote && represented.get(remote.id);
    if (existing) {
      (existing.previousLocals ??= []).push(existing.local!);
      existing.local = local;
      continue;
    }
    const row = { id: local.id, name: remote?.title ?? local.name, local, remote };
    if (remote) represented.set(remote.id, row);
    rows.push(row);
  }
  for (const remote of snapshot?.assets ?? []) if (!represented.has(remote.id)) rows.push({ id: `shared:${remote.id}`, name: remote.title, remote });
  return rows;
}
