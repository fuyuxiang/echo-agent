import { Database, FileText, Plus, Settings2, Users, X } from "lucide-react";
import type { ReactNode } from "react";
import { useAppDialog } from "./AppDialog";
import { Select } from "./Select";
import { agentsGet } from "@/lib/agent-client";
import type { ProjectChatAuthor, ProjectChatExpert, ProjectExpertMode } from "@/lib/project-conversation";
import type { RefItem } from "@/stores/projects-store";
import { useModalFocus } from "@/lib/use-modal-focus";

const modes: { value: ProjectExpertMode; label: string }[] = [
  { value: "mention", label: "仅被 @" },
  { value: "proactive", label: "相关时主动参与" },
  { value: "paused", label: "暂停参与" },
];

export function ProjectConversationDetails({ scope, shared, members, experts, choices, canManage, modelName, memories, documents, onClose, onSettings, onSharedSettings, onMemory, onDocuments, onDocument, invite, onSaveExpert, onRemoveExpert, onClearMemory }: {
  scope: string;
  shared: boolean;
  members: ProjectChatAuthor[];
  experts: ProjectChatExpert[];
  choices: RefItem[];
  canManage: boolean;
  modelName: string;
  memories: { id: string; content: string }[];
  documents: { id: string; title: string }[];
  onClose: () => void;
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
  const drawerRef = useModalFocus<HTMLElement>(true, onClose);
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
  return <div className="project-conversation-details__overlay" onClick={event => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <aside ref={drawerRef} className="project-workspace-context project-conversation-details" role="dialog" aria-modal="true" aria-label="项目详情" tabIndex={-1}>
    <div className="project-context-heading"><h2>项目详情</h2><button type="button" className="pd-btn pd-btn--ghost" aria-label="关闭项目详情" onClick={onClose}><X size={16} /></button></div>
    <section>
      <div className="project-context-heading"><h3><Users size={16} />成员 <span>{members.length + experts.length}</span></h3>{invite}</div>
      <ul className="project-conversation-details__members">{members.map(member => <li key={member.id}><span aria-hidden="true">{member.name.slice(0, 1)}</span><strong>{member.name}</strong><small>{member.kind === "echo" ? "项目助手" : "成员"}</small></li>)}</ul>
      <div className="project-context-heading"><h3>项目专家</h3>{canManage && <button type="button" className="pd-btn pd-btn--ghost" onClick={add} disabled={!choices.length}><Plus size={15} />添加专家</button>}</div>
      {canManage && !choices.length && <small>请先在「专家·技能·连接器」配置专家。</small>}
      {experts.map(expert => <div className="project-conversation-details__expert" key={expert.id}>
        <strong>{expert.name}{(expert.version ?? expert.revision) ? ` · v${expert.version ?? expert.revision}` : ""}</strong>{expert.role && <small>{expert.role}</small>}
        {canManage ? <div className="project-task-actions">
          <Select aria-label={`${expert.name}的参与方式`} value={expert.mode} onChange={event => changeMode(expert, event.target.value as ProjectExpertMode)}>{modes.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</Select>
          <button type="button" className="pd-btn pd-btn--ghost" onClick={() => requestConfirmation({ title: `清除「${expert.name}」的项目记忆？`, description: "仅清除此专家的工作记忆，项目讨论和已确认决定仍可查看。", confirmLabel: "清除记忆", danger: true, action: () => onClearMemory(expert.id) })}>清除记忆</button>
          <button type="button" className="pd-btn pd-btn--ghost" onClick={() => requestConfirmation({ title: `移除项目专家「${expert.name}」？`, description: "已发布的历史发言保留。", confirmLabel: "移除专家", action: () => onRemoveExpert(expert.id) })}>移除</button>
        </div> : <small>{modes.find(option => option.value === expert.mode)?.label}</small>}
      </div>)}
    </section>
    <section><div className="project-context-heading"><h3><Settings2 size={16} />项目设置</h3><button type="button" className="pd-btn pd-btn--ghost" onClick={onSettings}>查看</button></div><small>模型 · {modelName}</small></section>
    {onSharedSettings && <button type="button" className="pd-btn pd-btn--ghost" onClick={onSharedSettings}>共享对话设置</button>}
    <section><div className="project-context-heading"><h3><Database size={16} />项目记忆</h3><button type="button" className="pd-btn pd-btn--ghost" aria-label="查看全部项目记忆" onClick={() => onMemory()}>查看全部</button></div>
      {memories.length ? memories.map(memory => <button className="project-context-file" type="button" key={memory.id} onClick={() => onMemory(memory.id)}>{memory.content}</button>) : <small>已确认的项目决定会显示在这里。</small>}
    </section>
    <section><div className="project-context-heading"><h3><FileText size={16} />项目文档</h3><button type="button" className="pd-btn pd-btn--ghost" aria-label="查看全部项目文档" onClick={onDocuments}>查看全部</button></div>
      {documents.length ? documents.map(document => <button className="project-context-file" type="button" key={document.id} onClick={() => onDocument(document.id)}>{document.title}</button>) : <small>项目资料和发布成果会显示在这里。</small>}
    </section>
    {dialog}
  </aside></div>;
}
