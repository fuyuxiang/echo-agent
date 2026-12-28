import { InlineButton } from "@/components/Button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, Plus } from "lucide-react";
import { flushProjectPersistence, useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { useSessionsStore } from "@/stores/sessions-store";
import type { UnifiedTask } from "@/lib/project-tasks";
import { projectFeed, PROJECT_TASK_STATES, type ProjectTaskState } from "@/lib/project-workspace-model";
import type { ProjectWorkspace } from "@/lib/use-project-workspace";
import { useAppDialog } from "./AppDialog";
import { TaskDrawer } from "./ProjectTasks";
import { ProjectSnapshotNotice } from "./ProjectConnectionNotice";
import { canEditTeamProject, projectCollaborationCapabilities, projectRoleUnavailable } from "@/lib/team-project-client";
import { formatProjectMemory, parseProjectMemory, type ProjectMemoryKind } from "@/lib/project-memory";
import { decisionChange, decisionRevision, saveProjectDecision, canStoreDecision, type DecisionEntry } from "@/lib/project-decision";
import type { ProjectChatMessage } from "@/lib/project-conversation";

export function ProjectStatus({ status }: { status: ProjectTaskState }) {
  return <span className="project-status" data-state={status}><span aria-hidden="true" />{PROJECT_TASK_STATES[status].label}</span>;
}

export function ProjectActivity({ project, sharedId, workspace, onOpenTask, draftScope = project.id }: { project: ProjectMeta; sharedId?: string; workspace: ProjectWorkspace; onOpenTask: (id: string) => void; draftScope?: string }) {
  const summaries = useSessionsStore(s => s.independent);
  const draftKey = `project-comment:${draftScope}`;
  const identityKey = `${draftKey}:request`;
  const [text, setText] = useState(() => useSessionsStore.getState().drafts[draftKey] ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const requestIdentity = useRef<{ text: string; id: string }>();
  const updateText = (value: string) => { setText(value); useSessionsStore.getState().setDraft(draftKey, value); };
  const feed = projectFeed(project, workspace.snapshot, summaries);
  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true); setError("");
    try {
      if (!requestIdentity.current) {
        try { requestIdentity.current = JSON.parse(useSessionsStore.getState().drafts[identityKey] ?? "null") ?? undefined; } catch { /* Ignore a damaged cached draft identity. */ }
      }
      if (!requestIdentity.current || requestIdentity.current.text !== text.trim()) requestIdentity.current = { text: text.trim(), id: crypto.randomUUID() };
      useSessionsStore.getState().setDraft(identityKey, JSON.stringify(requestIdentity.current));
      if (sharedId) {
        if (!workspace.snapshot) throw new Error("项目连接不可用，请刷新后重试");
        await workspace.mutate("createComment", { content: text.trim(), clientRequestId: requestIdentity.current.id });
      } else { useProjectsStore.getState().recordActivity(project.id, { id: requestIdentity.current.id, kind: "comment", content: text.trim() }); await flushProjectPersistence(); }
      requestIdentity.current = undefined;
      useSessionsStore.getState().setDraft(identityKey, "");
      updateText("");
    }
    catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const canComment = !sharedId || !!workspace.snapshot && Array.isArray(workspace.snapshot.comments) && canEditTeamProject(workspace.snapshot.role);
  return <div className="project-activity"><div className="project-activity-feed">{feed.map(entry => {
    const lines = entry.content.split("\n");
    const characters = Array.from(lines.slice(0, 5).join("\n"));
    const collapsible = characters.length > 360 || lines.length > 5;
    const open = expanded.has(entry.id);
    return <article className="project-activity-entry" key={entry.id}>
      <span className="project-actor-avatar" aria-hidden="true">{entry.actor.slice(-1)}</span>
      <div><header><strong>{entry.actor}</strong>{entry.time && <time dateTime={entry.time}>{new Date(entry.time).toLocaleString()}</time>}</header>
        <p>{collapsible && !open ? characters.slice(0, 360).join("").trimEnd() + "…" : entry.content}</p>
        {collapsible && <InlineButton type="button" className="pd-btn pd-btn--ghost" aria-expanded={open} onClick={() => setExpanded(previous => {
          const next = new Set(previous);
          if (open) next.delete(entry.id); else next.add(entry.id);
          return next;
        })}>{open ? "收起" : "展开全文"}</InlineButton>}
        {entry.taskId && <InlineButton className="pd-btn pd-btn--ghost" onClick={() => onOpenTask(entry.taskId!)}>查看任务<ArrowUpRight size={13} /></InlineButton>}
      </div>
    </article>;
  })}</div>
    {canComment ? <div className="project-activity-composer">
      <label htmlFor="project-comment">给项目留个言{workspace.snapshot && "（项目成员可见）"}</label>
      <Textarea embedded id="project-comment" value={text} maxLength={8000} disabled={busy} onChange={e => updateText(e.target.value)} placeholder="记录进展、补充背景或提出问题…" rows={3} />
      <InlineButton className="pd-btn pd-btn--primary" disabled={busy || !text.trim()} onClick={() => void submit()}>{busy ? "保存中…" : "发布留言"}</InlineButton>
      {error && <p role="alert">{error}</p>}
    </div> : !workspace.snapshot ? <ProjectSnapshotNotice workspace={workspace} /> : <p className="project-workspace-hint">
      {workspace.snapshot.role === "viewer" ? "当前为仅查看权限。"
        : !canEditTeamProject(workspace.snapshot.role) ? projectRoleUnavailable : "组织服务升级后可发布共享项目留言。"}
    </p>}
  </div>;
}

export function ProjectDecisionsDialog({ project, sharedId, workspace, onClose, sourceTask, onOpenTask, sourceMessage, selectedDecision, onOpenSource, onUseDecision, documents, initialTab = "memory" }: {
  project: ProjectMeta; sharedId?: string; workspace: ProjectWorkspace; onClose: () => void;
  onUseDecision?: (entry: DecisionEntry) => void;
  sourceTask?: UnifiedTask; onOpenTask?: (id: string) => void;
  sourceMessage?: ProjectChatMessage; selectedDecision?: string; onOpenSource?: (id: string) => void; documents?: ReactNode; initialTab?: "memory" | "documents";
}) {
  const { requestInput, requestConfirmation, dialog } = useAppDialog(`${project.id}:decisions`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const allDecisions = sharedId ? workspace.snapshot?.decisions ?? [] : project.decisions ?? [];
  const decisions = allDecisions.filter(decision => `${decision.content}\n${decision.rationale}`.toLowerCase().includes(query.trim().toLowerCase()));
  const writable = !sharedId || workspace.snapshot?.role === "admin";
  const canPropose = writable || workspace.snapshot?.role === "collaborator";
  const active = allDecisions.filter(d => d.status === "active");
  const recordLabel = (text: string) => {
    const { kind, scope, content } = parseProjectMemory(text);
    return [kind, scope, content].filter(Boolean).join(" · ");
  };
  const replaceField = (message: string) => {
    const change = decisionChange(message, active);
    return {
      defaultValue: change?.previous.id,
      name: "replaces", label: "替代已有决定", placeholder: "不替代，作为独立记录",
      options: [{ value: "", label: "不替代，作为独立记录" }, ...active.map(d => ({ value: d.id, label: recordLabel(d.content).slice(0, 95) }))],
    };
  };
  const save = (id?: string, source?: ProjectChatMessage, task?: UnifiedTask) => {
    const current = allDecisions.find(d => d.id === id);
    const previous = source && decisionChange(source.text, active)?.previous;
    const parsed = parseProjectMemory(current?.content ?? previous?.content ?? "");
    const privateSource = !!sharedId && task?.private;
    const requestId = crypto.randomUUID();
    requestInput({
      title: current ? "更正项目决定" : previous ? "核对项目变更" : source ? "从对话记录决定" : "记录项目决定",
      description: sharedId
        ? privateSource ? "仅分享你填写的内容。个人会话和本机文件不会随之分享。"
          : writable ? "项目成员可见。确认后用于符合范围的新任务，已有会话保持原有依据。" : "提议对项目成员可见。管理员确认后才会用于新任务。"
        : "仅保存在此个人项目，供相关的新任务使用。",
      confirmLabel: current ? "保存更正" : writable ? previous ? "确认变更" : "确认采用" : "提交提议",
      fields: [
        { name: "content", label: "决定内容", defaultValue: current ? parsed.content : source?.text ?? (privateSource ? "" : task?.remote?.acceptance ?? task?.local?.acceptance), required: true, multiline: true, rows: 3, maxLength: 8000 },
        { name: "kind", label: "类型", defaultValue: parsed.kind, required: true, options: [
          { value: "决定", label: "决定 · 相关任务使用" }, { value: "约束", label: "约束 · 在适用范围内优先使用" }, { value: "经验", label: "经验 · 仅供参考" },
        ] },
        { name: "scope", label: "适用范围", defaultValue: parsed.scope, placeholder: "如后端、验收报告，留空不限模块", maxLength: 100 },
        ...(writable && !current && active.length ? [replaceField(source?.text ?? "")] : []),
        { name: "rationale", label: "理由与依据", defaultValue: current?.rationale, multiline: true, rows: 2, maxLength: 8000 },
      ],
      action: async values => {
        if (sharedId && current && !(await projectCollaborationCapabilities()).decisionRevisions) throw new Error("组织服务需升级后才能更正项目决定");
        await saveProjectDecision({ project, workspace, sharedId, current, source, requestId,
          taskId: sharedId ? privateSource ? undefined : task?.remoteId : task?.id,
          content: formatProjectMemory({ kind: values.kind as ProjectMemoryKind, scope: values.scope, content: values.content }),
          rationale: values.rationale?.trim() ?? "", replaces: active.find(d => d.id === values.replaces),
        });
      },
    });
  };
  const openedSource = useRef<string>();
  useEffect(() => {
    const key = sourceMessage?.id ?? sourceTask?.id;
    if (!key || openedSource.current === key || !canPropose) return;
    openedSource.current = key;
    save(undefined, sourceMessage, sourceTask);
  }, [sourceMessage, sourceTask, canPropose]);
  const selected = useRef<HTMLElement | null>(null);
  useEffect(() => { selected.current?.scrollIntoView?.({ block: "nearest" }); }, [selectedDecision]);
  const changeStatus = async (d: DecisionEntry, enabled: boolean, replaces?: DecisionEntry) => {
    setBusy(true); setError("");
    try {
      if (enabled && !canStoreDecision(d.content + "\n" + d.rationale)) throw new Error("请先更正并移除敏感信息。");
      if (sharedId && "revision" in d) {
        await workspace.mutate("updateDecision", {
          expectedRevision: d.revision, status: enabled ? "active" : "retired",
          ...(replaces && { supersedesId: replaces.id, supersedesRevision: decisionRevision(replaces) }),
        }, d.id);
      } else if (!sharedId && !("revision" in d)) {
        const store = useProjectsStore.getState();
        const live = store.projects.find(p => p.id === project.id)?.decisions?.find(item => item.id === d.id);
        if (!live || live.updatedAt !== d.updatedAt || live.status !== d.status) throw new Error("项目决定已变化，请重新核对。");
        store.setDecisionRetired(project.id, d.id, !enabled); await flushProjectPersistence();
      }
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  if (initialTab === "documents") return <TaskDrawer title="项目文档" onClose={onClose}>{documents}</TaskDrawer>;
  return <><TaskDrawer title="项目决定与经验" onClose={onClose}>
    <div className="project-material-search">
      <Input embedded className="pd-search-inline" aria-label="搜索项目决定" placeholder="搜索决定与依据…" value={query} onChange={event => setQuery(event.target.value)} />
      {canPropose && <InlineButton className="pd-btn" onClick={() => save()}><Plus size={14} />记录决定</InlineButton>}
    </div>
    {!decisions.length && (sharedId && (!workspace.snapshot || workspace.loading)
      ? <ProjectSnapshotNotice workspace={workspace} />
      : <p className="project-workspace-hint">{query ? "没有符合条件的项目决定。" : "尚未记录项目决定。"}</p>)}
    {decisions.map(d => {
      const { kind, scope, content } = parseProjectMemory(d.content);
      return <article ref={selectedDecision === d.id ? selected : undefined} className="project-decision" key={d.id}>
        <span className="project-status" data-state={d.status === "active" ? "completed" : "paused"}>
          {({ active: "已确认", proposed: "待确认", retired: "已作废", superseded: "已替代" })[d.status]}
        </span> <small>{kind}{scope && ` · ${scope}`}</small>
        <p>{content}</p>{d.rationale && <small>{d.rationale}</small>}
        {d.sourceTaskId && onOpenTask && <InlineButton type="button" className="pd-btn pd-btn--ghost" onClick={() => { onClose(); onOpenTask(d.sourceTaskId!); }}>查看来源任务<ArrowUpRight size={14} /></InlineButton>}
        {d.sourceMessageId && onOpenSource && <InlineButton type="button" className="pd-btn pd-btn--ghost" onClick={() => { onClose(); onOpenSource(d.sourceMessageId!); }}>查看来源对话<ArrowUpRight size={14} /></InlineButton>}
        {"history" in d && !!d.history?.length && <details><summary>更正记录</summary>{d.history.map((h, i) => <p key={i}>{recordLabel(h.content)} · {new Date(h.updatedAt).toLocaleString()}</p>)}</details>}
        <div className="project-task-actions">
          {d.status === "active" && onUseDecision && <InlineButton className="pd-btn" onClick={() => { onClose(); onUseDecision(d); }}>用于新任务</InlineButton>}
          {writable && d.status !== "superseded" && <>
            <InlineButton className="pd-btn pd-btn--ghost" disabled={busy} onClick={() => save(d.id)}>更正</InlineButton>
            {d.status === "proposed" && <InlineButton className="pd-btn pd-btn--ghost" disabled={busy}
              onClick={() => requestConfirmation({ title: "不采用这条提议？", description: "保留原提议，后续任务不会引用它。", confirmLabel: "不采用", action: () => changeStatus(d, false) })}>不采用</InlineButton>}
            {d.status !== "active" ? <InlineButton className="pd-btn" disabled={busy} onClick={() => {
              if (!active.length || !sharedId) return void changeStatus(d, true);
              requestInput({ title: "确认采用项目决定", description: recordLabel(d.content), fields: [replaceField(d.content)], confirmLabel: "确认采用",
                action: v => changeStatus(d, true, active.find(item => item.id === v.replaces)) });
            }}><Check size={14} />{d.status === "proposed" ? "确认采用" : "恢复"}</InlineButton>
              : <InlineButton className="pd-btn pd-btn--ghost" disabled={busy} onClick={() => requestConfirmation({ title: "作废这条项目决定？", description: "后续任务不再采用此决定，原记录保留。", confirmLabel: "作废", action: () => changeStatus(d, false) })}>作废</InlineButton>}
          </>}
        </div>
      </article>;
    })}
    {error && <p role="alert" className="project-inline-error">{error}</p>}
  </TaskDrawer>{dialog}</>;
}
