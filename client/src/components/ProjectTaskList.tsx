import { InlineButton } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { CircleCheck, ListFilter, Plus, SquareCheckBig, Zap } from "lucide-react";
import { useMemo, useState } from "react";
import { Select } from "./Select";
import type { TaskArtifact } from "@/lib/artifact-catalog";
import type { ProjectChatExpert } from "@/lib/project-conversation";
import type { UnifiedTask } from "@/lib/project-tasks";
import { PROJECT_TASK_STATES, projectTaskState, taskInvolvesMe, taskNeedsMyAction } from "@/lib/project-workspace-model";
import type { TeamProjectSnapshot } from "@/lib/team-project-client";
import type { SessionSummary } from "@/lib/types";

interface Props {
  rows: UnifiedTask[];
  snapshot: TeamProjectSnapshot | null;
  summaries: Map<string, SessionSummary>;
  actor?: string;
  selected?: string;
  outputs?: TaskArtifact[];
  experts?: ProjectChatExpert[];
  shared: boolean;
  disabled: boolean;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onStart?: () => void;
}
const filters = [
  ["all", "全部"], ["mine", "与我有关"], ["running", "执行中"],
  ["attention", "待我处理"], ["review", "待审核"], ["completed", "已完成"],
];
function timestamp(at?: string) {
  return at && Number.isFinite(Date.parse(at)) ? Date.parse(at) : 0;
}

