import { invoke } from "@tauri-apps/api/core";
import { flushProjectPersistence, useProjectsStore, type ProjectMeta, type TaskItem } from "@/stores/projects-store";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { assignmentTasks, parseAssignment, sourceDocuments, validateAssignment, validateProjectDependencies, type AssignmentContext, type AssignmentItem } from "./project-assignment";
import { readLocalProjectConversation, type ProjectChatMessage, type ProjectConversationPage } from "./project-conversation";
import { projectSharingAccount, sharedProjectId } from "./project-sharing";
import { canEditTeamProject, captureTeamProjectOperation, projectCollaborationCapabilities, projectConnectionIssue, teamProjectRequest, type TeamProjectSnapshot } from "./team-project-client";
import { loadTeamProjectSnapshot, type ProjectWorkspace } from "./use-project-workspace";
import { isQuotaBlocking, loadQuotaConfig, loadUsage } from "./usage-quota";

export interface AssignmentScope {
  account: string;
  project: ProjectMeta;
  sharedId?: string;
  workspace: ProjectWorkspace;
  modelId?: string;
  assertCurrent: () => void;
}

export function assignmentKey(sources: ProjectChatMessage[], account: string, sharedId?: string) {
  // Stable for repeated extraction after a restart. The local project already partitions the catalogue.
  return JSON.stringify([sharedId ? [account, sharedId] : null, sources.map(m => [m.id, m.revision ?? 1])]);
}

/** The local assignment key contains an account scope. Other devices use the
 * shared receipt and its exact source revisions, never a title or display name. */
export function confirmedAssignmentTask(snapshot: TeamProjectSnapshot | null, sharedId: string | undefined, messages: ProjectChatMessage[]) {
  if (!sharedId || snapshot?.id !== sharedId || !messages.length) return undefined;
  const revisions = new Map(messages.map(message => [message.id, message.revision ?? 1]));
  return snapshot.tasks.find(task => task.assignmentId && task.assignmentSources?.length === revisions.size
    && task.assignmentSources.every(source => revisions.get(source.id) === source.revision))?.id;
}

function currentProject(scope: AssignmentScope) {
  scope.assertCurrent();
  const project = useProjectsStore.getState().projects.find(p => p.id === scope.project.id);
  if (!project || project.cwd !== scope.project.cwd || project.createdAt !== scope.project.createdAt) {
    throw new Error("项目或工作目录已变化，请重新提取。");
  }
  if (scope.sharedId && (scope.workspace.snapshot?.id !== scope.sharedId || !canEditTeamProject(scope.workspace.snapshot.role)
    || sharedProjectId(project, scope.account) !== scope.sharedId
    || projectSharingAccount(useOrgSessionStore.getState().session) !== scope.account)) {
    throw new Error("共享项目关联已变化，请重新打开项目。");
  }
  return project;
}

/** Re-read the selected revisions and bound experts. A loaded page can be stale even on the same account. */
async function verifySources(scope: AssignmentScope, context: AssignmentContext) {
  const { sharedId } = scope;
  const identity = sharedId ? captureTeamProjectOperation() : undefined;
  const pending = new Map(context.sources.map(m => [m.id, m]));
  if (!pending.size || pending.size > 20 || pending.size !== context.sources.length) throw new Error("请选取 1 至 20 条不同的消息。");
  sourceDocuments(context.sources);
  let experts: ProjectConversationPage["experts"] = [];
  let localDocumentIds: string[] | undefined;
  while (pending.size) {
    currentProject(scope);
    const source = [...pending.values()].sort((a, b) => b.sequence - a.sequence)[0];
    const before = source.sequence + 1;
    const page = sharedId
      ? await teamProjectRequest<ProjectConversationPage>("conversation", sharedId, { before }, undefined, identity)
      : await readLocalProjectConversation(scope.project.id, before, false);
    identity?.assertCurrent();
    currentProject(scope);
    experts = page.experts;
    localDocumentIds = page.localDocumentIds;
    if (!page.messages.some(m => m.id === source.id)) throw new Error("原讨论不可访问，请重新选择。");
    for (const m of page.messages) {
      const expected = pending.get(m.id);
      if (!expected) continue;
      if (m.missingDocuments) throw new Error("部分消息引用的资料已移除，请重新选择。");
      if (m.retracted || ("withdrawn" in m && m.withdrawn) || (m.revision ?? 1) !== (expected.revision ?? 1)
        || m.text !== expected.text || m.author.id !== expected.author.id || m.author.kind === "system") {
        throw new Error("所选消息已编辑或撤回，请重新选择。");
      }
      const documents = sourceDocuments([m]);
      const selected = sourceDocuments([expected]);
      if (documents.length !== selected.length || selected.some(doc =>
        !documents.some(live => live.id === doc.id && live.title === doc.title && live.version === doc.version))) {
        throw new Error("所选讨论的资料或版本已变化，请重新选择。");
      }
      pending.delete(m.id);
    }
  }
  return { experts: experts.filter(e => e.mode !== "paused").map(e => ({ id: e.id, name: e.name, kind: "expert" as const })), localDocumentIds };
}

