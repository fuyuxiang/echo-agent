import { InlineButton } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ListChecks, Plus, Trash2, X } from "lucide-react";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { useProjectsStore } from "@/stores/projects-store";
import type { ProjectChatAttachment, ProjectChatAuthor, ProjectChatDraft, ProjectChatMessage } from "@/lib/project-conversation";
import { manualAssignment, sourceDocuments, validateAssignment, type AssignmentContext, type AssignmentItem } from "@/lib/project-assignment";
import { assignmentKey, commitAssignment, confirmedAssignmentTask, proposeAssignment, type AssignmentScope } from "@/lib/project-assignment-actions";
import { canEditTeamProject } from "@/lib/team-project-client";
import { useModalFocus } from "@/lib/use-modal-focus";
import { Select } from "./Select";
import "@/styles/project-assignment.css";

interface Props extends Omit<AssignmentScope, "assertCurrent"> {
  scope: string;
  messages: ProjectChatMessage[];
  members: ProjectChatAuthor[];
  documents: ProjectChatAttachment[];
  canEdit: boolean;
  onOpenTask: (id: string) => void;
}
interface Proposal {
  scope: string;
  sources: ProjectChatMessage[];
  items: AssignmentItem[];
  localRevisions?: Map<string, string | undefined>;
  editing?: boolean;
  busy?: "提取中" | "分配中";
  error?: string;
  warning?: string;
  failures?: Map<string, string>;
}
function errorText(error: unknown) {
  return String(error || "操作未完成，请重试。").replace(/^Error:\s*/, "");
}
function assignmentContext(props: Props, sources: ProjectChatMessage[]): AssignmentContext {
  const members = props.workspace.snapshot?.members;
  return {
    sources,
    people: props.members.filter(person => person.kind === "human" && (!props.sharedId ||
      members?.some(m => m.userId === person.id && m.status === "active" && canEditTeamProject(m.role))))
      .map(person => ({ ...person, username: props.sharedId ? members?.find(m => m.userId === person.id)?.username : undefined })),
    experts: props.members.filter(m => m.kind === "expert"),
    documents: props.documents,
  };
}

