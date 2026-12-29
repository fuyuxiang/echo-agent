import { IconButton, InlineButton } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { ArrowLeft, CalendarClock, ChevronRight, FolderOpen, Plus, Search, Settings2, Sparkles, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useAppDialog } from "./AppDialog";
import { Select } from "./Select";
import { agentsGet } from "@/lib/agent-client";
import type { ProjectChatAuthor, ProjectChatExpert, ProjectExpertMode } from "@/lib/project-conversation";
import type { RefItem } from "@/stores/projects-store";
import { FileTypeIcon } from "@/lib/file-type-icon";
import { ProjectChatAvatar } from "./ProjectConversation";
import { echoProjectMember, type ProjectChatMessage } from "@/lib/project-conversation";
import { ProjectStatus } from "./ProjectWorkspaceSections";
import type { UnifiedTask } from "@/lib/project-tasks";
import type { ProjectTaskState } from "@/lib/project-workspace-model";

const modes: { value: ProjectExpertMode; label: string }[] = [
  { value: "mention", label: "仅被 @" },
  { value: "proactive", label: "相关时主动参与" },
  { value: "paused", label: "暂停参与" },
];

export function ProjectGroupDirectoryDialog({ personId, view, memberCount, onBack, onClose, children }: {
  personId?: string; view: "members" | "experts"; memberCount: number;
  onBack?: () => void; onClose: () => void; children: ReactNode;
}) {
  const memberList = view === "members" && !personId;
  const title = personId ? personId === "echo" ? "Echo 项目助手" : view === "experts" ? "专家详情" : "成员详情"
    : memberList ? "项目成员" : "AI 专家";
  const focus = useModalFocus<HTMLDivElement>(true, onBack ?? onClose);
  useEffect(() => {
    focus.current?.querySelector<HTMLElement>("[data-modal-initial-focus]")?.focus();
  }, [focus, title]);
  return <div className="modal-overlay" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={focus} className="create-colleague-dialog project-group-dialog" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
      <div className="create-colleague-header">
        {onBack && <IconButton label="返回上一级" title="返回上一级" data-modal-initial-focus={!memberList || undefined} onClick={onBack}><ArrowLeft size={17} /></IconButton>}
        <h3>{title}{memberList && <small>{memberCount} 人</small>}</h3>
        <IconButton label={`关闭${title}`} title="关闭" onClick={onClose}><X size={18} /></IconButton>
      </div>
      <div className="create-colleague-body">{children}</div>
    </div>
  </div>;
}