const sourceRevisions = (context: AssignmentContext) => context.sources.map(m => ({ id: m.id, revision: m.revision ?? 1 }));

export async function proposeAssignment(scope: AssignmentScope, context: AssignmentContext) {
  const { sharedId, modelId, project } = scope;
  currentProject(scope);
  let body: string;
  if (sharedId) {
    const identity = captureTeamProjectOperation();
    await verifySources(scope, context);
    const caps = await projectCollaborationCapabilities(identity);
    identity.assertCurrent();
    currentProject(scope);
    if (!caps.assignmentBatches || !caps.taskIdentity || !caps.projectConversation) {
      throw new Error("当前组织服务尚未支持提取任务分工，可手动整理所选消息。");
    }
    // The server re-reads precisely these revisions using the live project audience and its approved model.
    const response = await teamProjectRequest<{ tasks: unknown[]; projectRevision: number }>(
      "planAssignments", sharedId, { sources: sourceRevisions(context) }, undefined, identity);
    identity.assertCurrent();
    currentProject(scope);
    const latest = await loadTeamProjectSnapshot(sharedId, identity);
    if (latest.revision !== response?.projectRevision || !canEditTeamProject(latest.role)) {
      throw new Error("项目内容或权限已变化，请刷新后重新提取。");
    }
    body = JSON.stringify({ tasks: response.tasks });
  } else {
    if (!modelId) throw new Error("请先选择可用的项目模型，或手动整理分工。");
    if (isQuotaBlocking(loadUsage(), loadQuotaConfig())) throw new Error("本机模型用量已达限额，可先手动整理分工。");
    await flushProjectPersistence();
    currentProject(scope);
    body = await invoke<string>("project_conversation_plan_tasks", {
      projectId: project.id, modelId,
      sources: sourceRevisions(context),
    });
  }
  currentProject(scope);
  return parseAssignment(body, context);
}

async function checkBeforeCommit(scope: AssignmentScope, context: AssignmentContext, items: AssignmentItem[]) {
  const { sharedId } = scope;
  const { experts, localDocumentIds } = await verifySources(scope, context);
  if (!sharedId) {
    const project = currentProject(scope);
    const documents = context.documents.filter(doc => localDocumentIds?.includes(doc.id) && project.assets.some(asset => asset.id === doc.id && asset.name === doc.title
      && !asset.originShared && asset.fileRevision === scope.project.assets.find(original => original.id === doc.id)?.fileRevision));
    validateAssignment(items, { ...context, experts, documents });
    return false;
  }
  const identity = captureTeamProjectOperation();
  const caps = await projectCollaborationCapabilities(identity);
  identity.assertCurrent();
  currentProject(scope);
  if (!caps.taskIdentity || !caps.projectConversation) throw new Error("组织服务需升级才能从讨论分配协作任务。");
  const snapshot = await loadTeamProjectSnapshot(sharedId, identity);
  currentProject(scope);
  if (!canEditTeamProject(snapshot.role)) throw new Error("当前角色不能创建协作任务。");
  const people = context.people.filter(person => snapshot.members.some(member => person.id === member.userId
    && member.status === "active" && member.displayName === person.name && canEditTeamProject(member.role)));
  const documents = snapshot.assets.filter(file => file.status === "ready" && (!file.currentDocumentId || file.currentDocumentId === file.id)).map(file => ({ id: file.id, version: file.version, title: file.title }));
  validateAssignment(items, { ...context, people, experts, documents });
  if (!caps.assignmentBatches && (snapshot.assignmentBatches || scope.workspace.snapshot?.assignmentBatches)) {
    throw new Error("组织分工服务已变化，请刷新后重试。");
  }
  return !!caps.assignmentBatches;
}

