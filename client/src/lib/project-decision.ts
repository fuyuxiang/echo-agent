import { flushProjectPersistence, useProjectsStore, type LocalProjectDecision, type ProjectMeta } from "@/stores/projects-store";
import { readLocalProjectConversation, type ProjectChatMessage, type ProjectConversationPage } from "./project-conversation";
import { matchesProjectScope, parseProjectMemory } from "./project-memory";
import { canEditTeamProject, captureTeamProjectOperation, teamProjectRequest, type ProjectDecision } from "./team-project-client";
import { loadTeamProjectSnapshot, type ProjectWorkspace } from "./use-project-workspace";

export type DecisionEntry = LocalProjectDecision | ProjectDecision;
export const decisionRevision = (entry: DecisionEntry) => "revision" in entry ? entry.revision : entry.updatedAt;

export function canStoreDecision(text: string) {
  return !/(?:密码|口令|密钥|验证码|access[_ -]?token|api[_ -]?key|password|secret)\s*[:：=是为]|-----BEGIN [^-\n]*PRIVATE KEY-----|\bBearer\s+\S+/i.test(text);
}

/** A local suggestion only. Never send the transcript to an extractor or persist a guess. */
export function suggestedProjectDecision(messages: ProjectChatMessage[], decisions: DecisionEntry[]) {
  const recent = messages.slice(-12).reverse();
  return recent.find(m => {
    const text = m.text.trim();
    if (m.author.kind !== "human" || m.retracted || m.missingDocuments || !text || text.length > 360
      || !canStoreDecision(text) || m.references?.some(r => r.kind === "decision")
      || decisions.some(d => d.sourceMessageId === m.id || parseProjectMemory(d.content).content === text)) return false;
    if (/[?？]|(?:尚未|还没|取消|暂未|没有|并未|未|待|请|能否|无法|不|再)确认|尚未决定|未决定|建议|考虑|假设|如果|临时|暂时|我本机|本地调试|仅供测试|试一下|暂定|可能/.test(text)) return false;
    return /(?:客户|甲方|项目组|团队|双方|会议|最终|正式|已经|刚刚|现已)(?:今天|昨天|刚|已|最终|正式|经|再次|刚刚)*(?:确认|确定|决定)|^(?:确认采用|决定采用|统一使用|最终方案|验收标准[：:])/.test(text);
  });
}

/** A single, unambiguous numeric change is a review hint. It never edits the earlier decision. */
export function decisionChange(text: string, entries: DecisionEntry[]) {
  const change = /(?:从|由)\s*([0-9][\d,，]*(?:\.\d+)?)\s*(条|项|个|天|次|秒|分钟|小时|%|GB|MB|KB)?\s*(?:调(?:整)?|改|变|提[高升]|增[加长]|降低|降)?(?:到|为|至)\s*([0-9][\d,，]*(?:\.\d+)?)\s*(条|项|个|天|次|秒|分钟|小时|%|GB|MB|KB)/iu.exec(text);
  if (!change || (change[2] && change[2] !== change[4])) return;
  const normalize = (value: string) => value.replace(/[,，\s]/g, "").toLowerCase();
  const from = normalize(change[1]), to = normalize(change[3]), unit = normalize(change[4]);
  if (from === to) return;
  const words = normalize(text.slice(0, change.index)).match(/[a-z_]{3,}|[\p{Script=Han}]{3,}/gu) ?? [];
  const candidates = entries.filter(entry => {
    if (entry.status !== "active") return false;
    const record = parseProjectMemory(entry.content);
    const prior = normalize(record.content);
    if (!matchesProjectScope(record.scope, text)) return false;
    if (!new RegExp(`(?:^|[^.0-9])${from.replace(".", "\\.")}${unit}`).test(prior)) return false;
    return words.some(word => {
      for (let i = 0; i + 3 <= word.length; i++) if (prior.includes(word.slice(i, i + 3))) return true;
      return false;
    });
  });
  if (candidates.length !== 1) return;
  return { previous: candidates[0], from: change[1] + " " + change[4], to: change[3] + " " + change[4] };
}

