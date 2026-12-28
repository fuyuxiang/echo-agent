import { InlineButton } from "@/components/Button";
import { parseProjectMemory, projectTaskMemory } from "@/lib/project-memory";
import { ArrowUpRight, FileText } from "lucide-react";
import type { ProjectTasksProps } from "./ProjectTasks";
import type { SessionSummary } from "@/lib/types";
import { localTaskEvidence } from "@/lib/project-task-evidence";
import { projectTaskState, PROJECT_TASK_STATES } from "@/lib/project-workspace-model";
import { taskDiscussionSource, taskIsWaiting, type UnifiedTask } from "@/lib/project-tasks";
import { sameDocument, taskDocuments } from "./ProjectTaskContext";
import { useSessionStore } from "@/stores/session-store";

interface Props {
  config: ProjectTasksProps;
  task: UnifiedTask;
  rows: UnifiedTask[];
  sessions: Map<string, SessionSummary>;
  select: (id: string) => void;
}

/** Only read the requested private transcript. Never fall back to the active chat. */
function SessionTimeline({ id }: { id: string }) {
  const plan = useSessionStore(s => s.transcripts[id]?.plan);
  const draft = useSessionStore(s => s.transcripts[id]?.planRevisionDirty);
  const messages = useSessionStore(s => s.transcripts[id]?.messages);
  const turns = messages?.filter(m => m.role === "assistant" && (m.startedAt || m.endedAt || m.completedAt)).slice(-10);
  return <>
    {!!plan?.entries.length && <section>
      <h4>{draft ? "执行计划 · 本机修改待提交" : "执行计划"}</h4>
      <div className="project-task-timeline">{plan.entries.map((entry, i) => <div key={i}>
        <small>{{ pending: "待开始", in_progress: "进行中", completed: "已完成" }[entry.status]}</small>
        {entry.content}
      </div>)}</div>
    </section>}
    {!!turns?.length && <details className="project-task-choices">
      <summary>最近的执行轮次</summary>
      <div className="project-task-timeline">{turns.map(turn => {
        const end = turn.endedAt ?? turn.completedAt;
        return <div key={turn.id}>
          {turn.stopReason === "cancelled" ? "已停止" : turn.stopReason === "error" ? "执行失败" : turn.complete ? "本轮结束" : "未结束"}
          <small>{[turn.startedAt, end].filter(Boolean).map(time => new Date(time!).toLocaleString()).join(" – ")}</small>
        </div>;
      })}</div>
    </details>}
  </>;
}

