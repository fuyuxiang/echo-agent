import { useId, useState, type ReactNode } from "react";
import { FolderOpen, LockKeyhole, MessageSquareText } from "lucide-react";
import { filesystemPickDirectory } from "@/lib/agent-client";
import { attachmentSizeLabel } from "@/lib/attachment-preview";
import type { ProjectChatMessage } from "@/lib/project-conversation";
import { displayPath } from "@/lib/display-path";
import { canReadTaskDocuments, taskDocumentFormats } from "@/lib/task-document-reading";
import { FileBadge } from "./ProjectChatLibrary";
import { InlineButton } from "./Button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { Select } from "./Select";
import type { PromptOptions } from "./AppDialog";
import type { ModelOption } from "./ModelSelector";
import "@/styles/project-handoff.css";

export function TaskDocumentOption({ names, checked, onChange, disabled }: {
  names: string[]; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean;
}) {
  const scopeId = useId();
  if (!names.length) return null;
  const supported = canReadTaskDocuments(names);
  return <label className="project-task-full-read">
    <input type="checkbox" aria-label="全文核对任务附件" aria-describedby={scopeId} checked={supported && checked}
      disabled={disabled || !supported} onChange={e => onChange(e.target.checked)} />
    <span>全文核对<small id={scopeId}>{supported
      ? "本次仅核对附件的可见正文，不含图片和版式。"
      : taskDocumentFormats}</small></span>
  </label>;
}

export function ProjectHandoff({ source, files, selected, operator, models, context, onLocate, overlap, form }: {
  source: ProjectChatMessage; files: NonNullable<ProjectChatMessage["files"]>; selected: Set<string>;
  operator: string; models: ModelOption[]; context: ReactNode; onLocate?: () => void; overlap?: boolean;
  form: Parameters<NonNullable<PromptOptions["renderPrompt"]>>[0];
}) {
  const {values, set, close, busy} = form;
  const [count, setCount] = useState(0);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");
  const choose = async () => {
    setPicking(true); setError("");
    try {
      const path = await filesystemPickDirectory();
      if (path) set("directory",path);
    } catch (e) { setError(String(e)); }
    finally { setPicking(false); }
  };
  return <fieldset className="project-handoff" disabled={busy}>
    <label>需要 Echo 完成什么？
      <Textarea embedded data-modal-initial-focus rows={2} required maxLength={12000} value={values.description}
        placeholder="说明要做的事、交付形式和验收要求" onChange={e=>set("description",e.target.value)}/>
    </label>
    <section>
      <h3>本次使用的材料<small>1 条消息 · {count} 个群附件</small></h3>
      <div className="project-handoff-source">
        <div><MessageSquareText size={14}/>{source.author.name} 的{source.author.kind==="echo" ? "回复" : "消息"}
          <time>{new Date(source.createdAt).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})}</time>
          {onLocate && <InlineButton type="button" onClick={()=>{close(); onLocate();}}>回到原消息</InlineButton>}
        </div>
        <p>{source.text || "仅附件"}</p>
      </div>
      {!!files.length && <div className="project-handoff-files">
        {files.map(file=><label key={file.id}>
          <input type="checkbox" aria-label={file.name} onChange={e=>{
            if (e.target.checked) selected.add(file.id); else selected.delete(file.id);
            setCount(selected.size);
            set("readMode", "standard");
          }}/>
          <FileBadge name={file.name}/><span title={file.name}><strong>{file.name}</strong>
            <small>{file.name.split(".").pop()?.toUpperCase()} · {attachmentSizeLabel(file.size)}</small></span>
        </label>)}
      </div>}
      <TaskDocumentOption names={files.filter(file => selected.has(file.id)).map(file => file.name)}
        checked={values.readMode === "full"} onChange={checked => set("readMode", checked ? "full" : "standard")} />
      <details className="project-handoff-context"><summary>核对项目文档和依据 · 勾选的群附件仅本次任务使用</summary>{context}</details>
    </section>
    <section>
      <h3>交付与执行</h3>
      <div className="project-handoff-settings">
        <label>预期成果<Input embedded maxLength={2000} placeholder="文件名和格式，如复盘.docx" value={values.expectedOutputs} onChange={e=>set("expectedOutputs",e.target.value)}/></label>
        <label>任务执行模型<Select aria-label="任务执行模型" value={values.modelId} onChange={e=>set("modelId",e.target.value)}>
          {models.map(model=><option key={model.id} value={model.id}>{model.remoteModelId || model.label || model.id}</option>)}
        </Select></label>
        <div><FolderOpen size={15}/><span>{operator} · 本机 · {values.directory ? displayPath(values.directory) : "独立任务目录"}</span>
          <InlineButton type="button" disabled={picking} onClick={()=>void choose()}>选择目录</InlineButton>
          {values.directory && <InlineButton type="button" onClick={()=>set("directory","")}>使用独立目录</InlineButton>}
        </div>
        {overlap && !values.directory && <small>项目目录与其他项目的目录重叠，已选独立任务目录。</small>}
        {error && <small role="alert">{error}</small>}
      </div>
    </section>
    <div className="project-handoff-access"><LockKeyhole size={15}/><div>
      项目成员可查看任务说明、进度和公开报告。文件先保存在本机，送审验收后可单独发布。
      <small>仅使用本轮附件、项目依据和目录内办公工具。终端、浏览器和个人连接器需另行交给个人助理。</small>
    </div></div>
  </fieldset>;
}