export function ProjectTaskList({ rows, snapshot, summaries, actor, selected, outputs, experts, shared, disabled, onSelect, onCreate, onStart }: Props) {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("active");
  const [filter, setFilter] = useState("all");
  const [owner, setOwner] = useState("");
  const [expert, setExpert] = useState("");
  const [status, setStatus] = useState("");
  const [sort, setSort] = useState("priority");
  const [expanded, setExpanded] = useState(false);
  const { entries, expertOptions, ownerOptions } = useMemo(() => {
    const outputCount = new Map<string, number>();
    for (const output of outputs ?? []) outputCount.set(output.sessionId, (outputCount.get(output.sessionId) ?? 0) + 1);
    const lastRun = new Map<string, NonNullable<TeamProjectSnapshot["runs"]>[number]>();
    for (const run of snapshot?.runs ?? []) if (!lastRun.has(run.taskId) || lastRun.get(run.taskId)!.updatedAt < run.updatedAt) lastRun.set(run.taskId, run);
    const expertNames = new Map(experts?.map(e => [e.id, e.name]));
    const ownerOptions = new Map<string, string>();
    const expertOptions = new Map<string, string>();
    const entries = rows.map(row => {
      const session = row.sessionId ? summaries.get(row.sessionId) : undefined;
      const state = projectTaskState(row, session);
      const mine = taskInvolvesMe(row, actor);
      const action = taskNeedsMyAction(row, state, actor, snapshot?.role === "admin");
      const ownerId = row.private ? "private" : (row.remote ? row.remote.assigneeId : row.local?.assigneeId) ?? "unassigned";
      const owner = row.private ? "仅自己" : row.remote?.assigneeName || (row.remote?.assigneeId ? "项目成员" : row.remote ? "待认领" : "待同步");
      ownerOptions.set(ownerId, owner);
      const run = row.remoteId ? lastRun.get(row.remoteId) : undefined;
      const ids = new Set(row.remote?.expertIds ?? row.local?.expertIds);
      if (session?.expertId && session.expertName) {
        ids.add(session.expertId);
        expertNames.set(session.expertId, session.expertName);
      }
      const names = Array.from(ids, id => {
        const label = expertNames.get(id) ?? "原项目专家";
        expertOptions.set(id, label);
        return label;
      });
      const executor = row.remote?.executor ?? row.local?.executor;
      const detail = run?.expertName || session?.expertName || (executor === "human" ? "负责人提交" : executor === "echo" ? "Echo 执行" : "");
      const count = row.remote?.delivery ? 1 : (row.sessionId ? outputCount.get(row.sessionId) ?? 0 : 0) + (row.local?.delivery ? 1 : 0);
      const meta = [
        shared && (row.remote?.assigneeId ? owner + " 负责" : owner),
        detail, names.length && !names.includes(detail) ? names.join("、") + " 协作" : "",
        row.remote?.delivery ? "成果 V" + row.remote.delivery.version : count && count + " 份成果",
      ].filter(Boolean).join(" · ");
      const updated = Math.max(row.remote?.updatedAt ?? 0, timestamp(session?.updatedAt), timestamp(row.local?.createdAt),
        timestamp(row.local?.acceptedAt), timestamp(row.local?.returnedAt), timestamp(row.local?.submittedAt));
      const archived = row.private && (session?.archived ?? row.local?.sessionArchived);
      const priority = state === "attention" ? 0 : state === "review" ? 1 : ["failed", "blocked", "syncing"].includes(state) ? 2
        : state === "running" ? 3 : action ? 4 : state === "completed" ? 7 : state === "waiting" ? 6 : 5;
      return { row, state, meta, archived, priority, mine, action, updated, ownerId, ids,
        due: timestamp(row.remote?.dueAt ?? row.local?.dueAt) || Infinity, summary: run?.summary?.trim() };
    });
    return { entries, expertOptions, ownerOptions };
  }, [rows, snapshot, summaries, outputs, actor, experts, shared]);

  const needle = query.toLocaleLowerCase().trim();
  const inScope = entries.filter(item => scope === "all" || (scope === "archived" ? item.archived : !item.archived));
  const known = inScope.filter(item => item.state !== "syncing").length;
  const completed = inScope.filter(item => item.state === "completed").length;
  const visible = inScope.filter(item => {
    if (owner && item.ownerId !== owner || expert && !item.ids.has(expert) || status && item.state !== status) return false;
    if (filter === "mine" ? !item.mine : filter === "attention" ? !item.action : filter !== "all" && item.state !== filter) return false;
    return !needle || [item.row.title, item.row.remote?.description ?? item.row.local?.description, item.meta]
      .some(text => text?.toLocaleLowerCase().includes(needle));
  }).sort((a, b) => (sort === "due" ? a.due - b.due : sort === "priority" ? a.priority - b.priority : 0) || b.updated - a.updated);
  const unconfirmed = visible.filter(item => item.state === "syncing").length;
  const hasFilter = !!(expert || owner || status || sort !== "priority");
  return <>
    <div className="project-task-toolbar">
      <div className="project-state-filters" aria-label="任务筛选">
        {filters.map(([value, label]) => <InlineButton type="button" className="pd-btn pd-btn--ghost" key={value}
          aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</InlineButton>)}
      </div>
      <div className="project-task-create">
        <InlineButton type="button" className="pd-btn" onClick={onCreate} disabled={disabled}><Plus size={14} />添加待办</InlineButton>
        {onStart && <InlineButton type="button" className="pd-btn" onClick={onStart} disabled={disabled}><Zap size={14} />新建任务</InlineButton>}
      </div>
    </div>
    <div className="project-task-tools">
      <Input embedded className="pd-search-inline" aria-label="搜索任务" placeholder="搜索任务…" value={query} onChange={e => setQuery(e.target.value)} />
      <Select aria-label="任务范围" density="compact" value={scope} onChange={e => setScope(e.target.value)}>
        <option value="active">当前任务</option><option value="all">全部任务</option><option value="archived">已归档</option>
      </Select>
      <InlineButton type="button" className="pd-btn pd-btn--ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <ListFilter size={15} />{hasFilter ? "已筛选" : "筛选与排序"}
      </InlineButton>
    </div>
    {expanded && <div className="project-task-tools">
      {shared && <Select aria-label="按负责人筛选" density="compact" value={owner} onChange={e => setOwner(e.target.value)}>
        <option value="">全部负责人</option>{Array.from(ownerOptions, ([id, name]) => <option key={id} value={id}>{name}</option>)}
      </Select>}
      <Select aria-label="按专家筛选" density="compact" value={expert} onChange={e => setExpert(e.target.value)}>
        <option value="">全部专家</option>{Array.from(expertOptions, ([id, name]) => <option key={id} value={id}>{name}</option>)}
      </Select>
      <Select aria-label="按状态筛选" density="compact" value={status} onChange={e => setStatus(e.target.value)}>
        <option value="">全部状态</option>{Object.entries(PROJECT_TASK_STATES).map(([id, item]) => <option key={id} value={id}>{item.label}</option>)}
      </Select>
      <Select aria-label="任务排序" density="compact" value={sort} onChange={e => setSort(e.target.value)}>
        <option value="priority">优先处理</option><option value="updated">最近更新</option><option value="due">最早截止</option>
      </Select>
      {hasFilter && <InlineButton type="button" className="pd-btn pd-btn--ghost" onClick={() => { setOwner(""); setExpert(""); setStatus(""); setSort("priority"); }}>重置筛选</InlineButton>}
    </div>}
    {!!inScope.length && <div className="project-task-progress">
      <span>{visible.length - unconfirmed} 项任务{unconfirmed > 0 && ` · ${unconfirmed} 项待同步`}</span>
      {known > 0 && <><span>{completed} / {known} 已验收</span>
        <Progress aria-label="任务验收进度" value={completed} max={known} /></>}
    </div>}
    {!visible.length && <div className="project-workspace-empty">
      <SquareCheckBig size={24} />
      <strong>{entries.length ? "没有符合条件的任务" : "从一个任务开始"}</strong>
      <p>{entries.length ? "试试更改范围或筛选条件。" : "添加待办，或直接向 Echo 描述工作要求。"}</p>
    </div>}
    <div className="project-task-list">
      {visible.map(({ row, archived, state, meta, summary }) => {
        const gate = row.dependencyStatus;
        const Icon = state === "completed" ? CircleCheck : SquareCheckBig;
        return <InlineButton type="button" className="project-task-row" key={row.id} aria-pressed={row.id === selected} onClick={() => onSelect(row.id)}>
          <Icon size={17} aria-hidden />
          <span className="project-task-row__name">{row.title}
            {!!meta && <small>{meta}</small>}
            {row.remote?.dependencyIssue ? <small>{row.remote.dependencyIssue}</small>
              : gate && <small>{gate.issue || `前置任务已验收 ${gate.completed} / ${gate.total}`}</small>}
            {summary && <small className="project-task-excerpt">{summary}</small>}
          </span>
          <span className="project-task-row__trailing">
            <span className="project-status" data-state={state}><span aria-hidden />{archived ? "已归档" : PROJECT_TASK_STATES[state].label}</span>
            {(row.remote?.dueAt || row.local?.dueAt) && <small>{(row.remote?.dueAt || row.local?.dueAt)?.slice(0, 10)} 截止</small>}
          </span>
        </InlineButton>;
      })}
    </div>
  </>;
}
