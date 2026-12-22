import type { ProjectChatAttachment, ProjectChatAuthor, ProjectChatMessage } from "./project-conversation";
import type { TaskItem } from "@/stores/projects-store";

export interface AssignmentItem {
  id: string;
  title: string;
  description: string;
  assigneeId: string;
  executor: "human" | "echo";
  expertIds: string[];
  collaboratorIds?: string[];
  reviewerId: string;
  dueAt: string;
  dependencyIds: string[];
  sourceMessageIds: string[];
  inputResources: ProjectChatAttachment[];
  expectedOutputs: string;
  acceptance: string;
}

export interface AssignmentContext {
  sources: ProjectChatMessage[];
  people: (ProjectChatAuthor & { username?: string })[];
  experts: ProjectChatAuthor[];
  documents: ProjectChatAttachment[];
}

export function validateProjectDependencies(tasks: { id: string; dependencyIds?: string[] }[]) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  if (byId.size !== tasks.length) throw new Error("存在重复工作项，请检查分工。");
  const done = new Set<string>();
  const active = new Set<string>();
  function visit(id: string) {
    if (done.has(id)) return;
    const task = byId.get(id);
    if (!task) throw new Error("前置任务不存在，请重新选择。");
    if (active.has(id)) throw new Error("任务存在循环依赖，请调整执行顺序。");
    active.add(id);
    for (const dep of task.dependencyIds ?? []) {
      if (dep === id) throw new Error("任务不能依赖自己。");
      visit(dep);
    }
    active.delete(id);
    done.add(id);
  }
  for (const task of tasks) visit(task.id);
}

export function sourceDocuments(messages: ProjectChatMessage[]) {
  const documents = new Map<string, ProjectChatAttachment>();
  for (const message of messages) {
    for (const reference of message.references ?? []) {
      if (reference.kind === "document" && !documents.has(reference.id)) {
        documents.set(reference.id, { id: reference.id, title: reference.title });
      }
    }
    for (const file of message.attachments ?? []) {
      const previous = documents.get(file.id);
      if (previous?.version != null && file.version != null && previous.version !== file.version) {
        throw new Error("所选消息涉及同一资料的多个版本，请分别选择。");
      }
      if (previous?.version == null || file.version != null) documents.set(file.id, file);
    }
  }
  return [...documents.values()];
}

function assignmentDocuments(context: AssignmentContext) {
  // A bare discussion reference carries a document ID and title. The same
  // document ID pins a version, while a replacement has a different ID.
  return sourceDocuments(context.sources).map(file => file.version != null ? file
    : context.documents.find(doc => doc.id === file.id && doc.title === file.title) ?? file);
}

export function manualAssignment(context: AssignmentContext): AssignmentItem {
  const text = context.sources.map(m => m.text).join("\n");
  return {
    id: crypto.randomUUID(), title: text.trim().split("\n")[0].slice(0, 100), description: text.slice(0, 12000),
    executor: "human", assigneeId: "", dueAt: "", reviewerId: "", dependencyIds: [],
    sourceMessageIds: context.sources.map(m => m.id),
    inputResources: assignmentDocuments(context), expertIds: [], expectedOutputs: "", acceptance: "",
  };
}

const invalid = () => new Error("Echo 返回的分工格式不完整，请重试或手动整理。");
const string = (value: unknown, max: number) => {
  if (value == null) return "";
  if (typeof value !== "string" || value.length > max) throw invalid();
  return value.trim();
};
const ids = (value: unknown) => {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 50 || !value.every(id => typeof id === "string" && id.length > 0)) throw invalid();
  return [...new Set<string>(value)];
};
function validDate(date: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date))
    && new Date(date).toISOString().slice(0, 10) === date;
}

