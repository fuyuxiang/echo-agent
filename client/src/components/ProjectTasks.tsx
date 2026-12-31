import { InlineButton } from "@/components/Button";
import { Select } from "@/components/Select";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, FileText, Pause, Square } from "lucide-react";
import { flushProjectPersistence } from "@/stores/projects-store";
import { projectTaskState, PROJECT_TASK_STATES } from "@/lib/project-workspace-model";
import { pauseProjectSession } from "@/lib/pause-project-session";
import type { TaskArtifact } from "@/lib/artifact-catalog";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { useSessionsStore } from "@/stores/sessions-store";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { localTaskEvidence } from "@/lib/project-task-evidence";
import { projectReviewOutputs, projectTaskRows, sameTaskOutput, taskDiscussionSource, taskIsWaiting, type UnifiedTask } from "@/lib/project-tasks";
import { projectPublicationLinks } from "@/lib/project-sharing";
import { requestUuid } from "@/lib/project-assignment-actions";
import { assertTaskChatFiles, confirmTaskChatFiles } from "@/lib/project-task-inputs";
import { canEditTeamProject, captureTeamProjectOperation, projectCollaborationCapabilities, TEAM_TASK_LABELS, type StartTeamWork, type OpenTeamExecution } from "@/lib/team-project-client";
import { loadTeamProjectSnapshot, type ProjectWorkspace } from "@/lib/use-project-workspace";
import { useModalFocus } from "@/lib/use-modal-focus";
import { preflightProjectWorkspace } from "@/lib/project-execution";
import { isQuotaBlocking, loadQuotaConfig, loadUsage } from "@/lib/usage-quota";
import { ProjectHandoff, TaskDocumentOption } from "./ProjectHandoff";
import { canReadTaskDocuments, taskDocumentFormats } from "@/lib/task-document-reading";
import { FolderOpen } from "lucide-react";
import { useAppDialog } from "./AppDialog";
import { SessionInteractionNotice } from "./SessionInteractionNotice";
import { ModelSelector, type ModelOption } from "./ModelSelector";
import { Markdown } from "./markdown/Markdown";
import { displayPath } from "@/lib/display-path";
import type { ProjectChatAttachment, ProjectChatMessage, ProjectChatExpert } from "@/lib/project-conversation";

import { canChangeTaskInputs, taskExecutionReserved, teamTaskInputsForm, taskContextForm, taskDocuments, sameDocument } from "./ProjectTaskContext";
import { deliveryOptions } from "./ProjectTaskDelivery";
import { ProjectTaskTrace } from "./ProjectTaskTrace";
import { ProjectReviewDocuments } from "./ProjectReviewDocuments";
import "@/styles/project-tasks.css";

export interface ProjectTasksProps {
  executionGrant?: (row: UnifiedTask) => React.ReactNode;
  mode: "detail" | "review" | "create";
  reviewOutput?: TaskArtifact;
  verifiedOutput?: {absolute:string; revision:string};
  reviewDocument?: ProjectChatAttachment;
  rows?: UnifiedTask[];
  chatExperts?: ProjectChatExpert[];
  sourceMessages?: ProjectChatMessage[];
  discussionShared?: boolean;
  onOpenAsset?: (id: string, shared: boolean) => void;
  onScheduleTask?: (row: UnifiedTask) => void;
  onReplan?: (row: UnifiedTask) => void;
  onDecision?: (row: UnifiedTask) => void;
  beforeReview?: (row: UnifiedTask, currentOutputs: TaskArtifact[], decision: "accepted" | "returned") => Promise<string[]>;
  project: ProjectMeta; account: string; sharedId?: string; workspace: ProjectWorkspace;
  models: ModelOption[]; defaultModelId?: string; runDisabled?: boolean;
  executionCwd?: string; teamWorkspaceOverlap?: boolean; onSelectExecutionWorkspace?: () => Promise<void>;
  onRun?: (message: string, modelId: string, row: UnifiedTask) => Promise<string | undefined>;
  onStartTeamWork?: StartTeamWork; onOpenTeamExecution?: OpenTeamExecution;
  onOpenSession?: (sessionId: string) => void; onRenameSession?: (sessionId: string, title: string) => Promise<void>; onArchiveSession?: (sessionId: string, archived: boolean) => Promise<void>;
  selectedTaskId?: string; onSelectedTaskChange?: (id?: string) => void;
  outputs?: TaskArtifact[]; onPreviewOutput?: (output: TaskArtifact) => void;
  createForMember?: {id: string};
  onCreateForMemberHandled?: () => void;
  createFromMessage?: { message: ProjectChatMessage; shared: boolean; execute?: boolean };
  onCreateFromMessageHandled?: () => void;
  onOpenSourceMessage?: (id: string, shared: boolean) => void;
  onPublishOutput?: (output: TaskArtifact, task: UnifiedTask) => void;
  sharedConversationEnabled?: boolean;
  taskChatFilesEnabled?: boolean;
  taskReplyFilesEnabled?: boolean;
}
type Props = ProjectTasksProps;
const dispatching = new Set<string>();
const sharedWorkspaceWarning = "所选目录与其他项目的工作目录重叠，文件可能互相可见。本次将改用独立任务目录。";

