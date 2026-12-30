import type { LocalProjectDecision, ProjectMeta, TaskItem } from "@/stores/projects-store";
import type { UnifiedTask } from "./project-tasks";
import type { ProjectDecision, TeamProjectSnapshot } from "./team-project-client";

export type ProjectMemoryKind = "约束" | "经验" | "决定";

/** Keep existing clients and the decisions API readable without a new schema. */
export function formatProjectMemory(input: { kind: ProjectMemoryKind; scope?: string; content: string }) {
  const scope = input.scope?.trim();
  if (scope && /[\[\]\r\n]/u.test(scope)) throw new Error("适用范围不能包含方括号或换行");
  return [scope && `[范围:${scope}]`, `[${input.kind}]`, input.content.trim()].filter(Boolean).join(" ");
}

export function parseProjectMemory(text: string) {
  const match = /^\s*(?:\[范围[:：]([^\]\r\n]+)\]\s*)?(?:\[(约束|经验|决定)\]\s*)?/u.exec(text)!;
  return {
    kind: (match[2] ?? "决定") as ProjectMemoryKind,
    scope: match[1]?.trim() ?? "",
    content: text.slice(match[0].length).trim(),
  };
}

type Decision = LocalProjectDecision | ProjectDecision;
type Reference = { id: string; revision: string | number };
/** Store version references only. Never copy team text into the personal catalog,
 * backups or a message. Both UI and native prompt assembly recheck visibility. */
export interface ProjectMemorySelection {
  projectId: string;
  account?: string;
  decisions: Reference[];
}
const revisionOf = (decision: Decision) => "revision" in decision ? decision.revision : decision.updatedAt;

function terms(text: string) {
  // Han bigrams work without a locale-specific tokenizer on older WebViews.
  const tokens = new Set<string>();
  for (const word of text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9_-]{2,}/gu) ?? []) {
    if (/^[a-z0-9_-]/u.test(word)) tokens.add(word);
    else for (let i = 1; i < word.length; ++i) tokens.add(word.slice(i - 1, i + 1));
  }
  return tokens;
}

// Match whole technical names (API should not match FastAPI). Ignore common
// explicit exclusions. A user can still select a record for one task by ID.
export function matchesProjectScope(scope: string, text: string) {
  if (!scope || scope === "全项目") return true;
  const query = text.toLowerCase();
  return scope.toLowerCase().split(/[,，、/]+/u).some(part => {
    const name = part.trim();
    if (!name) return false;
    for (let index = query.indexOf(name); index !== -1; index = query.indexOf(name, index + name.length)) {
      const prefix = query.slice(Math.max(0, index - 12), index);
      const next = query[index + name.length] || "";
      if (/^(?:[a-z0-9_])/u.test(name) && /[a-z0-9_]$/u.test(prefix)) continue;
      if (/[a-z0-9_]$/u.test(name) && /[a-z0-9_]/u.test(next)) continue;
      if (/(?:不(?:涉及|含|包括|改|动|考虑|使用|依赖)|排除|忽略|跳过|无需修改|without|exclude)\s*$/u.test(prefix)) continue;
      return true;
    }
    return false;
  });
}

function select(projectId: string, account: string | undefined, decisions: Decision[], query: string, explicit: Set<string>, chosen?: Reference): ProjectMemorySelection {
  const text = query.slice(0, 8000).toLowerCase();
  const requested = terms(text);
  const ranked = decisions.flatMap(d => {
    if (d.status !== "active" || !d.id || !revisionOf(d) || !d.content?.trim()) return [];
    const { kind, scope, content } = parseProjectMemory(d.content);
    const selected = d.id === chosen?.id && revisionOf(d) === chosen.revision;
    const direct = selected || explicit.has(d.id);
    const scoped = scope && scope !== "全项目";
    if (!direct && scoped && !matchesProjectScope(scope, text)) return [];
    let score = 0;
    for (const token of terms(content.slice(0, 2000))) if (requested.has(token)) score++;
    if (!score && !direct && !scoped && kind !== "约束") return [];
    return [{ id: d.id, revision: revisionOf(d), priority: selected ? 4 : direct ? 3 : kind === "约束" ? 2 : scoped ? 1 : 0, score }];
  });
  ranked.sort((a, b) => b.priority - a.priority || b.score - a.score);
  if (chosen && ranked[0]?.priority !== 4) throw new Error("所选项目记忆已变化或不可用，请重新选择");
  return { projectId, account, decisions: ranked.slice(0, 8).map(({ id, revision }) => ({ id, revision })) };
}

function localDecisions(project: ProjectMeta) {
  return (project.decisions ?? []).filter(d => !("originShared" in d && d.originShared));
}

export function localProjectMemory(project: ProjectMeta, message: string, task?: TaskItem, chosen?: Reference) {
  const refs = task?.sourceReferenceIds?.filter(r => r.kind === "decision").map(r => r.id);
  const query = task ? [task.title, task.description, task.expectedOutputs, task.acceptance].join(" ") : message;
  return select(project.id, undefined, localDecisions(project), query, new Set(refs), chosen);
}

export function teamProjectMemory(snapshot: TeamProjectSnapshot, account: string, query: string, task?: TaskItem, chosen?: Reference) {
  if (!account || !snapshot.id) throw new Error("无法确认项目记忆所属账号");
  const sameScope = task?.originShared?.account === account && task.originShared.projectId === snapshot.id;
  const refs = sameScope ? task.sourceReferenceIds?.filter(r => r.kind === "decision").map(r => r.id) : [];
  return select(snapshot.id, account, snapshot.decisions ?? [], query, new Set(refs), chosen);
}

/** Resolve only the original version. Retired, hidden or replaced records never
 * silently become evidence for an older execution. */
export function projectTaskMemory(project: ProjectMeta, row: UnifiedTask, account: string, sharedId?: string, snapshot?: TeamProjectSnapshot | null) {
  if (!row.sessionId) return;
  const conversation = project.conversations.find(c => c.sessionId === row.sessionId);
  const selection = conversation?.executionMemory;
  if (!selection) return;
  const origin = conversation.originShared;
  if (origin) {
    const mirror = project.originShared;
    if (!account || account !== origin.account || !sharedId || sharedId !== origin.projectId || snapshot?.id !== sharedId ||
        project.sharedProjects?.[account] !== sharedId || project.deletedSharedProjects?.[account] === sharedId ||
        (mirror && (mirror.account !== account || mirror.projectId !== sharedId)) ||
        selection.account !== account || selection.projectId !== sharedId || origin.taskId !== row.remote?.id) return;
  } else if (selection.account !== undefined || selection.projectId !== project.id || !row.private) return;
  const available: Decision[] = origin ? snapshot!.decisions : localDecisions(project);
  const decisions = selection.decisions.flatMap(ref => {
    const current = available.find(d => d.id === ref.id && d.status === "active");
    if (!current) return [];
    const version = revisionOf(current) === ref.revision ? current : current.history?.find(h =>
      "revision" in h ? h.revision === ref.revision && h.status === "active" : h.updatedAt === ref.revision);
    if (!version) return [];
    return [{ ...ref, content: version.content, rationale: version.rationale,
      sourceMessageId: version === current ? current.sourceMessageId : undefined,
      sourceTaskId: version === current ? current.sourceTaskId ?? undefined : undefined,
      changed: revisionOf(current) !== ref.revision }];
  });
  return { ...selection, decisions, omitted: selection.decisions.length - decisions.length };
}
