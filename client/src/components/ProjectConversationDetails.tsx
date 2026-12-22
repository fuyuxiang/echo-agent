import { CalendarClock, ChevronRight, Database, FolderOpen, Plus, Settings2, Sparkles } from "lucide-react";
import type { ReactNode } from "react";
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

export function ProjectConversationDetails({ scope, shared, members, experts, choices, canManage, modelName, memories, documents, personId, onPerson, onMention, onSettings, rows, status, roles, progress, onTask, onSchedule, onAddFiles, onActivity, messages, onMessage, onPlan, onFiles, folder, instructions, onAssign, onSharedSettings, onMemory, onDocuments, onDocument, invite, onSaveExpert, onRemoveExpert, onClearMemory }: {
  scope: string;
  shared: boolean;
  members: ProjectChatAuthor[];
  experts: ProjectChatExpert[];
  choices: RefItem[];
  canManage: boolean;
  modelName: string;
  memories: { id: string; content: string }[];
  documents: { id: string; title: string }[];
  personId?: string;
  onPerson: (id: string) => void;
  onMention?: (member: ProjectChatAuthor, text?: string) => void;
  rows: UnifiedTask[];
  roles: Record<string, string>;
  status: (row: UnifiedTask) => ProjectTaskState;
  progress: ReactNode;
  onTask: (id: string) => void;
  onSchedule: () => void;
  onActivity: () => void;
  onAddFiles: () => void;
  messages: ProjectChatMessage[];
  onMessage: (id: string) => void;
  onPlan?: () => void;
  onFiles: () => void;
  onAssign?: (id: string) => void;
  folder?: string;
  instructions?: string;
  onSettings: () => void;
  onSharedSettings?: () => void;
  onMemory: (id?: string) => void;
  onDocuments: () => void;
  onDocument: (id: string) => void;
  invite?: ReactNode;
  onSaveExpert: (expert: ProjectChatExpert, definition?: { agentPath: string; instructions?: string }) => Promise<void>;
  onRemoveExpert: (id: string) => Promise<void>;
  onClearMemory: (id: string) => Promise<void>;
}) {
  const { requestInput, requestConfirmation, dialog } = useAppDialog(scope);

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
    <button key={member.id} type="button" className="project-person" onClick={() => onPerson(member.id)}>
      <ProjectChatAvatar author={member} />
      <span><strong>{member.name}</strong><small>{subtitle}</small></span><ChevronRight size={15} />
    </button>;
  const echoActions = onMention && <div className="project-task-actions">
    <button className="pd-btn" onClick={() => onMention(echoProjectMember, "总结最近讨论，列出结论和未决问题。")}><Sparkles size={14} />总结讨论</button>
    {onPlan && <button className="pd-btn" onClick={onPlan}>提取待办</button>}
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
          {onMention && expert?.mode !== "paused" && <button className="pd-btn pd-btn--primary" onClick={() => onMention(member)}>@{member.name}</button>}
          {member.kind === "human" && onAssign && <button className="pd-btn" onClick={() => onAssign(member.id)}>分配任务</button>}
          {member.kind === "human" && invite}
        </div>
        {member.kind === "echo" && <>{echoActions}
          {onMention && <div className="project-task-actions">{["汇总本周工作", "检查阻塞任务", "查找最新成果"].map(label =>
            <button key={label} className="pd-btn pd-btn--ghost" onClick={() => onMention(member, label)}>{label}</button>)}</div>}
        </>}
        {expert && (canManage ? <div className="project-task-actions">
          <Select aria-label={`${expert.name}的参与方式`} value={expert.mode} onChange={event => changeMode(expert, event.target.value as ProjectExpertMode)}>{modes.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</Select>
          <button className="pd-btn" onClick={() => requestInput({ title: "调整项目职责", fields: [{ name: "role", label: "项目职责", required: true, maxLength: 240, defaultValue: expert.role }], action: values => onSaveExpert({ ...expert, role: values.role.trim() }) })}>调整职责</button>
          <button className="pd-btn pd-btn--ghost" onClick={() => requestConfirmation({ title: `清除「${expert.name}」的项目记忆？`, description: "仅清除此专家的工作记忆，项目讨论和已确认决定仍可查看。", confirmLabel: "清除记忆", danger: true, action: () => onClearMemory(expert.id) })}>清除记忆</button>
          <button className="pd-btn pd-btn--ghost" onClick={() => requestConfirmation({ title: `移除项目专家「${expert.name}」？`, description: "已发布的历史发言保留。", confirmLabel: "移除专家", danger: true, action: () => onRemoveExpert(expert.id) })}>移除</button>
        </div> : <small>{modes.find(option => option.value === expert.mode)?.label}</small>)}
      </section>
      <section><h3>参与任务</h3>{!tasks.length && <small>暂无关联任务</small>}{tasks.map(row =>
        <button key={row.id} className="project-context-file" onClick={() => onTask(row.id)}><span>{row.title}</span><ProjectStatus status={status(row)} /></button>)}</section>
      <section><h3>近期讨论</h3>{!posts.length && <small>已加载的讨论中暂无发言</small>}{posts.slice(-8).reverse().map(m =>
        <div key={m.id}><button className="project-context-file" onClick={() => onMessage(m.id)}>{m.text.slice(0, 100) || "查看附件"}</button>
          {m.attachments?.map(file => <button key={file.id} className="project-context-file" onClick={() => onDocument(file.id)}><FileTypeIcon name={file.title} size={16} kind="file" />{file.title}</button>)}</div>)}</section>
      {dialog}
    </div>;
  }
  return <div className="project-person-details">
    {shared && <section>
      <div className="project-context-heading"><h3>项目成员 <span>{people.length}</span></h3>{invite}</div>
      {people.slice(0, 4).map(member => person(member, roles[member.id]))}
      {people.length > 4 && <details><summary>所有成员</summary>{people.slice(4).map(member => person(member, roles[member.id]))}</details>}
    </section>}
    <section>
      <div className="project-context-heading"><h3>AI 专家 <span>{experts.length}</span></h3>{canManage && <button type="button" className="pd-btn pd-btn--ghost" onClick={add} disabled={!choices.length}><Plus size={15} />添加专家</button>}</div>
      {canManage && !choices.length && <small>请先在「专家·技能·连接器」配置专家。</small>}
      {experts.slice(0, 4).map(e => person(author(e), e.mode === "paused" ? "已暂停" : e.role || "只读分析"))}
      {experts.length > 4 && <details><summary>更多专家</summary>{experts.slice(4).map(e => person(author(e), e.role))}</details>}
    </section>
    <section>{person(echoProjectMember, "项目助手")}{echoActions}</section>
    {progress}
    <section><div className="project-context-heading"><h3>项目文档</h3><button type="button" className="pd-btn pd-btn--ghost" aria-label="查看全部项目文档" onClick={onDocuments}>查看全部</button></div>
      {documents.map(doc => <button className="project-context-file" type="button" aria-label={`打开文档 ${doc.title}`} key={doc.id} onClick={() => onDocument(doc.id)}><FileTypeIcon name={doc.title} kind="file" size={20} /><span>{doc.title}</span></button>)}
      <div className="project-task-actions"><button className="pd-btn pd-btn--ghost" onClick={onFiles}>查看全部资料</button>
        {onMention && <button className="pd-btn pd-btn--ghost" aria-label="添加参考资料" onClick={onAddFiles}><Plus size={14} />添加</button>}</div>
    </section>
    <section><div className="project-context-heading"><h3><Database size={16} />项目记忆与决定</h3><button type="button" className="pd-btn pd-btn--ghost" aria-label="管理项目记忆与决定" onClick={() => onMemory()}>查看全部</button></div>
      {memories.map(memory => <button className="project-context-file" type="button" key={memory.id} onClick={() => onMemory(memory.id)}>{memory.content}</button>)}
    </section>
    <section>
      <div className="project-context-heading"><h3><Settings2 size={16} />项目设置</h3><button className="pd-btn pd-btn--ghost" onClick={onSettings}>查看</button></div>
      <small>模型 · {modelName}</small>
      {instructions && <details><summary>本机项目指令</summary><p className="project-context-prose">{instructions}</p></details>}
      <button className="project-context-file" onClick={onSettings}><FolderOpen size={15} />{folder || "配置工作目录"}</button>
      {onSharedSettings && <button className="project-context-file" onClick={onSharedSettings}>共享对话设置</button>}
      <button className="project-context-file" aria-label="管理项目定时工作" onClick={onSchedule}><CalendarClock size={15} />定时工作</button>
      <button className="project-context-file" onClick={onActivity}>活动记录</button>
    </section>{dialog}
  </div>;
}