// Older clients saved SHA-256 hex as a request ID. Preserve that identity in
// a deterministic UUIDv8 for services which strictly validate UUIDs.
export function requestUuid(value?: string) {
  if (!value || !/^[a-f0-9]{64}$/i.test(value)) return value;
  const variant = ((parseInt(value[16], 16) & 3) | 8).toString(16);
  return [value.slice(0, 8), value.slice(8, 12), "8" + value.slice(13, 16), variant + value.slice(17, 20), value.slice(20, 32)].join("-");
}

async function stableRequestId(key: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return requestUuid(Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join(""))!;
}

function assignmentRequest(task: TaskItem, account: string) {
  return {
    title: task.title, description: task.description ?? "", acceptance: task.acceptance ?? "",
    sourceMessageId: task.sourceMessageId, assigneeId: task.assigneeId, clientRequestId: requestUuid(task.sharedTasks?.[account]?.requestId),
  };
}

// A second renderer of the same account confirming the same work must issue
// the same server request, even when it has a different local project ID.
async function setSharedRequestIds(batch: TaskItem[], account: string) {
  for (const [index, task] of batch.entries()) {
    const link = task.sharedTasks?.[account];
    if (!link) throw new Error("共享任务关联不可用。");
    const { clientRequestId: _ignored, ...fields } = assignmentRequest(task, account);
    const key = JSON.stringify(["project-assignment-v1", task.assignmentId, task.creatorId, index, fields]);
    link.requestId = await stableRequestId(key);
  }
}

const assigning = new Map<string, Promise<Map<string, string>>>();

export async function commitAssignment(scope: AssignmentScope, context: AssignmentContext, items: AssignmentItem[], retryId?: string) {
  currentProject(scope);
  const key = JSON.stringify([useOrgSessionStore.getState().boundaryRevision, scope.project.id,
    assignmentKey(context.sources, scope.account, scope.sharedId), retryId]);
  const pending = assigning.get(key);
  if (pending) return pending;
  const request = writeAssignment(scope, context, items, retryId);
  assigning.set(key, request);
  try { return await request; }
  finally { assigning.delete(key); }
}