async function verifySource(project: ProjectMeta, message: ProjectChatMessage, sharedId?: string) {
  const before = message.sequence + 1;
  const page = sharedId
    ? await teamProjectRequest<ProjectConversationPage>("conversation", sharedId, { before }, undefined, captureTeamProjectOperation())
    : await readLocalProjectConversation(project.id, before, false);
  const latest = page.messages.find(m => m.id === message.id);
  if (!latest || latest.retracted || latest.missingDocuments || ("withdrawn" in latest && latest.withdrawn) || latest.text !== message.text
    || latest.author.id !== message.author.id || latest.author.kind !== message.author.kind
    || (latest.revision ?? 1) !== (message.revision ?? 1)) throw new Error("原消息已更改、撤回或不可访问，请重新核对。");
}

export interface DecisionInput {
  project: ProjectMeta;
  workspace: ProjectWorkspace;
  sharedId?: string;
  content: string;
  rationale: string;
  source?: ProjectChatMessage;
  taskId?: string;
  current?: DecisionEntry;
  replaces?: DecisionEntry;
  requestId: string;
}

export async function saveProjectDecision(input: DecisionInput) {
  const { project, sharedId, workspace, source, current, replaces, taskId, content, rationale, requestId } = input;
  if (!content.trim() || content.length > 8000) throw new Error("请填写项目决定，含范围和类型最多 8000 字。");
  if (!canStoreDecision(content + "\n" + rationale)) throw new Error("请移除凭证、密码等敏感信息后再保存。");
  if (sharedId && (workspace.snapshot?.id !== sharedId || !canEditTeamProject(workspace.snapshot.role))) {
    throw new Error("当前没有编辑项目决定的权限，请刷新后重试。");
  }
  const identity = sharedId ? captureTeamProjectOperation() : undefined;
  if (source) await verifySource(project, source, sharedId);
  identity?.assertCurrent();
  const values = { content, rationale, ...(source && { sourceMessageId: source.id }), ...(taskId && { sourceTaskId: taskId }) };
  if (!sharedId) {
    const store = useProjectsStore.getState();
    const live = store.projects.find(p => p.id === project.id && p.createdAt === project.createdAt);
    const target = current ?? replaces;
    const previous = live?.decisions?.find(d => d.id === target?.id);
    if (!live || (target && (!previous || previous.updatedAt !== decisionRevision(target) || previous.status !== target.status)))
      throw new Error("项目决定已变化，请重新核对。");
    if (!target && live.decisions?.some(d => d.status === "active" && d.content === content)) {
      await flushProjectPersistence();
      return;
    }
    store.saveDecision(project.id, replaces ? { ...values, sourceMessageId: source?.id, sourceTaskId: taskId } : values, target?.id);
    store.recordActivity(project.id, { kind: "decision", content: `${target ? "更正" : "记录"}了项目决定：${content}` });
    await flushProjectPersistence();
    return;
  }
  if (!identity || workspace.snapshot?.id !== sharedId) throw new Error("请重新连接组织项目。");
  const admin = workspace.snapshot.role === "admin";
  if (current) {
    if (!admin || !("revision" in current)) throw new Error("请由项目管理员更正团队决定。");
    await workspace.mutate("updateDecision", { content, rationale, expectedRevision: current.revision }, current.id);
    return;
  }
  const { id } = await workspace.mutate<{ id: string }>("createDecision", { ...values, clientRequestId: requestId });
  if (!admin) return; // Collaborators only propose. Admin confirmation is a separate, revision-checked write.
  const snapshot = await loadTeamProjectSnapshot(sharedId, identity);
  const proposal = snapshot.decisions.find(item => item.id === id);
  if (!proposal || proposal.content !== content || proposal.rationale !== rationale || proposal.revision == null
    || (proposal.sourceMessageId ?? undefined) !== source?.id || (proposal.sourceTaskId ?? undefined) !== taskId)
    throw new Error("提议已保存，请到项目设置核对并确认。");
  if (proposal.status === "active") {
    if (replaces && proposal.supersedesId !== replaces.id) throw new Error("该提议已被确认，但替代关系已变化，请重新核对。");
    return;
  }
  if (proposal.status !== "proposed") throw new Error("提议状态已变更，请刷新项目。");
  await workspace.mutate("updateDecision", {
    status: "active", expectedRevision: proposal.revision,
    ...(replaces && { supersedesId: replaces.id, supersedesRevision: decisionRevision(replaces) }),
  }, id);
}
