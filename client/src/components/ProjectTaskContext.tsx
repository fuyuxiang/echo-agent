import { Input } from "@/components/ui/input";
import { useState } from "react";
import { sourceDocuments, validateProjectDependencies } from "@/lib/project-assignment";
import type { ProjectChatAttachment, ProjectChatExpert, ProjectChatMessage } from "@/lib/project-conversation";
import { isPersonalProjectDocument } from "@/lib/project-files";
import { canEditTeamProject, type TeamProjectSnapshot, type TeamTask } from "@/lib/team-project-client";
import type { ProjectMeta, TaskItem } from "@/stores/projects-store";
import type { UnifiedTask } from "@/lib/project-tasks";

type Scope = {
  project: ProjectMeta;
  snapshot: TeamProjectSnapshot | null;
  experts?: ProjectChatExpert[];
  rows: UnifiedTask[];
  messages?: ProjectChatMessage[];
};
type Option = { id: string; title: string };
export function taskDocuments(project: ProjectMeta, snapshot: TeamProjectSnapshot | null): ProjectChatAttachment[] {
  return snapshot ? snapshot.assets.filter(a => a.status === "ready" && (!a.currentDocumentId || a.currentDocumentId === a.id))
    .map(({ id, title, version }) => ({ id, title, version }))
    : project.assets.filter(a => a.kind === "file" && !!a.path && isPersonalProjectDocument(a))
      .map(a => ({ id: a.id, title: a.name }));
}

export function sameDocument(a: ProjectChatAttachment, b: ProjectChatAttachment) {
  return a.id === b.id && a.version === b.version && a.title === b.title;
}

