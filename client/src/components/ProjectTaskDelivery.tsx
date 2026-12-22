import type { PromptOptions } from "./AppDialog";
import { sameDocument, taskDocuments } from "./ProjectTaskContext";
import type { UnifiedTask } from "@/lib/project-tasks";
import type { ProjectTasksProps } from "./ProjectTasks";
import { flushProjectPersistence, useProjectsStore, type TaskItem } from "@/stores/projects-store";
import { useSessionsStore } from "@/stores/sessions-store";
import { captureTeamProjectOperation, type TeamTask } from "@/lib/team-project-client";

export function deliveryOptions(row: UnifiedTask, current: () => ProjectTasksProps, check: () => void, attachOnly = false): PromptOptions {
  const { project, workspace, sharedId, account } = current();
  const choices = taskDocuments(project, row.remote ? workspace.snapshot : null);
  return {
    title: attachOnly ? "核对交付文件" : "提交成果",
    description: choices.length ? attachOnly
      ? "请选择已验收的团队资料，作为本机后续任务的输入。不会修改共享文件或通知成员。"
      : row.remote ? "选中的共享资料会发到「" + project.name + "」团队讨论，项目成员可见，并提交任务验收。"
        : "从本机项目资料中选择交付文件，不会上传到团队。"
      : "暂无可用文件，请先在资料与成果中添加" + (row.remote ? "共享资料。" : "项目资料。"),
    fields: [{ name: "id", label: "交付文件", required: true, options: choices.map(file => ({
      value: file.id, label: file.title + (file.version ? " · V" + file.version : ""),
    })) }],
    confirmLabel: attachOnly ? "关联文件" : row.remote ? "发送并提交验收" : "提交验收",
    action: async ({ id }) => {
      check();
      const file = choices.find(choice => choice.id === id);
      if (!file || !taskDocuments(current().project, row.remote ? current().workspace.snapshot : null).some(doc => sameDocument(file, doc))) {
        throw new Error("文件版本或权限已变更，请重新选择。");
      }
      if (row.remote && sharedId) {
        const remote = row.remote;
        let deliveryReceipt: TaskItem["deliveryReceipt"];
        if (attachOnly) {
          if (remote.status !== "accepted") throw new Error("任务尚未验收，请刷新后核对。");
          deliveryReceipt = { taskId: remote.id, revision: remote.revision, status: "accepted" };
        } else {
          const identity = captureTeamProjectOperation();
          const drafts = useSessionsStore.getState();
          const key = "project-delivery:" + JSON.stringify([account, sharedId, row.remote.id, row.remote.revision, file.id, file.version]);
          const clientRequestId = drafts.drafts[key] || crypto.randomUUID();
          drafts.setDraft(key, clientRequestId);
          const message = await workspace.mutate<{ id: string }>("sendConversationMessage", {
            clientRequestId, text: "提交「" + row.title + "」的成果，请核对后验收。", mentionIds: [],
            replyTo: row.remote.sourceMessageId ?? undefined, attachmentIds: [file.id],
            references: [{ kind: "task", id: row.remote.id, title: row.title }],
          });
          identity.assertCurrent();
          if (!message?.id) throw new Error("成果消息发送结果尚未确认，请刷新讨论核对。");
          try {
            check();
            const result = await workspace.mutate<Partial<TeamTask> & { tasks?: TeamTask[]; updated?: boolean }>(
              "updateTask", { status: "review", expectedRevision: remote.revision }, remote.id);
            identity.assertCurrent();
            // Some organization versions return the full snapshot. Never use its project revision.
            const updated = result?.tasks?.find(task => task.id === remote.id) ?? result;
            if (result?.updated === true && !result.tasks && !result.id) {
              // The original PATCH contract atomically increments the checked revision exactly once.
              deliveryReceipt = { taskId: remote.id, revision: remote.revision + 1, status: "review" };
            } else if (updated?.id === remote.id && updated.status === "review" && updated.revision === remote.revision + 1) {
              deliveryReceipt = { taskId: remote.id, revision: updated.revision, status: "review" };
            }
          } catch (error) {
            throw new Error("成果已发送到团队讨论，验收状态未确认，请刷新任务核对。" + String(error));
          }
          drafts.clearDraft(key);
        }
        // Never put a shared document link into a published private task or another account's local copy.
        if (row.local?.originShared?.account === account && row.local.originShared.projectId === sharedId) {
          useProjectsStore.getState().updateTask(project.id, row.local.id, { delivery: file, deliveryReceipt });
          await flushProjectPersistence();
        }
      } else if (row.private && row.local) {
        const at = new Date().toISOString();
        const store = useProjectsStore.getState();
        store.updateTask(project.id, row.id, {
          delivery: file, submittedAt: at, returnedAt: undefined, acceptedAt: undefined, reviewNote: undefined,
          reviewHistory: [...row.local.reviewHistory ?? [], { at, action: "submitted", assetIds: [file.id] }],
        });
        store.recordActivity(project.id, { content: "提交了「" + row.title + "」的成果", kind: "task", resourceId: row.id });
        await flushProjectPersistence();
      } else throw new Error("无法核对任务归属，请刷新后重试。");
    },
  };
}
