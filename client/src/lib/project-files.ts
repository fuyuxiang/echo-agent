import { invoke } from "@tauri-apps/api/core";
import { flushProjectPersistence, useProjectsStore, type AssetItem } from "@/stores/projects-store";
import { authorizeDocumentArtifact, type TaskArtifact } from "./artifact-catalog";
import { authorizeArtifactFile, isUnauthorizedPathError } from "./artifact-access";
import { projectAssetsImport, projectAssetsUse } from "./agent-client";
import { withProjectAssetSharing } from "./project-asset-sharing";
import { isProjectOriginVisible } from "./project-tasks";
import { teamProjectUpload, type SharedAsset, type TeamProjectOperation } from "./team-project-client";

export function isPersonalProjectDocument(asset: AssetItem) {
  return !asset.originShared && (asset.localDocumentSource === true || !Object.keys(asset.sharedAssets ?? {}).length);
}

export async function authorizeProjectCopy(projectId: string, path: string, revision?: string) {
  const [granted] = revision
    ? await projectAssetsUse(projectId, [path], "share", { [path]: revision })
    : await projectAssetsUse(projectId, [path], "share");
  if (!granted) throw new Error("文件副本授权尚未完成");
  return granted;
}

export function shareProjectAsset(projectId: string, account: string, sharedId: string, asset: AssetItem,
  identity: TeamProjectOperation, assertWritable: () => void, previous?: SharedAsset) {
  if (!asset.path || asset.kind !== "file") throw new Error("文件副本未就绪");
  const path = asset.path;
  return withProjectAssetSharing(projectId, account, sharedId, asset.id, async () => {
    const check = () => {
      identity.assertCurrent();
      assertWritable();
      const live = useProjectsStore.getState().projects.find(p => p.id === projectId)?.assets.find(a => a.id === asset.id);
      if (!live || live.path !== path || live.fileRevision !== asset.fileRevision || !isProjectOriginVisible(live.originShared, account, sharedId)) {
        throw new Error("文件副本已变化或不可访问，请重新选择");
      }
      return live.sharedAssets?.[account];
    };
    const link = check();
    if (link?.projectId === sharedId && link.documentId) return link;
    await flushProjectPersistence();
    check();
    const granted = await authorizeProjectCopy(projectId, path, asset.fileRevision);
    check();
    const result = await teamProjectUpload(sharedId, granted, previous, identity);
    identity.assertCurrent();
    const linked = { projectId: sharedId, documentId: result.docId, familyId: result.familyId ?? previous?.familyId };
    await useProjectsStore.getState().linkSharedAsset(projectId, asset.id, account, linked);
    return linked;
  });
}

export async function importProjectOutput(projectId: string, output: TaskArtifact, originShared?: AssetItem["originShared"]): Promise<AssetItem | undefined> {
  const project = useProjectsStore.getState().projects.find(p => p.id === projectId);
  if (!project) throw new Error("项目已删除，成果尚未加入项目");
  const recordedOrigin = project.conversations.find(conversation => conversation.sessionId === output.sessionId)?.originShared;
  if (recordedOrigin) {
    if (originShared && (originShared.account !== recordedOrigin.account || originShared.projectId !== recordedOrigin.projectId)) {
      throw new Error("该成果来自其他组织项目，请回到原项目操作。");
    }
    originShared = { account: recordedOrigin.account, projectId: recordedOrigin.projectId };
  }
  const version = output.producedAt ?? output.updatedAt;
  const existing = project.assets.find(a => a.sourceSessionId === output.sessionId && a.sourcePath === output.path && a.sourceUpdatedAt === version && a.sourceToolCallId === output.toolCallId);
  if (existing) {
    if (originShared && !existing.originShared) {
      useProjectsStore.getState().markAssetOrganizationOrigin(projectId, existing.id, originShared);
      await flushProjectPersistence();
      return { ...existing, originShared };
    }
    return existing;
  }
  await authorizeDocumentArtifact(output.sessionId, output);
  const copy = async () => {
    await flushProjectPersistence();
    const stat = await invoke<{ absolute: string }>("path_stat", { path: output.canonicalPath ?? output.path, cwd: output.cwd || null });
    return projectAssetsImport(projectId, [stat.absolute]);
  };
  let imported;
  try { imported = await copy(); }
  catch (e) {
    if (!isUnauthorizedPathError(e)) throw e;
    const granted = await authorizeArtifactFile(output.canonicalPath ?? output.path, output.cwd);
    if (granted === "cancelled") return;
    if (granted !== "authorized") throw new Error("所选文件与任务成果不一致，请重新选择");
    imported = await copy();
  }
  if (!useProjectsStore.getState().projects.some(p => p.id === projectId)) throw new Error("项目已删除，成果尚未加入项目");
  useProjectsStore.getState().addAssets(projectId, imported.map(a => ({ ...a, purpose: "output", sourceSessionId: output.sessionId, sourcePath: output.path, sourceUpdatedAt: version, sourceToolCallId: output.toolCallId, originShared, localDocumentSource: !originShared })));
  await flushProjectPersistence();
  return useProjectsStore.getState().projects.find(p => p.id === projectId)?.assets.find(a => a.path === imported[0]?.path);
}