/** The conversation owns the insertion point. All committed cards use the regular project task selector. */
export function useProjectAssignment(props: Props) {
  const { sharedId, account, project } = props;
  const boundary = useOrgSessionStore(s => s.boundaryRevision);
  const scope = JSON.stringify([props.scope, account, boundary, project.cwd, props.modelId]);
  const [stored, setStored] = useState<Proposal>();
  const plan = stored?.scope === scope ? stored : undefined;
  const active = useRef({ scope, canEdit: props.canEdit, mounted: true });
  active.current.scope = scope;
  active.current.canEdit = props.canEdit;
  const generation = useRef(0);
  const locked = useRef(false);
  useEffect(() => {
    active.current.mounted = true;
    return () => { active.current.mounted = false; generation.current++; locked.current = false; };
  }, [scope]);
  const dismiss = () => { generation.current++; locked.current = false; setStored(undefined); };
  const operation = (request: number): AssignmentScope => ({
    ...props, assertCurrent() {
      if (!active.current.mounted || active.current.scope !== scope || !active.current.canEdit
        || useOrgSessionStore.getState().boundaryRevision !== boundary || generation.current !== request) {
        throw new Error("项目身份或权限已变化，请重新打开。");
      }
    },
  });

  const extract = async (messages: ProjectChatMessage[], draft?: ProjectChatDraft) => {
    if (!props.canEdit || locked.current) return;
    const sources = [...new Map(messages.map(m => [m.id, m])).values()].sort((a, b) => a.sequence - b.sequence);
    const base = { scope, sources, items: [], localRevisions: sharedId ? undefined : new Map(project.assets.map(a => [a.id, a.fileRevision])) };
    if (draft) {
      const actor = sharedId ? useOrgSessionStore.getState().session?.user?.id : "self";
      const matches = props.messages.filter(m => m.author.id === actor && m.text === draft.text && !m.retracted
        && m.sequence > (sources[sources.length - 1]?.sequence ?? 0));
      if (matches.length !== 1) {
        setStored({ ...base, sources: [], error: "发送回执缺少消息编号，请从已送达的消息重新提取。" });
        return;
      }
      sources.push(matches[0]);
    }
    if (!sources.length || sources.length > 20 || sources.some(m => !m.id || m.retracted || m.author.kind === "system")) {
      setStored({ ...base, sources: [], error: "请选取 1 至 20 条未撤回的讨论消息。" });
      return;
    }
    if (sources.some(m => m.missingDocuments)) {
      setStored({ ...base, sources: [], error: "部分消息引用的资料已移除，请重新选择。" });
      return;
    }
    try { sourceDocuments(sources); } catch (error) {
      setStored({ ...base, sources: [], error: errorText(error) });
      return;
    }
    const remote = confirmedAssignmentTask(props.workspace.snapshot, sharedId, sources);
    if (remote) {
      dismiss();
      props.onOpenTask(remote);
      return;
    }
    const key = assignmentKey(sources, account, sharedId);
    const existing = useProjectsStore.getState().projects.find(p => p.id === project.id)?.tasks.filter(t => t.assignmentId === key);
    if (existing?.length) {
      dismiss();
      props.onOpenTask((existing.find(t => !t.sharedTasks?.[account]?.taskId) ?? existing[0]).id);
      return;
    }
    const request = ++generation.current;
    locked.current = true;
    setStored({ ...base, busy: "提取中" });
    try {
      const result = await proposeAssignment(operation(request), assignmentContext(props, sources));
      if (request === generation.current) setStored({ ...base, ...result });
    } catch (error) {
      if (request === generation.current) setStored({ ...base, error: errorText(error) });
    } finally {
      if (request === generation.current) locked.current = false;
    }
  };
  const sourceId = plan?.sources[plan.sources.length - 1]?.id;
  if (!plan || !props.canEdit) return { extract, card: null, sourceId };
  const context = assignmentContext(props, plan.sources);
  if (plan.localRevisions) {
    const versions = new Map(project.assets.map(a => [a.id, a.fileRevision]));
    context.documents = context.documents.filter(doc => versions.has(doc.id) && plan.localRevisions?.has(doc.id)
      && versions.get(doc.id) === plan.localRevisions.get(doc.id));
  }
  const update = (changes: Partial<Proposal>) => setStored({ ...plan, ...changes });
  const commit = async (retryId?: string) => {
    if (locked.current) return;
    const request = ++generation.current;
    locked.current = true;
    update({ busy: "分配中", error: "" });
    try {
      const result = await commitAssignment(operation(request), context, plan.items, retryId);
      if (request !== generation.current) return;
      const failures = new Map(plan.failures);
      if (retryId) failures.delete(retryId);
      result.forEach((error, id) => failures.set(id, error));
      if (!failures.size) dismiss();
      else update({ failures, busy: undefined, editing: false, error: "" });
    } catch (error) {
      if (request !== generation.current) return;
      const key = assignmentKey(plan.sources, account, sharedId);
      const saved = useProjectsStore.getState().projects.find(p => p.id === project.id)?.tasks.filter(t => t.assignmentId === key) ?? [];
      if (!saved.length) {
        update({ busy: undefined, error: errorText(error) });
      } else {
        // The confirmed batch is immutable after the first save attempt.
        // Only retry its existing request IDs, including when storage failed.
        const failures = new Map(plan.failures);
        for (const task of saved) {
          if (sharedId && !task.sharedTasks?.[account]?.taskId && (!retryId || task.id === retryId)) failures.set(task.id, errorText(error));
        }
        if (failures.size) update({ failures, editing: false, busy: undefined, error: "" });
        else dismiss(); // Local persistence errors are shown at project level.
      }
    } finally {
      if (request === generation.current) locked.current = false;
    }
  };
  const name = (id: string) => props.members.find(m => m.id === id)?.name || "待确认";
  const change = (items: AssignmentItem[]) => update({ items, error: "" });
  const card = <section className="project-assignment" aria-label="任务分工建议">
    <header><ListChecks size={18} /><strong>Echo · 任务分工</strong>
      <small>{plan.busy ?? (plan.failures ? plan.failures.size + " 项待同步" : plan.items.length ? "待确认" : "未提取")}</small>
      <InlineButton type="button" className="pd-btn pd-btn--ghost" aria-label="关闭分工建议" disabled={plan.busy === "分配中"} onClick={dismiss}><X size={15} /></InlineButton>
    </header>
    {!!plan.items.length && <>
      <div className="project-assignment-line project-assignment-head"><span>工作项</span>{sharedId && <span>负责人</span>}<span>执行与协作</span><span>截止</span></div>
      {plan.items.map(item => <div className="project-assignment-line" key={item.id}>
        <div><strong>{item.title}</strong>
          {!!(item.dependencyIds.length || item.reviewerId) && <small className="project-assignment-note">{[
            item.dependencyIds.length ? "等待 " + item.dependencyIds.length + " 项交付" : "",
            item.reviewerId ? name(item.reviewerId) + " 审核" : "",
          ].filter(Boolean).join(" · ")}</small>}
        </div>{sharedId && <span>{item.assigneeId ? name(item.assigneeId) : "待确认"}</span>}
        <span>{[item.executor === "echo" ? "Echo" : "真人", ...(item.collaboratorIds ?? []).map(name), ...item.expertIds.map(name)].join(" · ")}</span>
        <span>{item.dueAt || "待确认"}</span>
      </div>)}
    </>}
    {plan.warning && <p>{plan.warning}</p>}
    {plan.error && !plan.editing && <p role="alert" className="project-inline-error">{plan.error}</p>}
    {plan.failures ? Array.from(plan.failures, ([id, reason]) => {
      const task = project.tasks.find(t => t.id === id);
      return <div className="project-assignment-retry" key={id}>
        <span>{task?.title} · {reason}</span>
        <InlineButton className="pd-btn" disabled={!!plan.busy} onClick={() => void commit(id)}>重试同步</InlineButton>
      </div>;
    }) : !plan.busy && !!plan.sources.length && <footer>
      <small>来自 {plan.sources.length} 条讨论</small>
      {!plan.items.length && <InlineButton className="pd-btn" onClick={() => void extract(plan.sources)}>重新提取</InlineButton>}
      {!!plan.items.length && <InlineButton className="pd-btn" onClick={() => update({ editing: true })}>调整分工</InlineButton>}
      <InlineButton className={"pd-btn" + (plan.items.length ? " pd-btn--primary" : "")}
        onClick={() => update({ editing: true, items: plan.items.length ? plan.items : [manualAssignment(context)], error: "" })}>
        {plan.items.length ? "确认并分配" : "手动整理"}
      </InlineButton>
    </footer>}
    {plan.editing && <AssignmentEditor items={plan.items} context={context} shared={!!sharedId}
      structured={!!props.workspace.snapshot?.assignmentBatches}
      grants={!!props.workspace.snapshot?.executionLeases && !!props.workspace.snapshot.reviewDocuments}
      busy={!!plan.busy} onChange={change} onClose={() => { if (!locked.current) update({ editing: false }); }} error={plan.error}
      onSubmit={() => {
        try { validateAssignment(plan.items, context); void commit(); }
        catch (error) { update({ error: errorText(error) }); }
      }} />}
  </section>;
  return { extract, card, sourceId };
}