function Choices({ label, options, selected, onCheck }: { label: string; options: Option[]; selected: Set<string>; onCheck?: (id: string) => void }) {
  const [query, setQuery] = useState("");
  if (!options.length) return null;
  return <details className="project-task-choices" open={!!selected.size}>
    <summary>{label}</summary>
    {options.length > 8 && <Input embedded type="search" aria-label={"搜索" + label} placeholder="搜索…" value={query} onChange={e => setQuery(e.target.value)} />}
    <div>{options.filter(o => o.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(option =>
      <label key={option.id}>
        <input type="checkbox" defaultChecked={selected.has(option.id)}
          onChange={e => {
            if (e.target.checked) { selected.add(option.id); onCheck?.(option.id); }
            else selected.delete(option.id);
          }} />
        {option.title}
      </label>)}</div>
  </details>;
}

function checkDependencies(tasks: { id: string; dependencyIds?: string[] }[], root: { id: string; dependencyIds: string[] }) {
  const reachable = new Map([[root.id, root]]);
  const index = new Map(tasks.map(t => [t.id, t]));
  for (const task of reachable.values()) for (const id of task.dependencyIds) {
    const found = index.get(id);
    if (found && !reachable.has(id)) reachable.set(id, { id, dependencyIds: found.dependencyIds ?? [] });
  }
  validateProjectDependencies([...reachable.values()]);
}

/** A claim can precede a run by several seconds. A grant reserves execution even earlier. */
export function taskExecutionReserved(snapshot: TeamProjectSnapshot | null, task: TeamTask) {
  return !!task.executionGrant || !!task.executionBusy || !!snapshot?.runs?.some(run => run.taskId === task.id && run.status === "running" && !run.executionExpired);
}

export function canChangeTaskInputs(snapshot: TeamProjectSnapshot, task: TeamTask, actor?: string) {
  return snapshot.taskDependencies === true && !!actor && canEditTeamProject(snapshot.role)
    && (snapshot.role === "admin" || task.creatorId === actor || task.assigneeId === actor)
    && ["pending", "blocked"].includes(task.status) && task.deliveryStatus !== "submitted"
    && !taskExecutionReserved(snapshot, task);
}

/** Editing an existing shared task uses only server identities, even when a local copy exists. */
export function teamTaskInputsForm(project: ProjectMeta, snapshot: TeamProjectSnapshot, task: TeamTask) {
  const docKey = (file: ProjectChatAttachment) => JSON.stringify([file.id, file.version]);
  const docs = taskDocuments(project, snapshot);
  const resources = new Map(docs.map(doc => [docKey(doc), doc]));
  const inputs = new Set(task.inputResources?.map(docKey));
  const dependencies = new Set(task.dependencyIds);
  const tasks = new Map(snapshot.tasks.filter(other => other.id !== task.id).map(other => [other.id, other.title]));
  const remove = "（不可用，请取消选择）";
  for (const dep of dependencies) if (!tasks.has(dep)) tasks.set(dep, "原前置任务" + remove);
  for (const input of task.inputResources ?? []) if (!resources.has(docKey(input))) resources.set(docKey(input), input);
  return {
    element: <div className="project-task-context-form">
      <small>将同步给项目成员。若资料有新版本，请取消旧版并重新选择。</small>
      <Choices label="前置任务" options={Array.from(tasks, ([id, title]) => ({ id, title }))} selected={dependencies} />
      <Choices label="输入资料" options={Array.from(resources, ([id, file]) => ({
        id, title: file.title + (file.version ? " · V" + file.version : "") + (docs.some(d => sameDocument(d, file)) ? "" : remove),
      }))} selected={inputs} />
      {!tasks.size && !resources.size && <small>请先创建其他任务或添加共享资料。</small>}
    </div>,
    read(live: TeamProjectSnapshot) {
      if (dependencies.size > 20 || inputs.size > 20) throw new Error("前置任务与输入资料各最多选择 20 项。");
      const dependencyIds = [...dependencies];
      checkDependencies(live.tasks, { id: task.id, dependencyIds });
      const available = taskDocuments(project, live);
      const inputResources = Array.from(inputs, id => {
        const file = resources.get(id)!;
        if (!file.version || !available.some(doc => sameDocument(doc, file)))
          throw new Error("「" + file.title + "」版本已变化或不可访问，请重新选择。");
        return { id: file.id, title: file.title, version: file.version };
      });
      return { expectedRevision: task.revision, dependencyIds, inputResources };
    },
  };
}

/** Each prompt owns independent choices, never the workspace composer's attachments or private drafts. */
export function taskContextForm(scope: Scope, source?: ProjectChatMessage, editing?: TaskItem) {
  const docs = taskDocuments(scope.project, scope.snapshot);
  const availableFiles = new Map(docs.map(doc => [doc.id, doc]));
  const initialRevisions = new Map(!scope.snapshot ? scope.project.assets.map(asset => [asset.id, asset.fileRevision] as const) : []);
  const files = new Map(availableFiles);
  const inherited = editing?.inputResources ?? (source ? sourceDocuments([source]) : []);
  for (const doc of inherited) {
    // Only upgrade an older, unversioned reference when its identity still matches.
    if (doc.version !== undefined || files.get(doc.id)?.title !== doc.title) files.set(doc.id, doc);
  }
  const inputs = new Set(inherited.map(doc => doc.id));
  const changed = new Set(inherited.filter(file => editing?.inputRevisions?.[file.id] &&
    editing.inputRevisions[file.id] !== initialRevisions.get(file.id)).map(file => file.id));
  const members = scope.snapshot?.members.filter(m => m.status === "active" && canEditTeamProject(m.role)) ?? [];
  const collaborators = new Set(editing?.collaboratorIds ?? members.filter(m => source?.mentionIds?.includes(m.userId)).map(m => m.userId));
  const experts = (scope.experts ?? []).filter(e => e.mode !== "paused");
  const expertsById = new Map(experts.map(e => [e.id, e.name]));
  const expertIds = new Set(editing?.expertIds ?? experts.filter(e => source?.mentionIds?.includes(e.id)).map(e => e.id));
  if (scope.experts) for (const id of expertIds) if (!expertsById.has(id)) expertsById.set(id, "专家已暂停或不可用，请取消选择");
  const dependencies = new Set(editing?.dependencyIds);
  const structured = scope.snapshot?.assignmentBatches === true;
  const candidates = new Map(scope.rows.filter(r => (structured ? !!r.remote : !scope.snapshot && r.private)
    && r.id !== editing?.id).map(row => [row.id, row.title]));
  for (const id of dependencies) if (!candidates.has(id)) candidates.set(id, "任务已移除或不可见，请取消选择");
  const references = [...new Map((source?.references ?? editing?.sourceReferenceIds ?? [])
    .filter(r => r.kind !== "document").map(r => [r.kind + ":" + r.id, r])).values()];
  const links = new Set(references.map(r => r.kind + ":" + r.id));
  for (const row of scope.rows) {
    const id = scope.snapshot ? row.remote?.id : row.private ? row.id : undefined;
    if (id && id !== editing?.id && !links.has("task:" + id)) references.push({ kind: "task", id, title: row.title });
  }
  for (const d of (scope.snapshot ? scope.snapshot.decisions : scope.project.decisions) ?? []) {
    if (d.status === "active" && !links.has("decision:" + d.id)) references.push({ kind: "decision", id: d.id, title: d.content });
  }
  let dueAt = editing?.dueAt ?? "";
  return {
    element: <div className="project-task-context-form">
      {source && <small>来自 {source.author.name} 的讨论</small>}
      {source?.missingDocuments && <small role="alert">原消息有资料已移除或不可用，请核对输入资料。</small>}
      <Choices label="输入资料" options={Array.from(files.values(), file => ({
        id: file.id,
        title: file.title + (file.version ? " · V" + file.version : "")
          + (changed.has(file.id) ? "（已更新，重新勾选以使用新版）" : "")
          + (availableFiles.has(file.id) && sameDocument(availableFiles.get(file.id)!, file) ? "" : "（资料已变化或无权访问，请取消选择）"),
      }))} selected={inputs} onCheck={id => changed.delete(id)} />
      <Choices label="协作成员" options={members.map(m => ({ id: m.userId, title: m.displayName + " · @" + m.username }))} selected={collaborators} />
      <Choices label="协作专家" options={Array.from(expertsById, ([id, title]) => ({ id, title }))} selected={expertIds} />
      <Choices label="关联讨论、任务与决定" options={references.map(r => ({ id: r.kind + ":" + r.id, title: r.title }))} selected={links} />
      <Choices label="前置任务" options={Array.from(candidates, ([id, title]) => ({ id, title }))} selected={dependencies} />
      {(!scope.snapshot || structured) && <details className="project-task-choices" open={!!dueAt}>
        <summary>截止日期</summary><Input embedded aria-label="截止日期" type="date" defaultValue={dueAt} onChange={e => { dueAt = e.target.value; }} />
      </details>}
      {!!scope.snapshot && <small>{structured ? "分工、资料引用和前置任务会同步给项目成员。" :
        "负责人会同步给团队。资料、协作成员与专家的选择保留在本机，其他成员可从来源讨论核对。"}</small>}
    </div>,
    read(live: Scope) {
      if (scope.snapshot && (live.snapshot?.id !== scope.snapshot.id || !canEditTeamProject(live.snapshot.role))) {
        throw new Error("项目或编辑权限已变化，请重新打开任务。");
      }
      const available = taskDocuments(live.project, live.snapshot);
      const revisions = new Map<string, string>();
      const inputResources = Array.from(inputs, id => {
        const file = files.get(id)!;
        if (!available.some(doc => sameDocument(doc, file))) throw new Error("「" + file.title + "」已变化或无权访问，请取消选择或重新打开任务。");
        if (!live.snapshot) {
          const revision = live.project.assets.find(a => a.id === id)?.fileRevision;
          if (changed.has(id)) throw new Error("「" + file.title + "」已更新，请重新勾选以使用新版。");
          if (revision !== initialRevisions.get(id)) throw new Error("「" + file.title + "」在编辑期间有更新，请重新打开任务核对。");
          if (revision) revisions.set(id, revision);
        }
        return file;
      });
      if (Array.from(collaborators).some(id => !live.snapshot?.members.some(m =>
        m.userId === id && m.status === "active" && canEditTeamProject(m.role)))) {
        throw new Error("协作成员已不可用，请重新选择。");
      }
      if (scope.experts && Array.from(expertIds).some(id => !live.experts?.some(e => e.id === id && e.mode !== "paused"))) {
        throw new Error("协作专家已暂停或移除，请重新选择。");
      }
      const sourceReferenceIds = references.filter(r => links.has(r.kind + ":" + r.id));
      for (const ref of sourceReferenceIds) {
        const available = ref.kind === "message"
          ? !live.messages?.some(message => message.id === ref.id && message.retracted)
          : ref.kind === "task"
            ? live.rows.some(row => live.snapshot ? row.remote?.id === ref.id : row.private && row.id === ref.id)
            : (live.snapshot ? live.snapshot.decisions : live.project.decisions)?.some(d => d.id === ref.id && d.status === "active");
        if (!available) throw new Error("「" + ref.title + "」已变化或不可访问，请取消关联。");
      }
      const dependencyIds = [...dependencies];
      if (structured) {
        if (!live.snapshot?.assignmentBatches) throw new Error("项目能力已变化，请刷新后重新选择。");
        if (dependencyIds.length > 20 || inputResources.length > 20) throw new Error("前置任务与输入资料各最多选择 20 项。");
        if (expertIds.size > 8 || collaborators.size > 50) throw new Error("协作专家最多选择 8 位，协作成员最多选择 50 位。");
        if (inputResources.some(file => !file.version)) throw new Error("输入资料缺少版本，请刷新后重新选择。");
        if (dependencyIds.some(id => !live.rows.find(row => row.id === id)?.remote)) throw new Error("前置任务已移除，请重新选择。");
      } else if (dependencyIds.length) {
        const tasks = live.rows.filter(r => r.private).map(row => ({ id: row.id, dependencyIds: row.local?.dependencyIds }));
        checkDependencies(tasks, { id: editing?.id ?? "new:" + crypto.randomUUID(), dependencyIds });
      }
      return {
        inputResources, inputRevisions: revisions.size ? Object.fromEntries(revisions) : undefined,
        dependencyIds, expertIds: [...expertIds], collaboratorIds: [...collaborators], dueAt: dueAt || undefined,
        sourceReferenceIds,
      };
    },
  };
}