export function ProjectTasks(props: Props) {
  const { project, account, sharedId, workspace, models, defaultModelId, onRun, runDisabled, onStartTeamWork, onOpenTeamExecution, onOpenSession, onArchiveSession, onRenameSession } = props;
  const session = useOrgSessionStore(s => s.session);
  const summaries = useSessionsStore(s => s.independent);
  const actor = session?.user?.id;
  const boundary = useOrgSessionStore(s => s.boundaryRevision);
  const rows = useMemo(() => props.rows ?? projectTaskRows(project, workspace.snapshot, account,
    projectPublicationLinks(project.id, account, sharedId).tasks, actor, sharedId, summaries),
    [props.rows, project, workspace.snapshot, account, actor, sharedId, summaries]);
  const sessions = useMemo(() => new Map(summaries.map(s => [s.sessionId, s])), [summaries]);
  const live = useRef({ props, rows });
  live.current = { props, rows };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const scope = (shared: boolean) => {
    const { props: config, rows } = live.current;
    const sameDiscussion = config.discussionShared === undefined || config.discussionShared === shared;
    return {
      project: config.project,
      snapshot: shared ? config.workspace.snapshot : null,
      experts: sameDiscussion ? config.chatExperts : undefined,
      rows,
      messages: sameDiscussion ? config.sourceMessages : undefined,
    };
  };
  const [selected, setSelected] = useState<string>(props.selectedTaskId ?? "");
  const [deliveryPreview, setDeliveryPreview] = useState<{ task: string; id: string }>();
  useEffect(() => { setSelected(props.selectedTaskId ?? ""); }, [props.selectedTaskId]);
  const select = (id?: string) => { setSelected(id ?? ""); props.onSelectedTaskChange?.(id); };

  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [modelOverride, setModelOverride] = useState<string>();
  const [fullReadKey, setFullReadKey] = useState("");
  const { requestInput, requestConfirmation, dialog } = useAppDialog(`${project.id}:${account}:${sharedId}:${boundary}:${selected}`);
  const summary = (row: UnifiedTask) => row.sessionId ? sessions.get(row.sessionId) : undefined;
  const archived = (row: UnifiedTask) => row.private && (summary(row)?.archived ?? row.local?.sessionArchived ?? false);
  const writable = !sharedId || canEditTeamProject(workspace.snapshot?.role);
  const current = rows.find(row => row.id === selected);
  const readKey = JSON.stringify([account, project.id, sharedId, boundary, selected, current?.remote?.revision,
    current?.remote?.chatFileInputs]);
  useEffect(() => { setFullReadKey(""); }, [readKey]);
  useEffect(() => { setModelOverride(undefined); setDeliveryPreview(undefined); setError(""); }, [selected, boundary]);
  const ensureCurrent = (row: UnifiedTask) => {
    const latest = live.current.rows.find(r => row.id === r.id);
    if (!mounted.current || !latest || live.current.props.project.id !== project.id || live.current.props.sharedId !== sharedId ||
        live.current.props.account !== account || latest.remote?.id !== row.remote?.id ||
        latest.remote?.revision !== row.remote?.revision || latest.sessionId !== row.sessionId ||
        row.private && (latest.local?.delivery !== row.local?.delivery || latest.local?.dependencyIds !== row.local?.dependencyIds ||
          latest.local?.inputResources !== row.local?.inputResources) ||
        latest.local?.acceptedAt !== row.local?.acceptedAt || latest.local?.returnedAt !== row.local?.returnedAt ||
        latest.local?.submittedAt !== row.local?.submittedAt || latest.private !== row.private ||
        (!row.private && (useOrgSessionStore.getState().boundaryRevision !== boundary
          || !canEditTeamProject(live.current.props.workspace.snapshot?.role)))) {
      throw new Error("任务、身份或权限已变化，请刷新后重试。");
    }
    return latest;
  };
  const ensureIdle = (row: UnifiedTask) => {
    const latest = ensureCurrent(row);
    if (latest.remote && taskExecutionReserved(live.current.props.workspace.snapshot, latest.remote)) {
      throw new Error("执行权已占用或已授权自动执行，请刷新后核对。");
    }
    return latest;
  };
  // Publishing a task does not publish its former private conversation. Keep
  // that source reachable separately from native-bound collaborative runs.
  const originalSessionId = current?.local?.sessionId && !current.local.originShared && !current.private && workspace.snapshot
    && !workspace.snapshot.runs?.some(run => run.sessionId === current.local?.sessionId)
    ? current.local.sessionId : undefined;
  const originalArchived = !!originalSessionId && (sessions.get(originalSessionId)?.archived ?? current?.local?.sessionArchived ?? false);
  const state = (row: UnifiedTask) => projectTaskState(row, summary(row));
  const canPause = (row: UnifiedTask) => !!row.sessionId && ["working", "planning", "awaiting_permission", "awaiting_answer", "awaiting_approval"].includes(summary(row)?.status ?? "") && (row.private || row.remote?.status === "in_progress" && row.remote.assigneeId === session?.user?.id && !!workspace.snapshot?.runs?.some(r => r.taskId === row.remote?.id && r.sessionId === row.sessionId && r.status === "running"));
  const run = async (work: () => Promise<unknown>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError("");
    try { await work(); } catch (error) { setError(String(error).replace(/^Error:\s*/, "")); }
    finally { lock.current = false; setBusy(false); }
  };
  const publishTask = async (localId: string) => {
    const local = useProjectsStore.getState().projects.find(p => p.id === project.id)?.tasks.find(t => t.id === localId);
    const link = local?.sharedTasks?.[account];
    if (!writable || !local || !sharedId || link?.projectId !== sharedId || !link.requestId) throw new Error("任务关联尚未保存，请重试");
    if (link.taskId) return link.taskId;
    const identity = captureTeamProjectOperation();
    await flushProjectPersistence();
    identity.assertCurrent();
    const caps = await projectCollaborationCapabilities(identity);
    identity.assertCurrent();
    const config = live.current.props;
    if (!mounted.current || config.account !== account || config.sharedId !== sharedId || config.project.id !== project.id
      || !canEditTeamProject(config.workspace.snapshot?.role) || config.workspace.snapshot?.id !== sharedId) {
      throw new Error("项目或编辑权限已变化，请返回原项目重试同步。");
    }
    if (!caps.taskIdentity) throw new Error("组织服务需升级后才能新建协作任务；已有任务和历史记录仍保留");
    if (local.chatFileInputs?.length && (!caps.projectTaskChatFiles || !caps.executionLeases ||
      !config.workspace.snapshot.projectTaskChatFiles || !local.assignmentSources)) {
      throw new Error("组织服务已无法核对任务群附件，请刷新后重试。");
    }
    if (local.chatFileInputs?.some(file => file.messageId !== local.sourceMessageId) &&
        (!caps.projectTaskReplyFiles || !config.workspace.snapshot.projectTaskReplyFiles)) {
      throw new Error("组织服务暂不支持摘要引用群附件，请重新核对。");
    }
    const fields = { title: local.title, description: local.description ?? "", acceptance: local.acceptance ?? "" };
    let created: { id: string } | undefined;
    if (local.assignmentSources && !local.assignmentId) {
      if (!caps.assignmentBatches || !config.workspace.snapshot.assignmentBatches) {
        throw new Error("暂时无法同步完整分工，请恢复连接后重试。");
      }
      const dependencyIds = (local.dependencyIds ?? []).map(id => {
        const task = live.current.rows.find(r => r.id === id)?.remote;
        if (!task) throw new Error("前置任务已移除或无权访问，请重新核对。");
        return task.id;
      });
      const result = await workspace.mutate<{ tasks: { itemId: string; id: string }[] }>("createAssignments", {
        mode: "single", clientRequestId: link.requestId, sources: local.assignmentSources,
        tasks: [{ ...fields, id: "1", dependencyIds, sourceMessageIds: local.sourceMessageIds ?? [],
          ...(local.chatFileInputs?.length && {chatFileInputs:local.chatFileInputs}),
          inputResources: local.inputResources ?? [], expertIds: local.expertIds ?? [], collaboratorIds: local.collaboratorIds ?? [],
          assigneeId: local.assigneeId ?? "", reviewerId: local.reviewerId ?? "", dueAt: local.dueAt ?? "",
          expectedOutputs: local.expectedOutputs ?? "", executor: local.executor ?? "human" }],
      });
      created = result?.tasks?.find(task => task.itemId === "1");
    } else {
      created = await workspace.mutate<{ id: string }>("createTask", { ...fields, clientRequestId: requestUuid(link.requestId),
        sourceMessageId: local.sourceMessageId, assigneeId: local.assigneeId });
    }
    if (!created?.id) throw new Error("创建结果尚未确认，请重试同步同一任务");
    identity.assertCurrent();
    await useProjectsStore.getState().linkSharedTask(project.id, local.id, account, { ...link, taskId: created.id });
    await workspace.refresh();
    return created.id;
  };
  const create = (from?: Props["createFromMessage"], memberId?: string) => {
    const source = from?.message;
    const execute = from?.execute === true;
    const targetId = from?.shared === false ? undefined : sharedId;
    if (from?.shared && !targetId || targetId && (!workspace.snapshot || workspace.snapshot.id !== targetId || !writable)) {
      setError("当前无法创建协作任务，请刷新项目或检查权限。");
      return;
    }
    const context = taskContextForm(scope(!!targetId), source);
    const members = (workspace.snapshot?.members ?? []).filter(member => member.status === "active" && canEditTeamProject(member.role));
    const people = members.map(member => ({ value: member.userId, label: member.displayName + " · @" + member.username }));
    const structured = !!targetId && workspace.snapshot?.assignmentBatches === true;
    const fileSource = source?.author.kind==="echo" && props.taskReplyFilesEnabled
      ? props.sourceMessages?.find(m => m.id===source.replyTo) : source;
    const chatFiles = execute && structured && props.taskChatFilesEnabled && !fileSource?.retracted &&
      fileSource?.author.kind==="human" && fileSource.author.id===actor && fileSource.revision ? fileSource.files ?? [] : [];
    const modelIdentity = (model?: ModelOption) => JSON.stringify([model?.id, model?.providerId, model?.remoteModelId]);
    const selectedFiles = new Set<string>();
    const mentioned = members.filter(member => source?.mentionIds?.includes(member.userId));
    let savedId: string | undefined;
    let savedExecution: string | undefined;
    return requestInput({ title: execute ? "交给 Echo 执行" : source ? "从讨论创建任务" : "新建任务",
    description: execute ? undefined : <>{targetId ? "新任务对项目成员可见。" : "新任务仅保存在本机。"}{context.element}</>,
    titleSuffix: execute && <span className="project-handoff-project"><FolderOpen size={14}/>{project.name}</span>,
    renderPrompt: execute && source ? form => <ProjectHandoff form={form} source={source} files={chatFiles} selected={selectedFiles}
      operator={session?.user?.displayName || "我"} models={models} context={context.element} overlap={props.teamWorkspaceOverlap}
      onLocate={props.onOpenSourceMessage ? ()=>props.onOpenSourceMessage!(source.id,!!targetId) : undefined}/> : undefined,
    fields: execute ? [
      { name: "description", label: "需要 Echo 完成什么？", required: true, multiline: true, maxLength: 12000,
        defaultValue: source?.author.kind==="echo" ? "" : source?.text.replace(/^@Echo(?:[\s,，:：]+|(?=\p{Script=Han}))/iu, "").trim() },
      { name: "modelId", label: "任务执行模型", required: true,
        defaultValue: models.find(m=>m.id===defaultModelId)?.id ?? models[0]?.id },
      {name:"directory",label:"执行目录",defaultValue:props.teamWorkspaceOverlap ? "" : props.executionCwd ?? ""},
      {name:"expectedOutputs",label:"预期成果",maxLength:2000},
      {name:"readMode",label:"附件核对方式",defaultValue:"standard"},
    ] : [
      { name: "title", label: "任务名称", required: true, maxLength: 300, defaultValue: source?.text.trim().split("\n")[0].slice(0, 100) },
      { name: "description", label: "任务说明", multiline: true, maxLength: 12000, defaultValue: source?.text },
      { name: "acceptance", label: "验收要求", multiline: true, maxLength: 4000 },
      ...(targetId ? [{ name: "assigneeId", label: "负责人", defaultValue: memberId ?? (mentioned.length === 1 ? mentioned[0].userId : ""), options: [{ value: "", label: "待认领" }, ...people] }] : []),
      ...(structured ? [
        { name: "executor", label: "执行方式", defaultValue: "human", options: [{ value: "human", label: "真人执行" }, { value: "echo", label: "交给 Echo" }] },
        { name: "reviewerId", label: "审核人", options: [{ value: "", label: "项目管理员" }, ...people] },
        { name: "expectedOutputs", label: "预期成果", maxLength: 2000 },
      ] : []),
    ], confirmLabel: execute ? "创建并执行" : "创建任务",
    action: async values => {
      if (live.current.props.project.id !== project.id || live.current.props.account !== account ||
          targetId && (targetId !== live.current.props.sharedId || useOrgSessionStore.getState().boundaryRevision !== boundary)) {
        throw new Error("项目或身份已变化，请重新打开任务。");
      }
      if (execute && (live.current.props.teamWorkspaceOverlap !== props.teamWorkspaceOverlap ||
        live.current.props.executionCwd !== props.executionCwd)) throw new Error("工作目录已变化，请重新打开任务确认。");
      const store = useProjectsStore.getState();
      if (source) {
        if (live.current.props.discussionShared !== undefined && from?.shared !== live.current.props.discussionShared)
          throw new Error("已切换讨论范围，请返回原讨论重新选择消息。");
        const latest = live.current.props.sourceMessages?.find(message => message.id === source.id)
          ?? (!live.current.props.sourceMessages ? source : undefined);
        if (!latest || latest.retracted || latest.revision !== source.revision || latest.text !== source.text) {
          throw new Error("来源消息已更改、被撤回或不可访问，请返回讨论重新选择。");
        }
      }
      if (targetId && [values.assigneeId, values.reviewerId].some(id => id && !live.current.props.workspace.snapshot?.members.some(member =>
        member.userId === id && member.status === "active" && canEditTeamProject(member.role)))) {
        throw new Error("负责人或审核人已不可用，请重新选择。");
      }
      if (structured && source && !source.revision) throw new Error("来源消息缺少版本，请刷新讨论后重试。");
      if (!store.projects.some(p => p.id === project.id)) throw new Error("原项目已删除。");
      const config = live.current.props;
      if (execute && (!targetId || !actor || !config.onStartTeamWork || config.runDisabled || !config.models.some(model => model.id === values.modelId))) {
        throw new Error("请先配置可用模型和执行权限，再从原消息启动任务。");
      }
      const checkExecution = () => {
        const now = live.current.props;
        if (!mounted.current || now.project.id!==project.id || now.sharedId!==targetId || now.account!==account ||
          !canEditTeamProject(now.workspace.snapshot?.role) || boundary!==useOrgSessionStore.getState().boundaryRevision ||
          actor!==useOrgSessionStore.getState().session?.user?.id || now.runDisabled || !now.onStartTeamWork ||
          now.executionCwd!==props.executionCwd || now.teamWorkspaceOverlap!==props.teamWorkspaceOverlap ||
          modelIdentity(now.models.find(m=>m.id===values.modelId))!==modelIdentity(models.find(m=>m.id===values.modelId)))
          throw new Error("项目、身份、模型或目录已变化，请重新打开确认。");
        if (isQuotaBlocking(loadUsage(), loadQuotaConfig())) throw new Error("已达到本机 Token 限额，请先在用量统计中调整。");
      };
      if (execute) {
        checkExecution();
        await preflightProjectWorkspace(project.id, values.directory || null);
        checkExecution();
        if (!structured) values = {...values,acceptance:values.expectedOutputs};
      }
      const title = values.title?.trim() || values.description.trim().split("\n")[0].slice(0, 100);
      const assigneeId = execute ? actor : values.assigneeId || undefined;
      const fullTaskDocuments = execute && values.readMode === "full";
      if (fullTaskDocuments && !canReadTaskDocuments(chatFiles.filter(file => selectedFiles.has(file.id)).map(file => file.name))) {
        throw new Error(taskDocumentFormats);
      }
      const chatFileInputs = selectedFiles.size && targetId && actor && fileSource
        ? await confirmTaskChatFiles(targetId, actor, fileSource, new Set(selectedFiles)) : undefined;
      if (execute) checkExecution();
      if (chatFileInputs && fileSource !== source && !live.current.props.taskReplyFilesEnabled)
        throw new Error("来源消息的群附件权限已变化，取消勾选后可仅使用摘要。");
      if (chatFileInputs && (!mounted.current || !live.current.props.taskChatFilesEnabled ||
        live.current.props.sharedId !== targetId || live.current.props.project.id !== project.id ||
        boundary !== useOrgSessionStore.getState().boundaryRevision || live.current.props.executionCwd !== props.executionCwd)) {
        throw new Error("项目、目录或群附件权限已变化，请重新打开任务。");
      }
      const selectedContext = {
        ...context.read(scope(!!targetId)),
        ...(chatFileInputs && {chatFileInputs}),
        ...(structured && {
          assignmentSources: source ? [{ id: source.id, revision: source.revision! }] : [],
          expectedOutputs: values.expectedOutputs, executor: execute || values.executor === "echo" ? "echo" as const : "human" as const,
          reviewerId: values.reviewerId || undefined,
        }),
      };
      const execution = execute ? JSON.stringify([title, values.description, values.expectedOutputs, values.modelId, values.directory, selectedContext]) : undefined;
      if (savedId && execute && execution !== savedExecution) {
        throw new Error("任务创建请求已提交。请恢复原任务内容后重试，或在任务详情中编辑。");
      }
      if (savedId && !execute) {
        store.updateTask(project.id, savedId, { title, description: values.description, acceptance: values.acceptance, assigneeId, ...selectedContext });
      }
      const id = savedId ?? store.addTask(project.id, title, execute ? values.modelId : undefined, {
        ...selectedContext,
        ...(source && { sourceMessageIds: [source.id], sourceAuthorId: source.author.id, sourceAuthorName: source.author.name }),
        creatorId: targetId ? actor : undefined,
        description: values.description, acceptance: values.acceptance, sourceMessageId: source?.id, assigneeId,
        ...(targetId && {
          originShared: { account, projectId: targetId },
          sharedTasks: { [account]: { projectId: targetId, requestId: crypto.randomUUID() } },
        }),
      });
      savedId = id;
      savedExecution = execution;
      await flushProjectPersistence();
      if (targetId) {
        try {
          const remoteId = await publishTask(id);
          if (execute && config.onStartTeamWork) {
            const identity = captureTeamProjectOperation();
            const snapshot = await loadTeamProjectSnapshot(targetId, identity);
            const remote = snapshot.tasks.find(item => item.id === remoteId);
            if (!remote) throw new Error("任务已创建，暂时无法读取执行所需信息，请在任务详情继续。");
            assertTaskChatFiles(chatFileInputs, remote.chatFileInputs);
            if (!mounted.current || live.current.props.sharedId !== targetId || live.current.props.project.id !== project.id) return;
            if (!canEditTeamProject(snapshot.role) || !["pending", "blocked"].includes(remote.status)
              || remote.assigneeId !== actor || taskExecutionReserved(snapshot, remote)) {
              throw new Error("任务状态或执行权已变化，请关闭对话框并查看任务详情。");
            }
            const key = JSON.stringify([project.id, remoteId, account, targetId]);
            if (dispatching.has(key)) throw new Error("任务已在启动，请等待执行回执。");
            dispatching.add(key);
            try {
              checkExecution();
              const sessionId = await live.current.props.onStartTeamWork!(snapshot, remote, values.modelId,
                {background:true,executionDirectory:values.directory || null,...(fullTaskDocuments && {fullTaskDocuments:true})});
              identity.assertCurrent();
              if (!sessionId) throw new Error("任务已创建，执行尚未启动，请从任务详情继续。");
              store.linkTaskSession(project.id, id, sessionId, values.modelId);
            } finally {
              dispatching.delete(key);
            }
            return;
          }
        } catch (error) {
          if (execute) throw error;
          setError(String(error).replace(/^Error:\s*/, "") + "。任务已保存在本机，可在详情中重试同步。");
        }
      }
      const current = live.current.props;
      if (mounted.current && current.account === account && current.project.id === project.id &&
          current.sharedId === sharedId && boundary === useOrgSessionStore.getState().boundaryRevision) select(id);
    } });
  };
  const consumedSource = useRef<Props["createFromMessage"]>();
  useEffect(() => {
    const source = props.createFromMessage;
    if (!source || consumedSource.current === source || props.mode !== "create") return;
    consumedSource.current = source;
    create(source);
    props.onCreateFromMessageHandled?.();
  }, [props.createFromMessage]);
  const consumedMember = useRef<Props["createForMember"]>();
  useEffect(() => {
    const member = props.createForMember;
    if (!member || member === consumedMember.current || props.mode !== "create") return;
    consumedMember.current = member;
    if (sharedId && writable) create(undefined, member.id);
    props.onCreateForMemberHandled?.();
  }, [props.createForMember]);
  const edit = (row: UnifiedTask) => {
    const context = row.private && !row.sessionId && row.local && !row.local.submittedAt && !row.local.acceptedAt
      ? taskContextForm(scope(false), undefined, row.local) : undefined;
    requestInput({ title: "编辑任务", description: context?.element, fields: [
    { name: "title", label: "任务名称", required: true, maxLength: 300, defaultValue: row.title },
    { name: "description", label: "任务说明", multiline: true, maxLength: 12000, defaultValue: row.remote?.description ?? row.local?.description ?? "" },
    { name: "acceptance", label: "验收要求", multiline: true, maxLength: 4000, defaultValue: row.remote?.acceptance ?? row.local?.acceptance ?? "" },
  ], confirmLabel: "保存", action: async values => {
    ensureIdle(row);
    if (row.remote) await workspace.mutate("updateTask", { ...values, expectedRevision: row.remote.revision, ...(row.remote.status === "accepted" && (values.description !== row.remote.description || values.acceptance !== row.remote.acceptance) ? { status: "review" } : {}) }, row.remote.id);
    else if (row.private && row.local) {
      if (row.sessionId && onRenameSession) await onRenameSession(row.sessionId, values.title);
      ensureCurrent(row);
      useProjectsStore.getState().updateTask(project.id, row.local.id, { ...values, ...context?.read(scope(false)) });
      if (row.sessionId) useProjectsStore.getState().updateConversationTitle(project.id, row.sessionId, values.title);
      await flushProjectPersistence();
    }
    else throw new Error("请先同步任务再编辑");
  } });
  };
  const start = (row: UnifiedTask) => run(async () => {
    const latest = ensureIdle(row);
    if (taskIsWaiting(latest)) throw new Error("请先核对并完成前置任务。");
    const key = JSON.stringify([project.id, row.remoteId ?? row.id, account, sharedId]);
    if (dispatching.has(key)) throw new Error("任务已在启动，请等待执行回执。");
    dispatching.add(key);
    try {
    const modelId = modelOverride ?? row.local?.modelId ?? defaultModelId;
    if (!modelId || !models.some(m => m.id === modelId)) throw new Error("请先选择可用模型");
    if (row.remote && workspace.snapshot && onStartTeamWork && canEditTeamProject(workspace.snapshot.role)) {
      const identity = captureTeamProjectOperation();
      const full = row.id === selected && fullReadKey === readKey;
      if (full) setFullReadKey("");
      const sessionId = full
        ? await onStartTeamWork(workspace.snapshot, row.remote, modelId, { fullTaskDocuments: true })
        : await onStartTeamWork(workspace.snapshot, row.remote, modelId);
      identity.assertCurrent();
      if (!sessionId) throw new Error("任务尚未启动，请检查模型与配额后重试");
      if (row.local) useProjectsStore.getState().linkTaskSession(project.id, row.local.id, sessionId, modelId);
      await workspace.refresh();
    } else if (row.private && row.local && onRun) {
      const context = scope(false);
      const evidence = localTaskEvidence(latest, context.project, context.rows, context.messages ?? [], context.experts ?? []);
      const feedback = row.local.returnedAt && row.local.reviewNote ? `\n本次返工要求：${row.local.reviewNote}` : "";
      const sessionId = await onRun(`请执行项目任务「${row.title}」。\n${row.local.description ?? ""}\n验收要求：${row.local.acceptance || "产出可验收结果，如有阻塞请说明。"}${feedback}${evidence?.text ?? ""}`, modelId, row);
      if (!sessionId) throw new Error("任务尚未启动，请检查提示后重试。");
      // Do not persist a speculative running task before Runtime acknowledges the execution.
      const store = useProjectsStore.getState();
      store.linkTaskSession(project.id, row.local.id, sessionId, modelId);
      store.moveTask(project.id, row.local.id, "in_progress");
      await flushProjectPersistence();
    } else throw new Error("请先恢复项目连接后执行");
    } finally { dispatching.delete(key); }
  });
  const requestStart = (row: UnifiedTask) => {
    const takingOver = row.remote?.assigneeId && row.remote.assigneeId !== session?.user?.id;
    if (takingOver) requestConfirmation({ title: "接手并执行任务？", description: "你将成为负责人并在新会话中执行。历史记录和报告保留。", confirmLabel: "开始执行", action: () => start(row) });
    else void start(row);
  };
  const taskStatus = (row: UnifiedTask) => PROJECT_TASK_STATES[state(row)].label;
  const discussionSource = current && taskDiscussionSource(current, account, sharedId);
  const reviewDocuments = !!current?.remote && workspace.snapshot?.reviewDocuments === true;
  // In-flight reviews created before the upgrade may have no document or assignee.
  const legacyReview = current?.remote?.status === "review" && !current.remote.assignmentId
    && !current.remote.deliveryStatus && !current.remote.delivery;
  const originalDiscussion = current?.remote && discussionSource?.shared
    ? taskDiscussionSource({ ...current, remote: undefined }, account, sharedId) : undefined;
  const currentOutputs = current ? projectReviewOutputs(current, props.outputs ?? [], workspace.snapshot, actor) : [];
  const shareAction = current?.private && !discussionSource?.shared && discussionSource && props.onPublishOutput &&
    !taskIsWaiting(current) && state(current)==="completed" ? "发布到项目讨论" : undefined;
  const review = async (row: UnifiedTask, reason?: string) => {
    const outputs = projectReviewOutputs(row, props.outputs ?? [], workspace.snapshot, actor);
    const check = () => {
      const latest = ensureIdle(row);
      if (!reason && taskIsWaiting(latest)) throw new Error("前置任务尚未全部验收，请先核对。");
      const config = live.current.props;
      if (latest.remote && config.workspace.snapshot?.reviewDocuments
        && (latest.remote.status !== "review" || latest.remote.assignmentId || latest.remote.deliveryStatus || latest.remote.delivery)) {
        throw new Error("请从任务详情核对并审核最新版本。");
      }
      if (row.remote && config.workspace.snapshot?.role !== "admin") throw new Error("仅项目管理员可验收或退回。");
      const latestFiles = projectReviewOutputs(latest, config.outputs ?? [], config.workspace.snapshot, actor);
      if (latestFiles.length !== outputs.length || outputs.some(file => !latestFiles.some(f => sameTaskOutput(f, file)))) {
        throw new Error("成果已变化，请重新打开预览后审核。");
      }
      if (props.mode === "review" && (props.reviewOutput
        ? !config.reviewOutput || !sameTaskOutput(props.reviewOutput, config.reviewOutput)
        : !props.reviewDocument || !config.reviewDocument || !sameDocument(props.reviewDocument, config.reviewDocument))) {
        throw new Error("预览文件已变化，请重新核对。");
      }
      if (!reason && row.local?.delivery && (row.private || row.local.originShared) && !taskDocuments(config.project, row.remote ? config.workspace.snapshot : null)
        .some(doc => sameDocument(doc, row.local!.delivery!))) throw new Error("提交的文件已失效或版本有变，请重新核对。");
    };
    check();
    const previous = summary(row);
    const saved = await props.beforeReview?.(row, outputs, reason ? "returned" : "accepted") ?? [];
    check();
    const session = row.sessionId ? useSessionsStore.getState().independent.find(s => s.sessionId === row.sessionId) : undefined;
    if (session?.status !== previous?.status || session?.updatedAt !== previous?.updatedAt) throw new Error("执行状态已变化，请重新检查成果。");
    if (row.remote) {
      if (workspace.snapshot?.role !== "admin" || live.current.props.workspace.snapshot?.role !== "admin") throw new Error("仅项目管理员可验收或退回。");
      await workspace.mutate("updateTask", { expectedRevision: row.remote.revision, status: reason ? "blocked" : "accepted",
        ...(reason && { reviewNote: reason }) }, row.remote.id);
      if (reason && row.local?.originShared && row.local.delivery) {
        useProjectsStore.getState().updateTask(project.id, row.local.id, { delivery: undefined, deliveryReceipt: undefined });
        await flushProjectPersistence();
      }
      return;
    }
    if (!row.private || !row.local) throw new Error("任务尚未同步。");
    const at = new Date().toISOString();
    const store = useProjectsStore.getState();
    const assetIds = row.local.delivery ? [row.local.delivery.id] : saved;
    const history = row.local.reviewHistory ?? [];
    store.updateTask(project.id, row.local.id, {
      ...(reason
        ? { status: "pending", acceptedAt: undefined, submittedAt: undefined, delivery: undefined, reviewNote: reason, returnedAt: at }
        : { status: "completed", acceptedAt: at, returnedAt: undefined, reviewNote: undefined }),
      reviewHistory: [...history, { at, action: reason ? "returned" : "accepted", note: reason, assetIds }],
    });
    store.recordActivity(project.id, { kind: "task", content: reason ? "退回「" + row.title + "」：" + reason : "验收了任务「" + row.title + "」", resourceId: row.id });
    await flushProjectPersistence();
  };
  const accept = (row: UnifiedTask) => requestConfirmation({ title: "确认验收任务？",
    description: "请先检查交付成果并核对验收要求。验收不会自动发布本机文件。", confirmLabel: "确认验收", action: () => review(row) });
  const returnForRework = (row: UnifiedTask) => requestInput({
    title: "退回任务修改",
    fields: [{ name: "reason", label: "退回原因", required: true, multiline: true, maxLength: 2000 }],
    confirmLabel: "退回任务",
    action: ({ reason }) => review(row, reason.trim()),
  });
  const continueLocalTask = async (row: UnifiedTask, sessionId: string) => {
    if (archived(row)) {
      if (!onArchiveSession) throw new Error("请先恢复已归档的会话");
      await onArchiveSession(sessionId, false);
    }
    if (row.local?.returnedAt && row.local.reviewNote) {
      const store = useSessionsStore.getState();
      const draft = store.drafts[sessionId];
      const instruction = `本次返工要求：${row.local.reviewNote}`;
      if (!draft?.includes(instruction)) {
        store.setDraft(sessionId, draft ? `${draft}\n\n${instruction}` : instruction);
      }
    }
    onOpenSession?.(sessionId);
  };
  const transfer = (row: UnifiedTask) => {
    if (!row.remote) return;
    const remote = row.remote;
    const people = (workspace.snapshot?.members ?? []).filter(m => m.status === "active" && canEditTeamProject(m.role));
    requestInput({ title: remote.assigneeId ? "转交任务" : "认领任务",
      fields: [{ name: "assigneeId", label: "负责人", required: true,
        defaultValue: people.find(m => m.userId === actor && m.userId !== remote.assigneeId)?.userId,
        options: people.filter(m => m.userId !== remote.assigneeId && (workspace.snapshot?.role === "admin" || m.userId === actor
          || remote.assigneeId === actor && !!remote.assignmentId))
          .map(m => ({ value: m.userId, label: m.displayName + " · @" + m.username })) }],
      confirmLabel: "确认分工", action: async ({ assigneeId }) => {
        ensureIdle(row);
        if (!live.current.props.workspace.snapshot?.members.some(m => m.userId === assigneeId && m.status === "active" && canEditTeamProject(m.role)))
          throw new Error("负责人已不可用，请刷新成员列表。");
        const updated = await workspace.mutate<{ tasks?: { id: string; assigneeId?: string }[]; assigneeId?: string; updated?: boolean }>("updateTask",
          { assigneeId, expectedRevision: remote.revision }, remote.id);
        const confirmed = updated?.tasks?.find(t => t.id === remote.id)?.assigneeId ?? updated?.assigneeId;
        if (confirmed !== assigneeId && !(updated?.updated === true && !updated.tasks && updated.assigneeId === undefined)) {
          throw new Error("服务端未确认负责人变更，请刷新核对。");
        }
      },
    });
  };
  const submit = (row: UnifiedTask, attachOnly = false) => requestInput(deliveryOptions(row, () => live.current.props, () => {
    if (taskIsWaiting(ensureCurrent(row))) throw new Error("请先验收前置任务。");
  }, attachOnly));
  const editInputs = (row: UnifiedTask) => {
    const task = row.remote;
    const snapshot = workspace.snapshot;
    if (!task || !snapshot || !canChangeTaskInputs(snapshot, task, actor)) return;
    const form = teamTaskInputsForm(project, snapshot, task);
    requestInput({ title: "调整前置任务和资料", description: form.element, fields: [], confirmLabel: "保存更改",
      action: async () => {
        const latest = ensureCurrent(row);
        const team = live.current.props.workspace.snapshot;
        if (!latest.remote || !team || !canChangeTaskInputs(team, latest.remote, actor)) {
          throw new Error("任务状态或操作权限已变化，请刷新后重试。");
        }
        const result = await workspace.mutate<{ updated?: boolean }>("updateTaskDependencies", form.read(team), task.id);
        if (!result?.updated) throw new Error("服务端尚未确认更改，请刷新后核对。");
      },
    });
  };
  const canManage = current && (current.private || !!current.remote && writable);
  const waiting = !!current && taskIsWaiting(current);
  const activeRun = !!current?.remote && taskExecutionReserved(workspace.snapshot, current.remote);
  const assignedToOther = !!current?.remote?.assignmentId && !!current.remote.assigneeId && current.remote.assigneeId !== actor;
  const canEdit = !current?.remote || (!current.remote.deliveryStatus || current.remote.deliveryStatus === "returned")
    && (!current.remote.assignmentId || current.remote.assigneeId === actor || workspace.snapshot?.role === "admin");
  const canReview = current && !activeRun && (!reviewDocuments || legacyReview)
    && (current.private || !!current.remote && workspace.snapshot?.role === "admin");
  const taskFiles = current?.remote?.chatFileInputs;
  const filesDisabled = !!taskFiles?.length && (!workspace.snapshot?.projectTaskChatFiles || !workspace.snapshot.executionLeases);
  const canLaunch = current && canManage && !filesDisabled && !archived(current) && (!current.private || !current.sessionId)
    && !["review", "completed", "running", "attention"].includes(state(current)) && !activeRun && !assignedToOther;
  const previewId = deliveryPreview?.task === current?.id ? deliveryPreview?.id : undefined;
  const reviewPanel = reviewDocuments && current && <ProjectReviewDocuments
    key={JSON.stringify([account, sharedId, boundary, current.id])} config={props} row={current} actor={actor}
    outputs={currentOutputs} previewId={previewId} onPreview={id => setDeliveryPreview(id ? { task: current.id, id } : undefined)} />;
  if (previewId && reviewPanel && props.mode === "detail") return reviewPanel;
  if (props.mode === "create") return <>{error && <p className="project-inline-error" role="alert">{error}</p>}{dialog}</>;
  if (props.mode === "review") {
    if (!current || current.id !== props.selectedTaskId || !canManage || activeRun) return null;
    if (reviewPanel) return reviewPanel;
    if (current.remote && props.reviewOutput) return <p className="project-task-note">此组织服务尚未开通私密送审。文件仍保存在本机。</p>;
    const output = currentOutputs.find(file => props.reviewOutput && sameTaskOutput(file, props.reviewOutput));
    const document = (current.private || current.local?.originShared) && current.local?.delivery;
    const matches = props.reviewOutput ? !!output : document && props.reviewDocument
      && sameDocument(document, props.reviewDocument)
      && taskDocuments(project, current.private ? null : workspace.snapshot).some(file => sameDocument(document, file));
    if (!matches || !["review", "completed"].includes(state(current))) return null;
    if (!(state(current) === "review" && canReview) && !(output && shareAction)) return null;
    return <div className="project-task-actions project-task-review" role="group" aria-label="审核任务成果">
      {state(current) === "review" && canReview && <>
        {(current.private || props.sharedConversationEnabled) && <InlineButton className="pd-btn" type="button" onClick={() => returnForRework(current)}>退回修改</InlineButton>}
        <InlineButton className="pd-btn pd-btn--primary" type="button" disabled={waiting} onClick={() => accept(current)}>确认验收</InlineButton>
      </>}
      {output && shareAction &&
        <InlineButton className={state(current) === "review" && canReview ? "pd-btn" : "pd-btn pd-btn--primary"} type="button"
          onClick={() => props.onPublishOutput?.(output, current)}>{shareAction}</InlineButton>}
      {dialog}
    </div>;
  }
  // The full shared description also carries compatibility notes for older clients.
  // Only collapse our own notes when the description still matches the original.
  const unchanged = current?.remote && current.remote.description === current.local?.description;
  const description = (unchanged ? current?.local?.assignmentDescription : undefined)
    ?? current?.remote?.description ?? current?.local?.description;
  const trace = current && <ProjectTaskTrace config={props} task={current} rows={rows} sessions={sessions} select={select} />;
  return <div className="project-unified-tasks">
    {!current && <p className="project-workspace-hint">任务已移除或当前不可访问。</p>}
    {current && <section className="project-task-inline" aria-label={`任务：${current.title}`}>
      <h2>{current.title}</h2>
      <div className="project-task-detail-meta">
        <span className="project-status" data-state={state(current)}><span aria-hidden />{taskStatus(current)}</span>
        <span>{current.private ? "仅自己" : current.remote ? "项目成员可见" : "待同步至项目"}</span>
      </div>
      {originalDiscussion && !originalDiscussion.shared && props.onOpenSourceMessage && <InlineButton type="button" className="pd-btn pd-btn--ghost" onClick={() => props.onOpenSourceMessage?.(originalDiscussion.id, false)}>查看本机来源讨论<ArrowUpRight size={14} /></InlineButton>}
      {current.sessionId && <SessionInteractionNotice sessionId={current.sessionId} />}
      <p className="project-task-description">{description || "尚未填写任务说明"}</p>
      {current.remote?.executionGrant ? <div className="project-task-note">
        已授权自动执行，有效期至 {new Date(current.remote.executionGrant.expiresAt).toLocaleString()}。授权期间不能手动接手或转交任务。
      </div> : current.remote?.executionBusy && <div className="project-task-note">
        执行权已占用，请等待本轮执行结束后再接手或转交任务。
      </div>}
      {!!taskFiles?.length && <section>
        <h4>任务群附件 · {taskFiles.length}</h4>
        {taskFiles.map(file => <InlineButton key={file.fileId} className="project-task-link" type="button"
          disabled={!props.onOpenSourceMessage} onClick={() => props.onOpenSourceMessage?.(file.messageId, true)}>
          <FileText size={15} />{file.name}<ArrowUpRight size={14} />
        </InlineButton>)}
        <small>{filesDisabled ? "任务群附件已停用，仅保留历史记录。" : "仅供本任务执行使用。长期复用请另存为项目资料。"}</small>
      </section>}
      {waiting && trace}
      {current.remote && workspace.snapshot && canChangeTaskInputs(workspace.snapshot, current.remote, actor) &&
        <InlineButton type="button" className="pd-btn" disabled={busy} onClick={() => editInputs(current)}>调整前置任务和资料</InlineButton>}
      {reviewPanel}
      {(current.remote?.reviewNote || current.local?.reviewNote) && <section><h4>验收反馈</h4><p className="project-task-description">{current.remote?.reviewNote || current.local?.reviewNote}</p></section>}
      {!reviewDocuments && current.needsDeliveryCheck && canManage && <div className="project-task-note">
        任务版本已变化或缺少回执，请核对本次验收的文件后再用于后续任务。
        <InlineButton type="button" className="pd-btn pd-btn--small" disabled={busy} onClick={() => submit(current, true)}>核对交付文件</InlineButton>
      </div>}
      {!reviewDocuments && current.local?.delivery && (current.private || current.remote && current.local.originShared) && <InlineButton type="button" className="project-task-link" disabled={!props.onOpenAsset || !taskDocuments(project, current.private ? null : workspace.snapshot).some(file => sameDocument(file, current.local!.delivery!))}
        onClick={() => props.onOpenAsset?.(current.local!.delivery!.id, !current.private)}>
        交付文件 · {current.local.delivery.title}<ArrowUpRight size={14} />
      </InlineButton>}
      {!reviewDocuments && current.remote?.assigneeId === actor && current.sessionId &&
        !!currentOutputs.length && <p className="project-task-note">此组织服务尚未开通私密送审。文件仍保存在本机。</p>}
      {(current.private || current.remote?.assigneeId === actor) && !!props.outputs?.some(o => o.sessionId === current.sessionId) && <section><h4>交付成果</h4><div className="project-output-grid">{props.outputs.filter(o => o.sessionId === current.sessionId).map(o => <div key={o.id}><InlineButton className="project-output-card" onClick={() => props.onPreviewOutput?.(o)}><FileText size={21} /><span><strong>{o.path.replace(/\\/g, "/").split("/").pop()}</strong><small>打开文件预览</small></span></InlineButton>{shareAction && currentOutputs.includes(o) && <InlineButton type="button" className="pd-btn pd-btn--small" onClick={() => props.onPublishOutput?.(o, current)}>{shareAction}</InlineButton>}</div>)}</div></section>}
      {(current.remote?.acceptance || current.local?.acceptance) && <section><h4>验收要求</h4><p>{current.remote?.acceptance ?? current.local?.acceptance}</p></section>}
      {originalSessionId && onOpenSession && <section aria-label="本机原会话"><h4>本机原会话</h4><p className="project-workspace-hint">原讨论上下文保留在本机。共享任务与公开执行报告可在本页查看。</p><InlineButton className="pd-btn" disabled={busy} onClick={() => void run(async () => {
        if (originalArchived) {
          if (!onArchiveSession) throw new Error("原会话已归档，请先恢复后打开。");
          await onArchiveSession(originalSessionId, false);
        }
        onOpenSession(originalSessionId);
      })}>{originalArchived ? "恢复并打开本机原会话" : "打开本机原会话"}</InlineButton></section>}
      <div className="project-task-actions">
        {canManage && current.remote && !activeRun && ["pending", "blocked"].includes(current.remote.status) &&
          (!current.remote.assigneeId || workspace.snapshot?.role === "admin" || current.remote.assignmentId && current.remote.assigneeId === actor) &&
          <InlineButton className="pd-btn" disabled={busy} onClick={() => transfer(current)}>{current.remote.assigneeId ? "转交任务" : "认领任务"}</InlineButton>}
        {!reviewDocuments && canLaunch && (current.private || !!props.sharedConversationEnabled && current.remote?.assigneeId === actor) &&
          <InlineButton className="pd-btn" disabled={busy || waiting} onClick={() => submit(current)}>提交成果</InlineButton>}
        {current.sessionId && current.private && onOpenSession && <InlineButton className={state(current) === "review" ? "pd-btn" : "pd-btn pd-btn--primary"} disabled={busy} onClick={() => void run(() => continueLocalTask(current, current.sessionId!))}>{archived(current) ? "恢复并继续任务" : "继续任务"}</InlineButton>}
        {canPause(current) && (current.private || current.remote && writable) && <InlineButton className="pd-btn" disabled={busy} onClick={() => void run(() => pauseProjectSession(current.sessionId!))}><Pause size={14} />暂停任务</InlineButton>}
        {canPause(current) && canManage && <InlineButton type="button" className="pd-btn" disabled={busy}
          onClick={() => requestConfirmation({ title: "停止本轮执行？", description: "原会话和工作记录保留。", confirmLabel: "停止",
            action: async () => { ensureCurrent(current); await pauseProjectSession(current.sessionId!, "stop"); } })}><Square size={14} />停止执行</InlineButton>}
        {canReview && state(current) === "review" && <InlineButton className="pd-btn pd-btn--primary" disabled={busy || waiting} onClick={() => accept(current)}>确认验收</InlineButton>}
        {canReview && (current.private || props.sharedConversationEnabled || legacyReview && reviewDocuments) && ["review", "completed"].includes(state(current)) && <InlineButton type="button" className="pd-btn" disabled={busy} onClick={() => returnForRework(current)}>退回修改</InlineButton>}
        {!current.private && !current.remote && current.local?.sharedTasks?.[account]?.requestId && <InlineButton className="pd-btn" disabled={busy || !writable} onClick={() => void run(() => publishTask(current.local!.id))}>重试同步</InlineButton>}
        {(current.private && !current.sessionId || current.remote && writable && !reviewDocuments) && <label>工作项状态<Select aria-label="任务状态" disabled={busy || waiting || activeRun || state(current) === "running" || state(current) === "attention"} value={current.remote?.status ?? (state(current) === "review" ? "review" : current.local?.status)} onChange={e => {
          const status = e.target.value;
          if (status === "in_progress" || (status === "accepted" || status === "completed") && !canReview) return;
          if (current.remote && props.sharedConversationEnabled && ["review", "accepted"].includes(current.remote.status) && ["pending", "blocked"].includes(status)) {
            returnForRework(current);
            return;
          }
          const save = async () => {
            if (current.remote) await workspace.mutate("updateTask", { expectedRevision: current.remote.revision, status }, current.remote.id);

            else { useProjectsStore.getState().updateTask(project.id, current.local!.id, { status: "pending", submittedAt: undefined, delivery: undefined, acceptedAt: undefined, returnedAt: undefined }); await flushProjectPersistence(); }
          };
          if (status === "accepted" || status === "completed") accept(current); else void run(save);
        }}>{current.remote ? Object.entries(TEAM_TASK_LABELS).map(([value,label]) => <option value={value} key={value} disabled={value === "in_progress" || workspace.snapshot?.role !== "admin" && (value === "accepted" || !!props.sharedConversationEnabled && ["review", "accepted"].includes(current.remote!.status) && ["pending", "blocked"].includes(value))}>{label}</option>) : <><option value="pending">待开始</option>{state(current) === "review" && <option value="review">待验收</option>}<option value="completed">已验收</option></>}</Select></label>}
      </div>
      {canLaunch && <section><h4>交给 Agent</h4>
        {!!taskFiles?.length && current.remote?.executor === "echo" && current.remote.assigneeId === actor &&
          <TaskDocumentOption names={taskFiles.map(file => file.name)} checked={fullReadKey === readKey}
            onChange={checked => setFullReadKey(checked ? readKey : "")} disabled={busy || waiting || runDisabled}/>}
        {current.remote && props.teamWorkspaceOverlap && <p className="project-task-note">{sharedWorkspaceWarning}</p>}
        {props.onSelectExecutionWorkspace && (!current.private || !current.sessionId) && <div className="project-task-actions"><span className="project-workspace-hint">执行目录：{props.executionCwd && !(current.remote && props.teamWorkspaceOverlap) ? displayPath(props.executionCwd) : "自动分配独立任务目录"}</span><InlineButton type="button" className="pd-btn" disabled={busy} onClick={() => void run(props.onSelectExecutionWorkspace!)}>选择执行目录</InlineButton></div>}<div className="project-task-actions"><ModelSelector models={models} modelId={modelOverride ?? current.local?.modelId ?? defaultModelId} onModelChange={setModelOverride} ariaLabel="任务执行模型" menuZIndex="var(--echo-layer-dialog-popover)" /><InlineButton className="pd-btn pd-btn--primary" disabled={busy || waiting || runDisabled || (current.remote ? !onStartTeamWork || current.remote.status === "accepted" : !onRun || !!current.sessionId)} onClick={() => requestStart(current)}>开始执行</InlineButton></div></section>}
      {(!filesDisabled || current.remote?.executionGrant) && props.executionGrant?.(current)}
      {!waiting && trace}
      {current.executionExpired && <p role="status">上次执行授权已过期，请核对已有报告。重新开始将创建新的一轮执行。</p>}
      {current.remote && <section><h4>执行记录与成果</h4>{!workspace.snapshot?.runs?.some(r => r.taskId === current.remote?.id) && <p className="project-collaboration-hint">执行后，进展和报告会显示在这里。</p>}{workspace.snapshot?.runs?.filter(r => r.taskId === current.remote?.id).map((execution, i) => <article className="project-task-run" key={execution.id}><strong>{execution.executionExpired ? "执行授权已过期" : ({ running:"执行中",completed:"本轮已结束",failed:"执行失败",cancelled:"已取消" })[execution.status]}</strong><small>{workspace.snapshot?.members.find(m => m.userId === execution.actorId)?.displayName ?? "原项目成员"} · {new Date(execution.updatedAt).toLocaleString()}</small>{execution.summary && <details open={i === 0}><summary>执行报告</summary><Markdown complete>{execution.summary}</Markdown></details>}{onOpenTeamExecution && writable && !execution.executionExpired && execution.actorId === session?.user?.id && (execution.status === "running" || !activeRun && !waiting) && <InlineButton className="pd-btn" disabled={busy} onClick={() => void run(() => onOpenTeamExecution(workspace.snapshot!, execution))}>打开并继续任务</InlineButton>}</article>)}</section>}
      {canManage && (canEdit || state(current) === "completed" && (props.onDecision || props.onScheduleTask)
        || unchanged && current.remote && description !== current.remote.description) && <details className="project-task-secondary">
        <summary>更多操作</summary>
        {unchanged && current.remote && description !== current.remote.description && <details>
          <summary>查看完整共享说明</summary><p>{current.remote.description}</p>
        </details>}
        <div className="project-task-actions">
        {canManage && canEdit && <InlineButton className="pd-btn" disabled={busy || activeRun} onClick={() => edit(current)}>编辑任务</InlineButton>}
        {canManage && state(current) === "completed" && <>
          {!reviewDocuments && current.remote && current.local?.originShared && !current.needsDeliveryCheck && <InlineButton className="pd-btn" disabled={busy} onClick={() => submit(current, true)}>核对交付文件</InlineButton>}
          {props.onScheduleTask && <InlineButton className="pd-btn" disabled={busy} onClick={() => props.onScheduleTask?.(current)}>设为定时工作</InlineButton>}
          {props.onDecision && <InlineButton className="pd-btn" disabled={busy} onClick={() => props.onDecision?.(current)}>记录项目决定</InlineButton>}
        </>}
      {current.private && current.sessionId && onArchiveSession && <InlineButton className="pd-btn" disabled={busy} onClick={() => void run(() => onArchiveSession(current.sessionId!, !archived(current)))}>{archived(current) ? "恢复任务" : "归档任务"}</InlineButton>}
      {current.private && current.local && <InlineButton className="pd-btn" disabled={busy} onClick={() => requestConfirmation({ title: "从项目移除任务？", description: "仅解除项目关联，会话和原文件保留。", confirmLabel: "移除", danger: true, action: () => { useProjectsStore.getState().removeTask(project.id, current.local!.id); select(undefined); } })}>移除任务</InlineButton>}
        </div>
      </details>}
      {error && <p role="alert" className="project-inline-error">{error}</p>}
    </section>}{dialog}
  </div>;
}
export function TaskDrawer({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  const ref = useModalFocus<HTMLDivElement>(true, onClose);
  return createPortal(<div className="modal-overlay" onClick={onClose}><div ref={ref} className="create-colleague-dialog project-task-drawer" role="dialog" aria-modal="true" aria-label={`任务：${title}`} tabIndex={-1} onClick={e => e.stopPropagation()}><div className="create-colleague-header"><h3>{title}</h3><InlineButton className="create-colleague-close" aria-label="关闭任务详情" onClick={onClose}>×</InlineButton></div><div className="create-colleague-body">{children}</div></div></div>, document.body);
}