export function ProjectConversationDetails({ scope, shared, groupView, currentUserId, memberDetails, members, experts, choices, canManage, modelName, documents, personId, onPerson, onMention, onSettings, rows, status, roles, onTask, onSchedule, onAddFiles, onActivity, messages, onMessage, onPlan, onFiles, folder, instructions, onAssign, onDocuments, onDocument, invite, onSaveExpert, onRemoveExpert, onClearMemory }: {
  scope: string;
  shared: boolean;
  groupView?: "members" | "experts";
  currentUserId?: string;
  memberDetails?: Record<string, string>;
  members: ProjectChatAuthor[];
  experts: ProjectChatExpert[];
  choices: RefItem[];
  canManage: boolean;
  modelName: string;
  documents: { id: string; title: string }[];
  personId?: string;
  onPerson: (id: string) => void;
  onMention?: (member: ProjectChatAuthor, text?: string) => void;
  rows: UnifiedTask[];
  roles: Record<string, string>;
  status: (row: UnifiedTask) => ProjectTaskState;
  onTask: (id: string) => void;
  onSchedule: () => void;
  onActivity?: () => void;
  onAddFiles: () => void;
  messages: ProjectChatMessage[];
  onMessage: (id: string) => void;
  onPlan?: () => void;
  onFiles: () => void;
  onAssign?: (id: string) => void;
  folder?: string;
  instructions?: string;
  onSettings: () => void;
  onDocuments: () => void;
  onDocument: (id: string) => void;
  invite?: ReactNode;
  onSaveExpert: (expert: ProjectChatExpert, definition?: { agentPath: string; instructions?: string }) => Promise<void>;
  onRemoveExpert: (id: string) => Promise<void>;
  onClearMemory: (id: string) => Promise<void>;
}) {
  const { requestInput, requestConfirmation, dialog } = useAppDialog(scope);
  const [search, setSearch] = useState("");

  const add = () => {
    const id = crypto.randomUUID();
    requestInput({
      title: "添加项目专家",
      description: "从「专家·技能·连接器」选择专家，并设置在本项目中的职责。",
      fields: [
        { name: "expert", label: "专家", required: true, options: choices.map(choice => ({ value: choice.id, label: choice.name })) },
        { name: "role", label: "项目职责", required: true, maxLength: 240, placeholder: "例如：根据验收标准检查漏测场景" },
        { name: "mode", label: "参与方式", defaultValue: "mention", required: true, options: modes },
      ],
      confirmLabel: shared ? "预览共享内容" : "添加专家",
      action: async values => {
        const selected = choices.find(choice => choice.id === values.expert);
        if (!selected) throw new Error("专家定义不可用，请重新选择");
        const expert = { id, name: selected.name, role: values.role.trim(), mode: values.mode as ProjectExpertMode };
        if (!shared) return onSaveExpert(expert, { agentPath: selected.id });
        const raw = await agentsGet(selected.id);
        const instructions = raw.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "").trim();
        requestInput({
          title: "发布项目专家",
          description: "以下职责和指令会保存到组织项目，由组织模型执行只读分析。请核对内容适合项目成员共享。",
          fields: [{ name: "instructions", label: "共享指令", defaultValue: instructions, multiline: true, maxLength: 12000 }],
          confirmLabel: "发布到本项目",
          action: values => onSaveExpert(expert, { agentPath: selected.id, instructions: values.instructions.trim() }),
        });
      },
    });
  };
  const changeMode = (expert: ProjectChatExpert, mode: ProjectExpertMode) => requestConfirmation({
    title: `将「${expert.name}」设为${modes.find(option => option.value === mode)?.label}？`,
    confirmLabel: "更新参与方式",
    action: () => onSaveExpert({ ...expert, mode }),
  });
  const people = members.filter(member => member.kind === "human");
  const author = (item: ProjectChatExpert): ProjectChatAuthor => ({ ...item, kind: "expert" });
  const person = (member: ProjectChatAuthor, subtitle?: string) =>
    <InlineButton key={member.id} type="button" className="project-person" onClick={() => onPerson(member.id)}>
      <ProjectChatAvatar author={member} />
      <span><strong>{member.name}</strong><small>{subtitle}</small></span><ChevronRight size={15} />
    </InlineButton>;
  const echoActions = onMention && <div className="project-task-actions">
    <InlineButton className="pd-btn" onClick={() => onMention(echoProjectMember, "总结最近讨论，列出结论和未决问题。")}><Sparkles size={14} />总结讨论</InlineButton>
    {onPlan && <InlineButton className="pd-btn" onClick={onPlan}>提取待办</InlineButton>}
  </div>;
  if (personId) {
    const expert = experts.find(e => e.id === personId);
    const member = expert ? author(expert) : members.find(item => item.id === personId);
    if (!member) return <p role="status">成员已移除或当前不可见。</p>;
    const tasks = rows.filter(row => expert ? row.local?.expertIds?.includes(personId)
      : member.kind === "echo" ? row.local?.executor === "echo"
      : (row.remote ? row.remote.assigneeId : row.local?.assigneeId) === member.id
        || row.local?.collaboratorIds?.includes(member.id) || row.local?.reviewerId === member.id);
    const posts = messages.filter(m => m.author.id === personId && !m.retracted);
    return <div className="project-person-details">
      <section><div className="project-person"><ProjectChatAvatar author={member} /><span><strong>{member.name}</strong>
        <small>{expert ? "AI 专家 · 讨论只读" : member.kind === "echo" ? "项目助手" : roles[member.id]}</small></span></div>
        {expert && <p>{expert.role}</p>}
        <div className="project-task-actions">
          {onMention && expert?.mode !== "paused" && <InlineButton className="pd-btn pd-btn--primary" onClick={() => onMention(member)}>@{member.name}</InlineButton>}
          {member.kind === "human" && onAssign && <InlineButton className="pd-btn" onClick={() => onAssign(member.id)}>分配任务</InlineButton>}
          {member.kind === "human" && invite}
        </div>
        {member.kind === "echo" && <>{echoActions}
          {onMention && <div className="project-task-actions">{["汇总本周工作", "检查阻塞任务", "查找最新成果"].map(label =>
            <InlineButton key={label} className="pd-btn pd-btn--ghost" onClick={() => onMention(member, label)}>{label}</InlineButton>)}</div>}
        </>}
        {expert && (canManage ? <div className="project-task-actions">
          <Select aria-label={`${expert.name}的参与方式`} value={expert.mode} onChange={event => changeMode(expert, event.target.value as ProjectExpertMode)}>{modes.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</Select>
          <InlineButton className="pd-btn" onClick={() => requestInput({ title: "调整项目职责", fields: [{ name: "role", label: "项目职责", required: true, maxLength: 240, defaultValue: expert.role }], action: values => onSaveExpert({ ...expert, role: values.role.trim() }) })}>调整职责</InlineButton>
          <InlineButton className="pd-btn pd-btn--ghost" onClick={() => requestConfirmation({ title: `清除「${expert.name}」的项目记忆？`, description: "仅清除该专家的工作记忆，项目讨论和决定保留。", confirmLabel: "清除", danger: true, action: () => onClearMemory(expert.id) })}>清除记忆</InlineButton>
          <InlineButton className="pd-btn pd-btn--ghost" onClick={() => requestConfirmation({ title: `移除项目专家「${expert.name}」？`, description: "历史发言保留。", confirmLabel: "移除", danger: true, action: () => onRemoveExpert(expert.id) })}>移除</InlineButton>
        </div> : <small>{modes.find(option => option.value === expert.mode)?.label}</small>)}
      </section>
      <section><h3>参与任务</h3>{!tasks.length && <small>暂无关联任务</small>}{tasks.map(row =>
        <InlineButton key={row.id} className="project-context-file" onClick={() => onTask(row.id)}><span>{row.title}</span><ProjectStatus status={status(row)} /></InlineButton>)}</section>
      <section><h3>近期讨论</h3>{!posts.length && <small>已加载的讨论中暂无发言</small>}{posts.slice(-8).reverse().map(m =>
        <div key={m.id}><InlineButton className="project-context-file" onClick={() => onMessage(m.id)}>{m.text.slice(0, 100) || "查看附件"}</InlineButton>
          {m.attachments?.map(file => <InlineButton key={file.id} className="project-context-file" onClick={() => onDocument(file.id)}><FileTypeIcon name={file.title} size={16} kind="file" />{file.title}</InlineButton>)}</div>)}</section>
      {dialog}
    </div>;
  }
  if (groupView === "members") {
    const query = search.trim().toLocaleLowerCase();
    const filtered = people.filter(member => [member.name, memberDetails?.[member.id]].some(value => value?.toLocaleLowerCase().includes(query)));
    return <>
      <div className="project-group-members-toolbar">
        <label><Search size={16} aria-hidden="true" />
          <Input embedded type="search" aria-label="搜索成员" placeholder="搜索成员" data-modal-initial-focus
            value={search} onChange={event => setSearch(event.target.value)} />
        </label>
        {invite}
      </div>
      <div className="project-group-members">
        {filtered.map(member => <InlineButton type="button" key={member.id} onClick={() => onPerson(member.id)}>
          <ProjectChatAvatar author={member} />
          <strong title={member.name}>{member.name}</strong>
          {member.id === currentUserId && <span>我</span>}
          <small>{roles[member.id]}</small><ChevronRight size={15} aria-hidden="true" />
        </InlineButton>)}
        {!filtered.length && <p role="status">{query ? <>没有匹配的成员 <InlineButton type="button" className="pd-btn pd-btn--ghost" onClick={() => setSearch("")}>清空搜索</InlineButton></> : "暂无项目成员"}</p>}
      </div>
    </>;
  }
  return <div className="project-person-details">
    {!groupView && <section>
      <div className="project-context-heading"><h3>项目成员 <span>{people.length}</span></h3>{invite}</div>
      {people.slice(0, 4).map(member => person(member, roles[member.id]))}
      {people.length > 4 && <details><summary>所有成员</summary>{people.slice(4).map(member => person(member, roles[member.id]))}</details>}
    </section>}
    <section>
      <div className="project-context-heading"><h3>AI 专家 <span>{experts.length}</span></h3>{canManage && <InlineButton type="button" className="pd-btn pd-btn--ghost" onClick={add} disabled={!choices.length}><Plus size={15} />添加专家</InlineButton>}</div>
      {canManage && !choices.length && <small>请先在「专家·技能·连接器」配置专家。</small>}
      {experts.slice(0, 4).map(e => person(author(e), e.mode === "paused" ? "已暂停" : e.role || "只读分析"))}
      {experts.length > 4 && <details><summary>更多专家</summary>{experts.slice(4).map(e => person(author(e), e.role))}</details>}
    </section>
    <section>{person(echoProjectMember, "项目助手")}{echoActions}</section>
    {!groupView && <>
    <section><div className="project-context-heading"><h3>项目文档</h3><InlineButton type="button" className="pd-btn pd-btn--ghost" aria-label="查看全部项目文档" onClick={onDocuments}>查看全部</InlineButton></div>
      {documents.map(doc => <InlineButton className="project-context-file" type="button" aria-label={`打开文档 ${doc.title}`} key={doc.id} onClick={() => onDocument(doc.id)}><FileTypeIcon name={doc.title} kind="file" size={20} /><span>{doc.title}</span></InlineButton>)}
      <div className="project-task-actions"><InlineButton className="pd-btn pd-btn--ghost" onClick={onFiles}>查看全部资料</InlineButton>
        {onMention && <InlineButton className="pd-btn pd-btn--ghost" aria-label="添加参考资料" onClick={onAddFiles}><Plus size={14} />添加</InlineButton>}</div>
    </section>
    <section>
      <div className="project-context-heading"><h3><Settings2 size={16} />项目设置</h3><InlineButton className="pd-btn pd-btn--ghost" onClick={onSettings}>查看</InlineButton></div>
      <small>模型 · {modelName}</small>
      {instructions && <details><summary>本机项目指令</summary><p className="project-context-prose">{instructions}</p></details>}
      <InlineButton className="project-context-file" onClick={onSettings}><FolderOpen size={15} />{folder || "配置工作目录"}</InlineButton>
      <InlineButton className="project-context-file" aria-label="管理项目定时工作" onClick={onSchedule}><CalendarClock size={15} />定时工作</InlineButton>
      {onActivity && <InlineButton className="project-context-file" onClick={onActivity}>活动记录</InlineButton>}
    </section></>}{dialog}
  </div>;
}
