import { flushProjectPersistence, useProjectsStore, type AssetItem, type ProjectMeta, type TaskItem } from "@/stores/projects-store";
import { useSessionsStore } from "@/stores/sessions-store";
import { invoke } from "@tauri-apps/api/core";
import { type ImportedProjectAsset, filesystemAttachmentStats, projectAssetsImport, projectAssetsUse } from "./agent-client";
import { orgDownloadDocument } from "./org-client";
import { isPersonalProjectDocument } from "./project-files";
import { projectTaskRows, type UnifiedTask } from "./project-tasks";
import { projectTaskState } from "./project-workspace-model";
import { canEditTeamProject, captureTeamProjectOperation, teamProjectRequest, type TeamProjectSnapshot, type TeamTask } from "./team-project-client";
import { loadTeamProjectSnapshot } from "./use-project-workspace";
import { projectPublicationLinks, sharedProjectId } from "./project-sharing";
import { sharedChatMessage, type ProjectChatAttachment, type ProjectChatMessage, type ProjectConversationPage } from "./project-conversation";

/** Only an author's current selection on the execution card can create a task file reference. */
export async function confirmTaskChatFiles(projectId: string, actor: string, source: ProjectChatMessage, selected: Set<string>) {
  const identity = captureTeamProjectOperation();
  const page = await teamProjectRequest<ProjectConversationPage>("conversation", projectId, { before: source.sequence + 1 }, undefined, identity);
  identity.assertCurrent();
  const current = page.messages.map(sharedChatMessage).find(message => message.id === source.id);
  if (!current || current.retracted || !source.revision || current.revision !== source.revision ||
    current.author.kind !== "human" || current.author.id !== actor || current.text !== source.text) {
    throw new Error("来源消息已变化或不可访问，请重新选择群附件。");
  }
  const inputs = (source.files ?? []).filter(file => selected.has(file.id));
  if (inputs.length !== selected.size || inputs.some(file => !current.files?.some(item =>
    item.id === file.id && item.name === file.name && item.mime === file.mime && item.size === file.size))) {
    throw new Error("群附件已移除或换版，请重新选择。");
  }
  return inputs.map(file => ({messageId:source.id, revision:source.revision!, fileId:file.id}));
}

export function assertTaskChatFiles(expected: TaskItem["chatFileInputs"], actual: TeamTask["chatFileInputs"]) {
  if ((expected?.length ?? 0) !== (actual?.length ?? 0) || expected?.some((ref, i) =>
    ref.messageId !== actual?.[i]?.messageId || ref.revision !== actual?.[i]?.revision || ref.fileId !== actual?.[i]?.fileId)) {
    throw new Error("任务群附件清单已变化，执行未启动，请重新核对。");
  }
}

export function taskChatFileRefs(task: TeamTask) {
  return task.chatFileInputs?.map(({messageId,revision,fileId}) => ({messageId,revision,fileId}));
}

export function taskInputs(row: UnifiedTask, rows: UnifiedTask[], project: ProjectMeta) {
  const inputs = new Map<string, ProjectChatAttachment>();
  const add = (input: ProjectChatAttachment) => {
    const previous = inputs.get(input.id);
    if (previous && previous.version !== input.version) throw new Error(`「${input.title}」有多个输入版本，请核对后再执行`);
    inputs.set(input.id, input);
  };
  row.local?.inputResources?.forEach(add);
  const sessions = new Map(useSessionsStore.getState().independent.map(item => [item.sessionId, item]));
  for (const id of row.local?.dependencyIds ?? []) {
    const prerequisite = rows.find(candidate => candidate.id === id);
    if (!prerequisite || row.private !== prerequisite.private || prerequisite.dependencyStatus?.issue
      || prerequisite.dependencyStatus && prerequisite.dependencyStatus.completed < prerequisite.dependencyStatus.total
      || projectTaskState(prerequisite, sessions.get(prerequisite.sessionId ?? "")) !== "completed") {
      throw new Error("前置任务尚未验收或状态已变化，请重新核对");
    }
    if (!row.private && row.remote?.dependencyIds) {
      if (!prerequisite.remote?.publishedDocument) throw new Error("请先发布前置任务已验收的交付版本");
      add(prerequisite.remote.publishedDocument);
      continue;
    }
    if (prerequisite.local?.delivery) {
      add(prerequisite.local.delivery);
      continue;
    }
    const history = prerequisite.local?.reviewHistory;
    const accepted = history?.[history.length - 1];
    const delivered = accepted?.action === "accepted" && accepted.assetIds.length ? accepted.assetIds : [];
    if (row.private && delivered.length) {
      for (const assetId of delivered) {
        const asset = project.assets.find(a => a.id === assetId);
        if (!asset) throw new Error(`「${prerequisite.title}」的交付文件已移除，请重新提交`);
        add({ id: assetId, title: asset.name });
      }
    } else throw new Error(`「${prerequisite.title}」尚无可核对的交付文件，请先关联并验收材料`);
  }
  return [...inputs.values()];
}