export function ProjectTaskTrace({ config, task, rows, sessions, select }: Props) {
  const { project, account, sharedId, workspace, onOpenAsset, onOpenSourceMessage } = config;
  const snapshot = workspace.snapshot;
  const source = taskDiscussionSource(task, account, sharedId);
  const local = task.local;
  const references = local?.sourceReferenceIds ?? [];
  const summary = task.sessionId ? sessions.get(task.sessionId) : undefined;
  const files = task.private || snapshot ? taskDocuments(project, task.private ? null : snapshot) : [];
  const byId = new Map(rows.map(row => [row.id, row]));
  const remoteTasks = new Map(rows.filter(row => row.remote).map(row => [row.remote!.id, row]));
  const prerequisites = task.remote?.dependencyIds ?? local?.dependencyIds ?? [];
  const following = rows.filter(row => row.private === task.private && (task.remote && row.remote?.dependencyIds
    ? row.remote.dependencyIds.includes(task.remote.id) : row.local?.dependencyIds?.includes(task.id)));
  const member = (id: string) => snapshot?.members.find(item => item.userId === id)?.displayName ?? "原项目成员";
  const collaborators = task.remote && (task.remote.collaboratorIds ?? local?.collaboratorIds)?.filter(id => id !== task.remote?.assigneeId);
  const reviewer = task.remote?.reviewerId ?? local?.reviewerId;
  const creator = task.remote?.creatorId ?? local?.creatorId;
  const due = task.remote?.dueAt ?? local?.dueAt;
  const expected = task.remote?.expectedOutputs ?? local?.expectedOutputs;
  const sources = task.remote?.sourceMessageIds ?? local?.sourceMessageIds ?? [];
  const state = (row: UnifiedTask) => projectTaskState(row, row.sessionId ? sessions.get(row.sessionId) : undefined);
  const taskLink = (row: UnifiedTask) =>
    <InlineButton type="button" key={row.id} className="project-task-link" onClick={() => select(row.id)}>
      {row.title}<span className="project-status" data-state={state(row)}>{PROJECT_TASK_STATES[state(row)].label}</span>
    </InlineButton>;
  const sameDiscussion = config.discussionShared === undefined || config.discussionShared === !task.private;
  const evidence = task.private && !task.sessionId ? localTaskEvidence(task, project, rows,
    sameDiscussion ? config.sourceMessages ?? [] : [], sameDiscussion ? config.chatExperts ?? [] : []) : undefined;
  const expertNames = (task.remote?.expertIds ?? local?.expertIds)?.map(id =>
    (sameDiscussion && config.chatExperts?.find(expert => expert.id === id)?.name) || "原项目专家");
  const used = projectTaskMemory(project, task, account, sharedId, snapshot);
  const changed = used && (used.omitted > 0 || used.decisions.some(entry => entry.changed));
  const decisions = task.sessionId ? undefined : (task.private && !local?.originShared ? project.decisions : snapshot?.decisions)?.filter(decision =>
    decision.status === "active" && (references.some(r => r.kind === "decision" && r.id === decision.id)
      || decision.sourceTaskId === (task.remoteId ?? task.id)));
  const sourceMessage = source && sameDiscussion ? config.sourceMessages?.find(message => message.id === source.id) : undefined;
  const linkedTasks = references.filter(ref => ref.kind === "task");
  const history = local?.reviewHistory ?? [];
  const method = task.remote?.executor ?? local?.executor;
  const executor = summary?.expertName || (task.sessionId ? "Agent" : method === "echo" ? "Echo" : method === "human" ? "负责人提交" : undefined);
  const relatedFiles = (task.remote && sameDiscussion ? config.sourceMessages : undefined)?.filter(message => !message.retracted && message.author.kind === "human"
    && message.author.id === task.remote!.assigneeId && message.references?.some(ref => ref.kind === "task" && ref.id === task.remoteId))
    .flatMap(message => message.attachments ?? []);
  const gate = task.dependencyStatus;
  const planned = task.remote?.inputResources;
  const usePlan = !!planned && !!task.remote && ["pending", "blocked"].includes(task.remote.status);
  const inputs = usePlan ? planned : local?.executionInputs ?? planned ?? local?.inputResources;
  const inputsById = new Map(usePlan ? [] : local?.executionInputs?.map(file => [file.id, file] as const));
  const hasFile = (input: NonNullable<typeof inputs>[number]) =>
    inputsById.get(input.id)?.localOnly ? project.assets.some(asset => asset.id === input.id && asset.path) : files.some(file => sameDocument(input, file));
  const staleInput = inputs?.some(input => {
    const revision = inputsById.get(input.id)?.fileRevision ?? local?.inputRevisions?.[input.id];
    return !hasFile(input) ||
      (task.private || inputsById.get(input.id)?.localOnly) && revision && revision !== project.assets.find(asset => asset.id === input.id)?.fileRevision;
  });
  return <>
    <dl className="project-task-fields">
      {task.remote && <><dt>负责人</dt><dd>{task.remote.assigneeName || (task.remote.assigneeId ? member(task.remote.assigneeId) : "待认领")}</dd></>}
      {!!collaborators?.length && <><dt>协作成员</dt><dd>{collaborators.map(member).join("、")}</dd></>}
      {executor && <><dt>执行方式</dt><dd>{executor}</dd></>}
      {!!expertNames?.length && <><dt>协作专家</dt><dd>{expertNames.join("、")}</dd></>}
      {reviewer && <><dt>{task.remote && !snapshot?.reviewDocuments ? "建议审核人" : "审核人"}</dt><dd>{task.private ? "我" : member(reviewer)}</dd></>}
      {due && <><dt>截止日期</dt><dd>{due}</dd></>}
      {task.remote && creator && <><dt>创建人</dt><dd>{member(creator)}</dd></>}
    </dl>
    {task.remote?.dependencyIssue ? <div className="project-task-note">{task.remote.dependencyIssue}</div>
      : gate && <div className="project-task-note">{gate.issue || (taskIsWaiting(task)
      ? task.remote?.executionGrant ? "前置任务已验收 " + gate.completed + " / " + gate.total + "。材料就绪后将按授权自动执行。"
      : "前置任务已验收 " + gate.completed + " / " + gate.total + "。材料就绪后，请核对并手动启动。"
      : "前置任务均已验收，请核对交付资料。")}
      {task.remote && !snapshot?.taskDependencies && <small>本机检查执行顺序，其他设备需自行核对。</small>}
    </div>}
    {evidence && <details className="project-task-choices">
      <summary>执行时引用的上下文</summary>
      <small>将附上 {evidence.quoteCount} 条讨论摘录、{evidence.decisionCount} 条已生效决定和 {evidence.linkedCount} 项关联任务的摘要。</small>
      <small>仅引用已加载且可用的内容。文件在启动时单独授权，协作专家不自动获得工具权限。</small>
    </details>}
    {expected && <section><h4>预期成果</h4><p>{expected}</p></section>}
    {source && <section>
      <div className="project-task-actions"><h4>来源讨论</h4>
        {onOpenSourceMessage && <InlineButton type="button" className="pd-btn pd-btn--ghost" onClick={() => onOpenSourceMessage(source.id, source.shared)}>查看来源讨论<ArrowUpRight size={14} /></InlineButton>}
      </div>
      {sourceMessage?.retracted ? <small>来源消息已撤回</small>
        : sourceMessage && <blockquote>{sourceMessage.author.name} · {sourceMessage.text}</blockquote>}
      {onOpenSourceMessage && sources.filter(id => id !== source.id).map((id, index) =>
        <InlineButton key={id} type="button" className="project-task-link"
          onClick={() => onOpenSourceMessage(id, source.shared)}>相关讨论 {index + 1}<ArrowUpRight size={14} /></InlineButton>)}
      {onOpenSourceMessage && references.filter(ref => ref.kind === "message").map(ref =>
        <InlineButton key={ref.id} type="button" className="project-task-link"
          onClick={() => onOpenSourceMessage(ref.id, !!local?.originShared)}>查看关联讨论<ArrowUpRight size={14} /></InlineButton>)}
    </section>}
    {!!inputs?.length && <section>
      <h4>输入资料</h4>
      <small>{!usePlan && local?.executionInputs ? "已传给执行会话" : "计划引用，启动时核对版本和权限"} · {inputs.length} 份</small>
      {inputs.map(file => <InlineButton key={file.id} type="button" className="project-task-link" disabled={!onOpenAsset || !hasFile(file)}
        onClick={() => onOpenAsset?.(file.id, !task.private && !inputsById.get(file.id)?.localOnly)}>{file.title}{inputsById.get(file.id)?.localOnly && " · 本机附件"} {file.version && "V" + file.version}<ArrowUpRight size={14} /></InlineButton>)}
      {staleInput && <p className="project-inline-error">输入资料已变化或不可访问，请核对后再执行。已有成果可能需要更新。</p>}
    </section>}
    {!!decisions?.length && <section><h4>相关决定</h4>{decisions.map(d => <p key={d.id}>{parseProjectMemory(d.content).content}</p>)}</section>}
    {changed && <div className="project-task-note">
      项目决定已变更或失效。已有会话不会自动改用新要求。
      {config.onReplan && (!sharedId || !task.private || local?.originShared) && <InlineButton type="button" className="pd-btn" onClick={() => config.onReplan?.(task)}>按新要求起草任务</InlineButton>}
    </div>}
    {!!used?.decisions.length && <details className="project-used-decisions">
      <summary>查看执行依据 · {used.decisions.length}</summary>
      {used.decisions.map(d => <div key={d.id}>
        <p>{d.changed && "执行时版本 · "}{parseProjectMemory(d.content).content}</p>
        {d.rationale && <small>{d.rationale}</small>}
        {!d.changed && d.sourceMessageId && onOpenSourceMessage && <InlineButton type="button" className="project-task-link"
          onClick={() => onOpenSourceMessage(d.sourceMessageId!, !!used.account)}>查看来源对话<ArrowUpRight size={14} /></InlineButton>}
      </div>)}
    </details>}
    {!!linkedTasks.length && <section><h4>关联任务</h4>{linkedTasks.map(ref => {
      const row = local?.originShared ? rows.find(r => r.remoteId === ref.id) : byId.get(ref.id);
      return row ? taskLink(row) : <small key={ref.id}>原任务已移除或不可访问</small>;
    })}</section>}
    {!!prerequisites.length && <section><h4>前置任务</h4>{prerequisites.map(id => {
      const row = task.remote?.dependencyIds ? remoteTasks.get(id) : byId.get(id);
      return row && row.private === task.private ? taskLink(row) : <small key={id}>前置任务不可访问</small>;
    })}</section>}
    {!!following.length && <section><h4>后续任务</h4>{following.map(taskLink)}</section>}
    {task.private && task.sessionId && <SessionTimeline id={task.sessionId} />}
    {task.private && task.sessionId && <section><h4>执行记录</h4>
      <div className="project-task-timeline">
        {local?.createdAt && <div>创建任务<small>{new Date(local.createdAt).toLocaleString()}</small></div>}
        <div>{PROJECT_TASK_STATES[state(task)].label}<small>{[summary?.currentModelId ?? local?.modelId,
          summary?.updatedAt && new Date(summary.updatedAt).toLocaleString()].filter(Boolean).join(" · ")}</small></div>
      </div>
    </section>}
    {!!relatedFiles?.length && <section><h4>负责人在讨论中提交的资料</h4>{relatedFiles.map((file, index) =>
      <InlineButton key={index} className="project-task-link" type="button" disabled={!onOpenAsset || !hasFile(file)}
        onClick={() => onOpenAsset?.(file.id, true)}>{file.title}<ArrowUpRight size={14} /></InlineButton>)}</section>}
    {!!history.length && <section>
      <h4>审核记录</h4>
      <div className="project-task-timeline">
        {history.map((entry, index) => <div key={index}>
          {({ accepted: "验收通过", returned: "退回修改", submitted: "提交审核" })[entry.action]}
          <small>{new Date(entry.at).toLocaleString()}</small>
          {entry.note && <p>{entry.note}</p>}
          {entry.assetIds.map(id => {
            const file = files.find(f => f.id === id);
            return <InlineButton key={id} className="project-task-link" type="button" disabled={!file || !onOpenAsset}
              onClick={() => onOpenAsset?.(id, !task.private)}><FileText size={15} />{file?.title ?? "原文件已移除或不可访问"}</InlineButton>;
          })}
        </div>)}
      </div>
    </section>}
  </>;
}