/** Never resolve display names, model-supplied paths, or arbitrary project document IDs. */
export function parseAssignment(raw: string, context: AssignmentContext) {
  let data;
  try { data = JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1")); }
  catch { throw invalid(); }
  if (!Array.isArray(data?.tasks) || data.tasks.length > 12) throw invalid();
  if (!data.tasks.length) throw new Error("没有提取到明确的待办，请补充工作目标或手动整理。");
  const people = new Set(context.people.map(p => p.id));
  const experts = new Set(context.experts.map(p => p.id));
  const available = new Map(assignmentDocuments(context).map(file => [file.id, file]));
  const sources = new Set(context.sources.map(m => m.id));
  const warnings = new Set<string>();
  function person(value: unknown) {
    const id = string(value, 200);
    if (id && !people.has(id)) warnings.add("有成员身份无法确认，请选择负责人或审核人。");
    const selected = context.people.find(p => p.id === id);
    if (selected && context.people.some(p => p.id !== id && p.name === selected.name)
      && !context.sources.some(m => m.mentionIds?.includes(id) || m.author.id === id)) {
      warnings.add("项目中有同名成员，请核对身份后指定负责人或审核人。");
      return "";
    }
    return people.has(id) ? id : "";
  }
  const items: AssignmentItem[] = data.tasks.map((row: Record<string, unknown>) => {
    if (!row || typeof row !== "object") throw invalid();
    const id = string(row.id, 64);
    const title = string(row.title, 300);
    if (!id || !title || (row.executor != null && row.executor !== "human" && row.executor !== "echo")) throw invalid();
    const sourceIds = ids(row.sourceMessageIds);
    if (sourceIds.some(id => !sources.has(id))) throw new Error("分工引用了选择范围外的消息，请重新提取。");
    const sourceMessageIds = [...sources].filter(id => !sourceIds.length || sourceIds.includes(id));
    const suggested = ids(row.collaboratingExperts);
    const expertIds = suggested.filter(id => experts.has(id));
    if (suggested.length !== expertIds.length) warnings.add("有专家未启用或已移除，请核对协作人。");
    const date = string(row.dueAt, 100);
    if (date && !validDate(date)) warnings.add("部分日期不明确，请核对截止时间。");
    if (row.dependencies == null) warnings.add("请确认未注明前置任务的工作项能否独立开始。");
    const inputResources = ids(row.inputResources).map(id => {
      const file = available.get(id);
      if (!file) throw new Error("分工引用了所选讨论以外的资料，请手动选择。");
      return file;
    });
    return {
      id, title, description: string(row.description, 12000), acceptance: string(row.acceptanceCriteria, 4000),
      expectedOutputs: string(row.expectedOutputs, 2000), assigneeId: person(row.owner), reviewerId: person(row.reviewer),
      dueAt: validDate(date) ? date : "", executor: row.executor === "echo" ? "echo" : "human",
      sourceMessageIds, inputResources, expertIds, dependencyIds: ids(row.dependencies),
    };
  });
  validateProjectDependencies(items);
  const omitted = [...available.values()].filter(file => !items.some(t => t.inputResources.some(input => input.id === file.id)));
  if (omitted.length) warnings.add("未选为输入的讨论资料：" + omitted.map(file => file.title).join("、") + "。可在分工中添加。");
  return { items, warning: [...warnings].join("") };
}

export function validateAssignment(items: AssignmentItem[], context: AssignmentContext) {
  if (!items.length || items.length > 12) throw new Error("一次可分配 1 至 12 项任务。");
  validateProjectDependencies(items);
  for (const item of items) {
    if (!item.title.trim() || item.title.length > 300) throw new Error("请填写任务名称，最多 300 字。");
    if (item.dueAt && !validDate(item.dueAt)) throw new Error("请检查截止日期。");
    if (item.dueAt && items.some(other => item.dependencyIds.includes(other.id) && other.dueAt > item.dueAt)) {
      throw new Error("截止时间不能早于前置任务。");
    }
    if ([item.reviewerId, item.assigneeId, ...(item.collaboratorIds ?? [])].some(id => id && !context.people.some(person => person.id === id))
        || item.expertIds.some(id => !context.experts.some(expert => expert.id === id))) {
      throw new Error("成员或专家的权限已变化，请重新选择。");
    }
    if (!item.sourceMessageIds.length || item.sourceMessageIds.some(id => !context.sources.some(m => m.id === id && !m.retracted))) {
      throw new Error("来源讨论已变化或撤回，请重新选择。");
    }
    for (const file of item.inputResources) {
      if (!context.documents.some(doc => file.id === doc.id && file.version === doc.version && file.title === doc.title)) {
        throw new Error("「" + file.title + "」已变化或无权访问，请移除后重新选择。");
      }
    }
  }
}

export function assignmentDescription(item: AssignmentItem, items: AssignmentItem[], context: AssignmentContext) {
  const person = (id: string) => context.people.find(person => person.id === id)?.name;
  const text = [
    item.description.trim(),
    item.executor === "echo" ? "执行方式：交给 Echo（需手动授权）" : "执行方式：真人执行",
    item.expertIds.length && "协作专家：" + context.experts.filter(e => item.expertIds.includes(e.id)).map(e => e.name).join("、"),
    item.reviewerId && "建议审核人：" + person(item.reviewerId),
    item.dueAt && "截止日期：" + item.dueAt,
    item.dependencyIds.length && "请等待以下任务交付后再开始：" + items.filter(other => item.dependencyIds.includes(other.id)).map(other => other.title).join("、"),
    item.inputResources.length && "输入资料：" + item.inputResources.map(doc => doc.title + (doc.version ? " V" + doc.version : "")).join("、"),
    item.expectedOutputs && "预期成果：" + item.expectedOutputs,
  ].filter(Boolean).join("\n");
  if (text.length > 12000) throw new Error("共享任务说明过长，请缩短后再分配。");
  return text;
}

type AssignmentTarget = { account: string; sharedId?: string; actorId: string; assignmentId: string; structured?: boolean };
export function assignmentTasks(items: AssignmentItem[], context: AssignmentContext, target: AssignmentTarget): TaskItem[] {
  validateAssignment(items, context);
  const { assignmentId, account, sharedId, actorId } = target;
  const ids = new Map(items.map(item => [item.id, "task_" + crypto.randomUUID()]));
  const createdAt = new Date().toISOString();
  return items.map(item => {
    const sources = context.sources.filter(m => item.sourceMessageIds.includes(m.id));
    const source = sources[sources.length - 1];
    return {
      id: ids.get(item.id)!, title: item.title.trim(), createdAt,
      description: sharedId && !target.structured ? assignmentDescription(item, items, context) : item.description.trim(),
      acceptance: item.acceptance, scope: "personal", source: "discussion", status: "pending",
      sourceMessageId: source.id, sourceMessageIds: item.sourceMessageIds,
      sourceAuthorId: source.author.id, sourceAuthorName: source.author.name,
      sourceReferenceIds: sources.flatMap(m => m.references ?? []).filter(ref => ref.kind !== "document"),
      assignmentId, assignmentItemId: item.id, creatorId: actorId,
      ...(sharedId && !target.structured && { assignmentDescription: item.description.trim() }),
      dueAt: item.dueAt || undefined, executor: item.executor,
      assigneeId: item.assigneeId || undefined, reviewerId: item.reviewerId || undefined,
      collaboratorIds: item.collaboratorIds,
      expertIds: item.expertIds, inputResources: item.inputResources, expectedOutputs: item.expectedOutputs,
      dependencyIds: item.dependencyIds.map(dep => ids.get(dep)!),
      localTaskSource: !sharedId,
      ...(sharedId && {
        originShared: { account, projectId: sharedId },
        sharedTasks: { [account]: { projectId: sharedId, requestId: crypto.randomUUID() } },
      }),
    };
  });
}
