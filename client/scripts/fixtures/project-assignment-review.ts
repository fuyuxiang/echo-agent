import { useProjectsStore, type ProjectMeta } from "../../src/stores/projects-store";
import { useSessionsStore } from "../../src/stores/sessions-store";
import { ARTIFACT_CATALOG_EVENT } from "../../src/lib/artifact-catalog";
import type { ProjectDelivery, TeamProjectSnapshot } from "../../src/lib/team-project-client";
import type { ProjectChatExpert, ProjectChatMessage } from "../../src/lib/project-conversation";

// Isolated UI test double. No production imports, accounts, organization endpoints or model traffic.
export function assignmentReview(project: ProjectMeta, shared: TeamProjectSnapshot) {
  project.tasks = [];
  project.name = shared.name = "产品评审准备";
  shared.goal = "整理竞品与技术结论，评审后确认首期交付范围。";
  shared.members[0].displayName = "周宁";
  shared.members.push(
    { userId: "lin", username: "linxia", displayName: "林夏", role: "collaborator", status: "active" },
    { userId: "chen", username: "chenhao", displayName: "陈昊", role: "collaborator", status: "active" },
  );
  const experts: ProjectChatExpert[] = [
    { id: "product", name: "产品专家", role: "产品策略与用户体验", mode: "mention" },
    { id: "architect", name: "架构专家", role: "技术方案与交付风险", mode: "mention" },
  ];
  const timeline: ProjectChatMessage[] = [];
  const add = (id: string, name: string, text: string, kind: "human" | "expert" = "human") => {
    const sequence = timeline.length + 1;
    const message = { id: crypto.randomUUID(), sequence, createdAt: Date.now() - Math.max(0, 5 - sequence) * 60000,
      revision: 1, author: { id, name, kind }, text };
    timeline.push(message);
    return message;
  };
  add("a", "周宁", "周五评审项目协作方案。请大家先确认分工和交付内容。");
  add("lin", "林夏", "竞品调研我来做，@产品专家 请帮我确定对比维度。");
  add("product", "产品专家", "建议对比任务分配、执行跟踪、成果交付三个环节，并记录各自的操作步骤。", "expert");
  add("chen", "陈昊", "我和 @架构专家 一起评估技术方案，重点看权限边界与文件同步。");
  const issued = new Map<string, { id: string; tasks: { itemId: string; id: string }[] }>();
  shared.assignmentBatches = true;
  shared.taskDependencies = true;
  shared.reviewDocuments = true;
  const loseReceipt = new URLSearchParams(location.search).has("loseReceipt");
  const fileName = "项目协作评审简报.md";
  const report = [
    "# 项目协作评审简报", "## 产品建议", "把讨论、任务和资料放在同一级，成员可从原消息查看任务进度。",
    "## 技术方案", "任务保留来源消息和执行会话。成员验收后，需再次确认才会共享文件。",
    "## 首期验收标准", "从一段讨论创建三项任务，前两项可以并行。汇总简报应能追溯两份来源材料。",
  ].join("\n\n");
  const bytes = new TextEncoder().encode(report);
  const revision = "a".repeat(64);
  function record(delivery: ProjectDelivery) {
    const task = shared.tasks[2];
    task.delivery = delivery;
    task.deliveries = [delivery];
    task.deliveryStatus = delivery.status;
    task.status = delivery.status === "submitted" ? "review" : "accepted";
    task.revision++;
    task.updatedAt = Date.now();
    shared.revision++;
    return structuredClone({ delivery, revision: task.revision });
  }
  // This test injects a completed run receipt. It never invokes a model or simulates a running agent.
  Object.assign(window, { reviewLoadSubmission() {
    const task = shared.tasks[2];
    if (!task || task.assigneeId !== "a" || !task.sourceMessageId) throw new Error("No assigned review task");
    const sessionId = "assignment-summary-session";
    const now = Date.now();
    shared.tasks.forEach((row, index) => {
      row.status = index === 2 ? "review" : "accepted";
      if (index < 2) {
        const doc = { id: crypto.randomUUID(), title: index === 0 ? "竞品分析表.xlsx" : "技术方案.docx", version: 1 };
        row.publishedDocument = doc;
        shared.assets.push({ ...doc, familyId: crypto.randomUUID(), status: "ready", ftsStatus: "ready",
          byteSize: 2048, currentDocumentId: doc.id, updatedAt: now });
      }
      row.revision++;
      row.updatedAt = now;
    });
    shared.runs = [{ id: "summary-run", taskId: task.id, actorId: "a", sessionId, status: "completed", updatedAt: now,
      summary: "已合并产品建议与技术方案，简报待审核。", modelId: "organization/model", expertName: null, expertVersion: null }];
    shared.revision++;
    const store = useProjectsStore.getState();
    const local = store.projects.find(p => p.id === project.id)?.tasks.find(t => t.sharedTasks?.["review-account"]?.taskId === task.id);
    if (!local) throw new Error("Missing linked task");
    useSessionsStore.getState().upsert({ sessionId, title: task.title, cwd: project.cwd!, status: "completed", updatedAt: new Date(now).toISOString() });
    store.updateTask(project.id, local.id, { sessionId });
    localStorage.setItem("echoagent.task-artifacts.v1", JSON.stringify([{
      id: "summary-output", path: project.cwd + "/" + fileName, kind: "edit", title: "撰写简报", toolCallId: "summary-write",
      status: "completed", producedAt: now, verifiedOutput: true, sessionId, sessionTitle: task.title, cwd: project.cwd, updatedAt: now,
    }]));
    window.dispatchEvent(new Event(ARTIFACT_CATALOG_EVENT));
    return task.id;
  }});
  return (action: string, body: any, resourceId: string) => {
    switch (action) {
      case "conversation": return { messages: structuredClone(timeline.filter(m => !body?.before || m.sequence < body.before)), experts, hasOlder: false };
      case "sendConversationMessage": return add("a", "周宁", body.text);
      case "setConversationExpert": experts.push({ id: resourceId, ...body }); return {};
      case "planAssignments": {
        const latest = timeline[timeline.length - 1];
        return {
          projectRevision: shared.revision, tasks: [
            { id: "research", title: "补齐竞品调研", description: "整理重点产品的协作流程。", owner: "lin",
              executor: "human", collaboratingExperts: ["product"], dependencies: [], expectedOutputs: "竞品分析表", sourceMessageIds: [latest.id] },
            { id: "tech", title: "评估技术方案", description: "评估组织权限和文件同步方案。", owner: "chen",
              executor: "human", collaboratingExperts: ["architect"], dependencies: [], expectedOutputs: "技术方案", sourceMessageIds: [latest.id] },
            { id: "summary", title: "汇总评审简报", description: "结合两项结论编写评审简报。", owner: "a", executor: "echo",
              reviewer: "a", dependencies: ["research", "tech"], sourceMessageIds: [latest.id], acceptanceCriteria: "明确首期范围和验收标准。" },
          ],
        };
      }
      case "createAssignments": {
        const previous = issued.get(body.clientRequestId);
        if (previous) return previous;
        if (!body.sources.length || !body.tasks.length) throw new Error("Missing batch inputs");
        const id = crypto.randomUUID();
        const tasks = body.tasks.map((item: { id: string }) => ({ itemId: item.id, id: crypto.randomUUID() }));
        for (const [i, item] of body.tasks.entries()) {
          const assignee = shared.members.find(m => m.userId === item.assigneeId);
          shared.tasks.push({ ...item, id: tasks[i].id, assignmentId: id, assignmentItemId: item.id,
            assignmentSources: body.sources, sourceMessageId: item.sourceMessageIds.at(-1),
            dependencyIds: item.dependencyIds.map((key: string) => tasks.find((t: {itemId:string}) => t.itemId === key).id),
            assigneeId: assignee?.userId ?? null, assigneeName: assignee?.displayName ?? null,
            status: "pending", revision: 1, updatedAt: Date.now() });
        }
        shared.revision++;
        issued.set(body.clientRequestId, { id, tasks });
        if (loseReceipt) throw new Error("连接中断，未收到回执");
        return { id, tasks };
      }
      case "projects_review_revision":
        if (body.path !== project.cwd + "/" + fileName) throw new Error("Unexpected local output");
        return revision;
      case "org_project_submit_delivery": {
        const task = shared.tasks[2];
        if (body.projectId !== shared.id || body.taskId !== task.id || body.expectedRevision !== task.revision ||
            body.expectedFileRevision !== revision || body.filePath !== project.cwd + "/" + fileName ||
            task.delivery || task.status !== "review") throw new Error("Unverified submission");
        return record({ id: crypto.randomUUID(), title: fileName, version: 1, status: "submitted", byteSize: bytes.byteLength,
          submitterId: "a", reviewerId: task.reviewerId, submittedAt: Date.now() });
      }
      case "org_project_read_delivery": {
        const task = shared.tasks[2];
        if (body.projectId !== shared.id || body.taskId !== task.id || !task.delivery || body.deliveryId !== task.delivery.id)
          throw new Error("Unexpected review file");
        return bytes.slice().buffer;
      }
      case "reviewDelivery": {
        const task = shared.tasks[2], file = task.delivery;
        if (resourceId !== task.id || body.expectedRevision !== task.revision || task.status !== "review" ||
            file?.status !== "submitted" || body.deliveryId !== file.id || body.decision !== "accepted")
          throw new Error("Invalid delivery review");
        return record({ ...file, status: "accepted", reviewedBy: "a", reviewedAt: Date.now(), reviewNote: body.note });
      }
      case "read_text_file": return report;
      case "org_preview_document": {
        if (body.resourceId !== shared.assets.find(asset => asset.title === fileName)?.id) throw new Error("Unexpected document");
        return { kind: "text", content: report };
      }
      case "publishDelivery": {
        const task = shared.tasks[2], file = task.delivery;
        if (resourceId !== task.id || body.expectedRevision !== task.revision || task.status !== "accepted" ||
            file?.status !== "accepted" || body.deliveryId !== file.id) throw new Error("Unapproved or unrelated publication");
        if (shared.assets.some(asset => asset.title === fileName)) throw new Error("Duplicate upload");
        const doc = { id: crypto.randomUUID(), title: fileName, version: 1 };
        shared.assets.push({ ...doc, familyId: crypto.randomUUID(), status: "ready", ftsStatus: "ready",
          storageStatus: "saved", indexStatus: "ready", byteSize: file.byteSize, currentDocumentId: doc.id, updatedAt: Date.now() });
        task.publishedDocument = doc;
        const messageId = crypto.randomUUID();
        timeline.push({ id: messageId, sequence: timeline.length + 1, createdAt: Date.now(),
          author: { id: "system", kind: "system", name: "项目工作台" }, text: "任务成果已审核通过并发布到项目资料。",
          replyTo: task.sourceMessageId ?? undefined, attachments: [doc], references: [
            { kind: "task", id: task.id, title: task.title }, { kind: "document", id: doc.id, title: doc.title },
          ] });
        return record({ ...file, status: "published", documentId: doc.id, messageId, publishedAt: Date.now() });
      }
    }
  };
}