async function writeAssignment(scope: AssignmentScope, context: AssignmentContext, items: AssignmentItem[], retryId?: string) {
  const { project, sharedId, account } = scope;
  const identity = sharedId ? captureTeamProjectOperation() : undefined;
  const actorId = sharedId ? useOrgSessionStore.getState().session?.user?.id : "self";
  if (!actorId) throw new Error("请先登录组织账户。");
  const assignmentId = assignmentKey(context.sources, account, sharedId);
  const saved = () => currentProject(scope).tasks.filter(task => task.assignmentId === assignmentId);
  const existing = saved();
  if (retryId && !existing.some(task => task.id === retryId)) throw new Error("待重试的任务已移除，请刷新。");
  if (existing.length && (!sharedId || existing.every(task => task.sharedTasks?.[account]?.taskId))) {
    if (useProjectsStore.getState().persistError) await useProjectsStore.getState().retryPersist();
    return new Map<string, string>();
  }
  // A retry validates the original saved input, never a newly edited proposal.
  validateProjectDependencies(existing);
  const pending = existing.filter(task => (!retryId || retryId === task.id) && !task.sharedTasks?.[account]?.taskId);
  if (existing.length && !pending.length) {
    await useProjectsStore.getState().addAssignment(project.id, existing);
    return new Map<string, string>();
  }
  const structured = await checkBeforeCommit(scope, context, !existing.length ? items : pending.map(task => ({
    id: task.id, title: task.title, description: task.description ?? "", acceptance: task.acceptance ?? "",
    assigneeId: task.assigneeId ?? "", reviewerId: task.reviewerId ?? "", dueAt: task.dueAt ?? "",
    sourceMessageIds: task.sourceMessageIds ?? [], inputResources: task.inputResources ?? [],
    expertIds: task.expertIds ?? [], executor: task.executor ?? "human", expectedOutputs: task.expectedOutputs ?? "",
    dependencyIds: [], // Whole saved graph was checked above, including the successful predecessors.
  })));
  currentProject(scope);
  const batch = existing.length ? existing : assignmentTasks(items, context, { sharedId, account, actorId, assignmentId, structured });
  // Already-persisted, partially synchronized legacy batches keep their original
  // per-task keys. A new batch is committed atomically before caching the links.
  if (sharedId && identity && structured && !existing.length) {
    const clientRequestId = await stableRequestId(JSON.stringify(["project-assignment-v2", sharedId, actorId, sourceRevisions(context)]));
    identity.assertCurrent();
    currentProject(scope);
    const receipt = await scope.workspace.mutate<{ id: string; tasks: { itemId: string; id: string }[] }>(
      "createAssignments", { clientRequestId, sources: sourceRevisions(context), tasks: items });
    identity.assertCurrent();
    currentProject(scope);
    const rows = Array.isArray(receipt?.tasks) ? receipt.tasks : [];
    const links = new Map(rows.map(row => [row?.itemId, row?.id]));
    if (!receipt?.id || rows.length !== items.length || new Set(links.values()).size !== items.length
      || items.some(item => !links.get(item.id) || typeof links.get(item.id) !== "string")) {
      throw new Error("分工回执不完整，请刷新或重试同一分工。");
    }
    for (const task of batch) {
      task.sharedTasks = { [account]: { projectId: sharedId, requestId: clientRequestId, taskId: links.get(task.assignmentItemId!)! } };
    }
    await useProjectsStore.getState().addAssignment(project.id, batch);
    identity.assertCurrent();
    currentProject(scope);
    await scope.workspace.refresh();
    return new Map<string, string>();
  }
  if (sharedId && !existing.length) await setSharedRequestIds(batch, account);
  if (!sharedId && !existing.length) {
    const assets = new Map(project.assets.map(a => [a.id, a.fileRevision]));
    for (const task of batch) task.inputRevisions = Object.fromEntries((task.inputResources ?? []).flatMap(input => {
      const revision = assets.get(input.id);
      return revision ? [[input.id, revision]] : [];
    }));
  }
  currentProject(scope);
  await useProjectsStore.getState().addAssignment(project.id, batch);
  const failures = new Map<string, string>();
  if (sharedId && identity) {
    let permissionError: string | undefined;
    for (const task of saved()) {
      if (retryId && task.id !== retryId) continue;
      const link = task.sharedTasks?.[account];
      if (link?.taskId) continue;
      identity.assertCurrent();
      currentProject(scope);
      if (!link?.requestId || link.projectId !== sharedId) throw new Error("共享任务关联已变化，请刷新。");
      if (permissionError) { failures.set(task.id, permissionError); continue; }
      try {
        const created = await scope.workspace.mutate<{id: string}>("createTask", assignmentRequest(task, account));
        identity.assertCurrent();
        if (!created?.id || !saved().some(t => t.id === task.id && t.sharedTasks?.[account]?.requestId === link.requestId)) {
          throw new Error("创建结果尚未确认，请重试同步同一任务。");
        }
        await useProjectsStore.getState().linkSharedTask(project.id, task.id, account, { ...link, taskId: created.id });
      } catch (error) {
        identity.assertCurrent();
        currentProject(scope);
        const message = String(error).replace(/^Error:\s*/, "");
        failures.set(task.id, message);
        const issue = projectConnectionIssue(message);
        if (issue === "access" || issue === "sign-in" || issue === "deleted") permissionError = "项目权限已变化，未提交。请重新核对权限。";
      }
    }
    await scope.workspace.refresh();
  }
  currentProject(scope);
  return failures;
}