export function requireSharedInput(input: ProjectChatAttachment, snapshot: TeamProjectSnapshot) {
  const remote = snapshot.assets.find(asset => asset.id === input.id);
  if (!remote || remote.status !== "ready" || (remote.currentDocumentId && remote.currentDocumentId !== input.id)
    || (input.version !== undefined && input.version !== remote.version)) {
    throw new Error(`「${input.title}」不可访问、未就绪或版本已变化，请重新选择资料`);
  }
  return remote;
}

/** Local project attachments are independent from the team's document library. */
export function draftProjectInputs(assets: AssetItem[], account: string, sharedId?: string, snapshot?: TeamProjectSnapshot) {
  return assets.map(asset => {
    const origin = asset.originShared;
    if (origin && (origin.account !== account || origin.projectId !== sharedId)) throw new Error("资料所属项目已变化，请重新选择");
    if (!origin?.documentId) {
      return { id: asset.id, title: asset.name, fileRevision: asset.fileRevision, ...(sharedId && { localOnly: true }) };
    }
    if (!snapshot || snapshot.id !== sharedId || !canEditTeamProject(snapshot.role)) throw new Error("无法核对项目资料权限");
    const remote = requireSharedInput({ id: origin.documentId, title: asset.name }, snapshot);
    return { id: remote.id, title: remote.title, version: remote.version, familyId: remote.familyId, fileRevision: asset.fileRevision };
  });
}

