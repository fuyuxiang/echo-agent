import { useProjectsStore, type AssetItem } from "@/stores/projects-store";
import { projectAssetsUse } from "./agent-client";
import { withProjectAssetSharing } from "./project-asset-sharing";
import type { UnifiedTask } from "./project-tasks";
import { canEditTeamProject, teamProjectRequest, teamProjectUpload, type TeamProjectOperation } from "./team-project-client";
import { loadTeamProjectSnapshot } from "./use-project-workspace";

interface Delivery {
  projectId: string;
  account: string;
  actorId?: string;
  sharedId: string;
  sourceMessageId: string;
  asset: AssetItem;
  row: UnifiedTask;
  forReview: boolean;
  identity: TeamProjectOperation;
  assertTarget: () => void;
}

/** A review copy is public to the project. Approval can announce the same
 * document again without uploading it twice or replaying a previous request. */
export function publishProjectDelivery({
  projectId, account, actorId, sharedId, sourceMessageId, asset, row, forReview, identity, assertTarget,
}: Delivery) {
  const check = () => {
    identity.assertCurrent();
    assertTarget();
    const stored = useProjectsStore.getState().projects.find(p => p.id === projectId)?.assets.find(a => a.id === asset.id);
    if (!stored?.path || stored.path !== asset.path || asset.fileRevision !== stored.fileRevision
      || stored.originShared?.account !== account || stored.originShared.projectId !== sharedId) {
      throw new Error("成果副本或归属已变更，请重新打开文件");
    }
    return stored;
  };
  return withProjectAssetSharing(projectId, account, sharedId, asset.id, async () => {
    check();
    const latest = await loadTeamProjectSnapshot(sharedId, identity);
    if (latest.reviewDocuments) throw new Error("项目已启用成果审核，请刷新后从任务详情提交。");
    const task = latest.tasks.find(item => item.id === row.remote?.id);
    const execution = latest.runs?.filter(run => run.taskId === task?.id).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (!task || !actorId || !canEditTeamProject(latest.role) || task.sourceMessageId !== sourceMessageId
      || task.revision !== row.remote?.revision || task.status !== (forReview ? "review" : "accepted")
      || forReview && task.assigneeId !== actorId || execution?.actorId !== actorId
      || execution.sessionId !== row.sessionId || execution.status !== "completed") {
      throw new Error("任务、执行人或审核状态已变化，请刷新后核对再共享");
    }
    const link = check().sharedAssets?.[account];
    const store = useProjectsStore.getState();
    if (link?.projectId === sharedId && link.documentId) {
      if (link.discussionSourceId === sourceMessageId && (!link.reviewCopy || forReview)) return;
      const current = latest.assets.find(document => document.id === link.documentId);
      if (!current || current.status !== "ready" || current.currentDocumentId && current.currentDocumentId !== current.id)
        throw new Error("共享版本不可用或已更新，请先核对项目文档");
      const pending = link.discussionRequest;
      const request = pending?.sourceMessageId === sourceMessageId && !!pending.forReview === forReview
        ? pending : { sourceMessageId, id: crypto.randomUUID(), forReview };
      await store.linkSharedAsset(projectId, asset.id, account, { ...link, discussionRequest: request });
      check();
      await teamProjectRequest("sendConversationMessage", sharedId, {
        clientRequestId: request.id, text: forReview ? "已共享待审核文件，请核对。" : "已发布交付成果。",
        mentionIds: [], replyTo: sourceMessageId, attachmentIds: [link.documentId],
        references: [{ kind: "task", id: task.id, title: task.title }],
      }, undefined, identity);
      check();
      await store.linkSharedAsset(projectId, asset.id, account, {
        ...link, discussionSourceId: sourceMessageId, reviewCopy: forReview, discussionRequest: undefined,
      });
      return;
    }
    const source = asset.path!;
    const [path] = asset.fileRevision
      ? await projectAssetsUse(projectId, [source], "share", { [source]: asset.fileRevision })
      : await projectAssetsUse(projectId, [source], "share");
    if (!path) throw new Error("项目副本不可用，请重新选择");
    check();
    const result = await teamProjectUpload(sharedId, path, undefined, identity, {
      sourceMessageId, clientRequestId: `output:${asset.id}:${sourceMessageId}`,
    });
    check();
    if (!result.docId) throw new Error("发布尚未确认，请刷新后重试同一版本");
    await store.linkSharedAsset(projectId, asset.id, account, {
      projectId: sharedId, documentId: result.docId, familyId: result.familyId, discussionSourceId: sourceMessageId, reviewCopy: forReview,
    });
  });
}