function AssignmentEditor({ items, context, shared, structured, grants, busy, error, onChange, onClose, onSubmit }: {
  items: AssignmentItem[]; context: AssignmentContext; shared: boolean; structured: boolean; grants: boolean; busy: boolean; error?: string;
  onChange: (items: AssignmentItem[]) => void; onClose: () => void; onSubmit: () => void;
}) {
  const ref = useModalFocus<HTMLDivElement>(true, onClose);
  const patch = (id: string, change: Partial<AssignmentItem>) => onChange(items.map(row => row.id === id ? { ...row, ...change } : row));
  const memberOptions = context.people.map(p => <option value={p.id} key={p.id}>{p.name}
    {context.people.some(other => other.id !== p.id && other.name === p.name) && " · @" + (p.username || p.id)}</option>);
  const toggle = (ids: string[], id: string) => ids.includes(id) ? ids.filter(v => v !== id) : [...ids, id];
  return createPortal(<div className="modal-overlay" onClick={onClose}>
    <div ref={ref} className="create-colleague-dialog project-assignment-dialog" role="dialog" aria-modal="true"
      aria-label="确认任务分工" tabIndex={-1} onClick={e => e.stopPropagation()}>
      <div className="create-colleague-header"><h3>{shared ? "确认团队分工" : "确认任务分工"}</h3>
        <InlineButton className="create-colleague-close" aria-label="关闭分工" disabled={busy} onClick={onClose}><X size={18} /></InlineButton>
      </div>
      <div className="create-colleague-body">
        <p>{shared ? structured
          ? "任务说明、分工和所选资料名称对项目成员可见。前置成果验收并发布后才能开始后续任务。"
          : "当前组织服务只支持逐项创建。任务说明和资料名称对项目成员可见，依赖仅在本机检查，审核人是建议人选。"
          : "任务和分工仅保存在本机。"}{shared && grants && items.some(item => item.executor === "echo") ? "分配后，负责人可在任务详情单独授权 Echo 自动启动。" : "分配后需手动启动执行。"}</p>
        {items.map((row, index) => {
          const update = (value: Partial<AssignmentItem>) => patch(row.id, value);
          const label = "任务 " + (index + 1) + " ";
          const docs = new Map(context.documents.map(file => [file.id, file]));
          const unavailable = row.inputResources.filter(file => docs.get(file.id)?.title !== file.title || docs.get(file.id)?.version !== file.version);
          return <fieldset key={row.id} disabled={busy}>
            <div className="project-assignment-fields">
              <label>任务名称<Input embedded data-modal-initial-focus aria-label={label + "名称"} maxLength={300} value={row.title} onChange={e => update({ title: e.target.value })} /></label>
              {shared && <label>负责人<Select aria-label={label + "负责人"} value={row.assigneeId}
                onChange={e => update({ assigneeId: e.target.value, collaboratorIds: row.collaboratorIds?.filter(id => id !== e.target.value) })}><option value="">待认领</option>{memberOptions}</Select></label>}
              <label>执行方式<Select aria-label={label + "执行方式"} value={row.executor} onChange={e => update({ executor: e.target.value as AssignmentItem["executor"] })}>
                <option value="human">真人执行</option><option value="echo">Echo</option></Select></label>
              <label>截止日期<Input embedded aria-label={label + "截止日期"} type="date" value={row.dueAt} onChange={e => update({ dueAt: e.target.value })} /></label>
              <InlineButton type="button" className="pd-btn pd-btn--ghost" disabled={items.length === 1} aria-label={"移除任务 " + (index + 1)}
                onClick={() => onChange(items.filter(t => t.id !== row.id).map(t => ({ ...t, dependencyIds: t.dependencyIds.filter(id => id !== row.id) })))}><Trash2 size={15} /></InlineButton>
            </div>
            <details open={unavailable.length > 0 || undefined}>
              <summary><ChevronDown size={14} />{row.dependencyIds.length ? "等待 " + row.dependencyIds.length + " 项交付" : "可独立开始"} · {row.inputResources.length} 份资料 · 协作与验收</summary>
              <label>任务说明<Textarea embedded rows={2} value={row.description} maxLength={12000} onChange={e => update({ description: e.target.value })} /></label>
              <label>预期成果<Input embedded value={row.expectedOutputs} maxLength={2000} onChange={e => update({ expectedOutputs: e.target.value })} /></label>
              <label>验收要求<Textarea embedded rows={2} value={row.acceptance} maxLength={4000} onChange={e => update({ acceptance: e.target.value })} /></label>
              <label>审核人<Select value={row.reviewerId} onChange={e => update({ reviewerId: e.target.value })}><option value="">不指定</option>{memberOptions}</Select></label>
              {items.length > 1 && <div className="project-assignment-options"><span>前置任务</span>{items.filter(t => t.id !== row.id).map(t =>
                <label key={t.id}><input type="checkbox" checked={row.dependencyIds.includes(t.id)} onChange={() => update({ dependencyIds: toggle(row.dependencyIds, t.id) })} />{t.title}</label>)}</div>}
              {shared && structured && context.people.some(p => p.id !== row.assigneeId) &&
                <div className="project-assignment-options"><span>协作成员</span>{context.people.filter(p => p.id !== row.assigneeId).map(p =>
                  <label key={p.id}><input type="checkbox" checked={!!row.collaboratorIds?.includes(p.id)}
                    onChange={() => update({ collaboratorIds: toggle(row.collaboratorIds ?? [], p.id) })} />{p.name}
                    {context.people.some(other => other.id !== p.id && other.name === p.name) && " · @" + (p.username || p.id)}</label>)}</div>}
              {!!context.experts.length && <div className="project-assignment-options"><span>协作专家</span>{context.experts.map(e =>
                <label key={e.id}><input type="checkbox" checked={row.expertIds.includes(e.id)} onChange={() => update({ expertIds: toggle(row.expertIds, e.id) })} />{e.name}</label>)}</div>}
              {!!(docs.size || unavailable.length) && <div className="project-assignment-options"><span>输入资料</span>
                {unavailable.map(file => <label key={"missing:" + file.id}><input type="checkbox" checked onChange={() => update({ inputResources: row.inputResources.filter(d => d.id !== file.id) })} />{file.title}（已变更或不可访问，请移除）</label>)}
                {context.documents.map(file => <label key={file.id}><input type="checkbox" disabled={unavailable.some(d => d.id === file.id)}
                  checked={row.inputResources.some(d => d.id === file.id && d.version === file.version && d.title === file.title)}
                  onChange={e => update({ inputResources: e.target.checked ? [...row.inputResources, file] : row.inputResources.filter(d => d.id !== file.id) })} />{file.title}{file.version && " V" + file.version}</label>)}
              </div>}
              <div className="project-assignment-options"><span>来源讨论</span>{context.sources.map(m =>
                <label key={m.id}><input type="checkbox" checked={row.sourceMessageIds.includes(m.id)} onChange={() => update({ sourceMessageIds: toggle(row.sourceMessageIds, m.id) })} />{m.author.name} · {m.text.slice(0, 80)}</label>)}</div>
            </details>
          </fieldset>;
        })}
        <InlineButton type="button" className="pd-btn" disabled={busy || items.length >= 12} onClick={() => onChange([...items, { ...manualAssignment(context), title: "", description: "", inputResources: [] }])}><Plus size={14} />添加工作项</InlineButton>
      </div>
      {error && <p role="alert" className="project-inline-error">{error}</p>}
      <footer><InlineButton type="button" className="pd-btn" disabled={busy} onClick={onClose}>返回讨论</InlineButton>
        <InlineButton type="button" className="pd-btn pd-btn--primary" disabled={busy} onClick={onSubmit}><Check size={15} />{busy ? "正在分配…" : "确认并分配"}</InlineButton></footer>
    </div>
  </div>, document.body);
}