/** Resolve only the explicit task contract. Never consult the general composer draft. */
export async function prepareTaskInputs(row: UnifiedTask, projectId: string, account: string, sharedId: string | undefined,
  actorId: string | undefined, assertCurrent: () => void,
  onReady?: (inputs: NonNullable<TaskItem["executionInputs"]>) => void) {
  const source = row.local;
  if (!source?.inputResources?.length && !source?.dependencyIds?.length) return [];
  const teamId = row.remote ? sharedId : undefined;
  const authoritative = !!(teamId && (row.remote?.assignmentId || row.remote?.dependencyIds || row.remote?.inputResources));
  const identity = teamId ? captureTeamProjectOperation() : undefined;
  const check = () => {
    assertCurrent();
    identity?.assertCurrent();
    const project = useProjectsStore.getState().projects.find(p => p.id === projectId);
    const task = project?.tasks.find(t => t.id === source.id);
    if (!project || (authoritative ? sharedProjectId(project, account) !== teamId : !task || task.inputResources !== source.inputResources || task.dependencyIds !== source.dependencyIds
      || task.inputRevisions !== source.inputRevisions || task.description !== source.description || task.title !== source.title
      || task.acceptance !== source.acceptance || task.sessionId !== source.sessionId))
      throw new Error("任务或输入资料已变化，请重新打开任务");
    return project;
  };
  const resolve = async () => {
    const snapshot = teamId && identity ? await loadTeamProjectSnapshot(teamId, identity) : null;
    const project = check();
    const rows = projectTaskRows(project, snapshot, account, projectPublicationLinks(projectId, account, sharedId).tasks,
      actorId, sharedId, useSessionsStore.getState().independent);
    const current = rows.find(item => item.id === row.id);
    if (!current || (!row.private && (!snapshot || !canEditTeamProject(snapshot.role) || !current.remote
      || current.remote.revision !== row.remote?.revision || current.remote.id !== row.remote.id || !source.originShared))) {
      throw new Error("任务归属、版本或编辑权限已变化，请刷新后重试");
    }
    if (current.remote?.dependencyIssue) throw new Error(current.remote.dependencyIssue);
    const inputs = taskInputs(current, rows, project);
    if (inputs.length > 20) throw new Error("任务输入超过 20 份，请减少资料后重试");
    if (snapshot) inputs.forEach(input => requireSharedInput(input, snapshot));
    return { inputs, snapshot };
  };
  const { inputs, snapshot } = await resolve();
  const assets: AssetItem[] = [];
  for (const input of inputs) {
    const project = check();
    if (snapshot && identity) {
      const remote = requireSharedInput(input, snapshot);
      const existing = project.assets.find(a => a.originShared?.account === account && a.originShared.projectId === teamId
        && a.originShared.documentId === remote.id && a.fileRevision);
      if (existing) { assets.push(existing); continue; }
      let imported: ImportedProjectAsset;
      if (authoritative && snapshot.reviewDocuments) {
        imported = await invoke<ImportedProjectAsset>("org_project_copy_input", {
          localProjectId: projectId, projectId: snapshot.id, taskId: row.remote!.id,
          documentId: remote.id, version: remote.version, expectedGeneration: identity.expectedGeneration,
        });
      } else {
        const path = await orgDownloadDocument(remote.id, false, remote.title, identity.expectedGeneration);
        check();
        if (!path) throw new Error(`已取消准备「${remote.title}」，任务未启动`);
        [imported] = await projectAssetsImport(projectId, [path]);
      }
      check();
      if (!imported?.path) throw new Error("下载的资料未能加入项目，请重试");
      const store = useProjectsStore.getState();
      store.addAssets(projectId, [{ ...imported, originShared: { account, projectId: snapshot.id, documentId: remote.id } }]);
      const copy = check().assets.find(a => a.path === imported.path);
      if (!copy) throw new Error("项目副本保存失败，请重试");
      await store.linkSharedAsset(projectId, copy.id, account, { projectId: snapshot.id, documentId: remote.id, familyId: remote.familyId });
      assets.push(copy);
    } else {
      const local = project.assets.find(a => a.id === input.id && isPersonalProjectDocument(a));
      if (!local?.path || local.kind !== "file") throw new Error(`「${input.title}」已移除或无权访问，请重新选择资料`);
      assets.push(local);
    }
  }
  await flushProjectPersistence();
  const revisions: Record<string, string> = {};
  const paths = assets.map((asset, i) => {
    if (!asset.path || !check().assets.some(a => a.id === asset.id && a.path === asset.path)) throw new Error("资料已失效，请重新选择");
    const revision = source.inputRevisions?.[inputs[i].id] ?? asset.fileRevision;
    if (revision) revisions[asset.path] = revision;
    return asset.path;
  });
  const granted = Object.keys(revisions).length ? await projectAssetsUse(projectId, paths, undefined, revisions) : await projectAssetsUse(projectId, paths);
  const stats = await filesystemAttachmentStats(granted);
  if (stats.rejected.length) throw new Error(stats.rejected.map(file => file.reason).join("；"));
  if (granted.length !== paths.length || stats.files.length !== granted.length || stats.files.reduce((total, f) => total + f.sizeBytes, 0) > 64 * 1024 * 1024)
    throw new Error("部分资料无法读取或总大小超过 64 MB，请核对输入");
  const latest = await resolve();
  if (JSON.stringify(latest.inputs) !== JSON.stringify(inputs)) throw new Error("交付材料已变化，请重新核对");
  check();
  onReady?.(inputs.map((input, i) => ({
    ...input, fileRevision: revisions[paths[i]],
    ...(snapshot && { familyId: requireSharedInput(input, snapshot).familyId }),
  })));
  return granted;
}
