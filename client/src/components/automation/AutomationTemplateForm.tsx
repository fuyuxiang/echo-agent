import { useState } from "react";
import { ArrowLeft, FolderOpen, Settings2, X } from "lucide-react";
import { InlineButton } from "@/components/Button";
import { Select } from "@/components/Select";
import { Input } from "@/components/ui/input";
import { filesystemPickDirectory } from "@/lib/agent-client";
import { useProjectsStore } from "@/stores/projects-store";
import type { ConnectorOption } from "./ConnectorSelector";
import { CustomSelect, TimePicker } from "./controls";
import { DAY_LABELS, describeSchedule, pad2, parseTimeValue, type AutomationDraft } from "./schedule-utils";
import { templateError, type AutomationTemplate, type TemplateSource } from "./template-config";

const sourceNames: Record<TemplateSource, string> = {
  folders: "本地文件夹", web: "联网检索", project: "本机项目", connector: "已授权连接器",
};

function TemplateTime({ draft, disabled, set, onSettings }: {
  draft: AutomationDraft;
  disabled: boolean;
  set: (patch: Partial<AutomationDraft>) => void;
  onSettings: () => void;
}) {
  const { schedule } = draft;
  const value = schedule.freq === "WEEKLY" ? schedule.byday.join(",") : schedule.freq;
  const options = [
    { value: "MO,TU,WE,TH,FR", label: "周一至周五" },
    { value: "DAILY", label: "每天" },
    ...Object.entries(DAY_LABELS).map(([code, day]) => ({ value: code, label: "每" + day })),
    { value: "MO,TH", label: "每周一、周四" },
    { value: "MONTHLY", label: "每月 " + (schedule.bymonthday[0] || 25) + " 日" },
    { value: "custom", label: "自定义时间…" },
  ];
  const simple = draft.scheduleType === "recurring" && schedule.interval === 1
    && (schedule.freq !== "MONTHLY" || schedule.bymonthday.length === 1)
    && options.some(item => item.value === value);
  if (!simple) return <InlineButton type="button" className="atm-template-picker" onClick={onSettings}>
    {describeSchedule(draft)}
  </InlineButton>;
  return <div className="atm-template-time">
    <CustomSelect value={value} options={options} disabled={disabled} onChange={next => {
      if (next === "custom") return onSettings();
      const freq = next === "DAILY" || next === "MONTHLY" ? next : "WEEKLY";
      set({ schedule: { ...schedule, freq, byday: freq === "WEEKLY" ? next.split(",") : [],
        bymonthday: freq === "MONTHLY" ? [schedule.bymonthday[0] || 25] : [] } });
    }} />
    <TimePicker disabled={disabled} value={pad2(schedule.byhour) + ":" + pad2(schedule.byminute)}
      onChange={next => {
        const { hour, minute } = parseTimeValue(next);
        set({ schedule: { ...schedule, byhour: hour, byminute: minute } });
      }} />
  </div>;
}

export function AutomationTemplateForm({
  draft, template, set, connectors, saving, editing, error, onClose, onBack, onSettings,
  onOpenConnectorSettings, onTest, onSave, needsModel, scheduleIncomplete,
}: {
  draft: AutomationDraft;
  template: AutomationTemplate;
  set: (patch: Partial<AutomationDraft>) => void;
  connectors: ConnectorOption[];
  saving: boolean;
  editing: boolean;
  error?: string | null;
  onClose: () => void;
  onBack?: () => void;
  onSettings: () => void;
  onOpenConnectorSettings?: () => void;
  onTest?: () => void;
  onSave: () => void;
  needsModel: boolean;
  scheduleIncomplete: boolean;
}) {
  const [example, setExample] = useState(false);
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState("");
  const binding = draft.template!;
  const projects = useProjectsStore(state => state.projects).filter(item => !item.originShared);
  const available = connectors.filter(item => item.connected);
  const issue = templateError(draft);
  const sourceError = issue?.message
    ?? (binding.source === "project" && !projects.some(item => item.id === draft.projectId)
      ? "项目不可用，请重新选择本机项目" : null)
    ?? (binding.source === "connector" && !available.some(item => item.id === draft.connectorIds[0])
      ? "连接器不可用，请检查授权或重新选择" : null);
  const busy = saving || picking;
  const disabled = busy || !!sourceError || scheduleIncomplete || !draft.prompt.trim() || !draft.name.trim();
  const warning = error || pickError || (needsModel ? "请在任务设置中重新选择模型" :
    scheduleIncomplete ? "请在任务设置中补全执行时间" :
    !draft.name.trim() || !draft.prompt.trim() ? "请在任务设置中填写名称和任务要求" :
    binding.source === "project" && !projects.length ? "暂无本机项目，可改用工作日志文件夹" :
    binding.source === "connector" && !available.length ? sourceError :
    issue?.missing ? null : sourceError);

  const pickFolder = async (index: number) => {
    setPicking(true);
    setPickError("");
    try {
      const path = await filesystemPickDirectory(draft.cwds[index] || undefined);
      if (path) set({ cwds: template.folders.map((_, i) => i === index ? path : draft.cwds[i] ?? "") });
    } catch (reason) {
      setPickError("选择文件夹失败，" + String(reason).replace(/^Error:\s*/, ""));
    } finally {
      setPicking(false);
    }
  };

  const title = draft.name.trim() || template.title;
  return <div className="atm-template-form">
    <header>
      <span className="resource-icon"><template.Icon size="lg" /></span>
      <h2 title={title}>{title}</h2>
      {!example && <InlineButton type="button" aria-label="任务设置" title="任务设置" disabled={busy} onClick={onSettings}><Settings2 size={18} /></InlineButton>}
      <InlineButton type="button" aria-label="取消" title="取消" disabled={busy} onClick={onClose}><X size={18} /></InlineButton>
    </header>
    {example ? <div className="atm-template-example" aria-label="成果示例">
      <InlineButton type="button" className="atm-text-button" onClick={() => setExample(false)}>
        <ArrowLeft size={14} /> 返回设置
      </InlineButton>
      <article>
        {template.example.slice(0, -1).map((line, index) =>
          index % 2 === 0 ? <strong key={index}>{line}</strong> : <p key={index}>{line}</p>)}
        <small>{template.example[template.example.length - 1]}</small>
      </article>
    </div> : <>
      <div className="atm-template-fields">
        <p>{template.content} <InlineButton className="atm-text-button" type="button"
          disabled={busy} onClick={() => setExample(true)}>查看示例</InlineButton></p>
        {template.sources.length > 1 && <div>
          <label htmlFor="atm-source">资料来源</label>
          <Select id="atm-source" value={binding.source} disabled={busy} onChange={event => {
            const source = event.target.value as TemplateSource;
            setPickError("");
            set({ template: { ...binding, source }, cwds: [], connectorIds: [],
              projectId: undefined, projectWeeklyReport: source === "project" });
          }}>
            {template.sources.map(source => <option key={source} value={source}>{sourceNames[source]}</option>)}
          </Select>
        </div>}
        {binding.source === "project" && <div>
          <label htmlFor="atm-project">周报所属项目</label>
          <Select id="atm-project" disabled={busy} value={draft.projectId ?? ""}
            onChange={event => set({ projectId: event.target.value || undefined })}>
            <option value="">请选择本机项目</option>
            {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Select>
        </div>}
        {binding.source === "connector" && <div>
          <label htmlFor="atm-connector">{template.id === "mail-drafts" ? "工作邮箱" : "客户管理系统"}</label>
          <div className="atm-template-connector">
            <Select id="atm-connector" value={draft.connectorIds[0] ?? ""} disabled={busy}
              onChange={event => set({ connectorIds: event.target.value ? [event.target.value] : [] })}>
              <option value="">选择只读连接器</option>
              {available.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </Select>
            <InlineButton type="button" className="atm-text-button" disabled={busy}
              onClick={onOpenConnectorSettings}>管理连接器</InlineButton>
          </div>
        </div>}
        {template.input && <div>
          <label htmlFor="atm-condition">{template.input}</label>
          <Input embedded id="atm-condition" className="atm-modal-input" maxLength={500}
            placeholder={template.placeholder} value={binding.input} disabled={busy}
            onChange={event => set({ template: { ...binding, input: event.target.value } })} />
        </div>}
        {(binding.source === "folders" || binding.source === "web") && template.folders.map((role, index) => (
          <div key={role}>
            <label htmlFor={"atm-folder-" + index}>{role}</label>
            <InlineButton id={"atm-folder-" + index} type="button" className="atm-template-picker"
              title={draft.cwds[index] || role} disabled={busy} onClick={() => void pickFolder(index)}>
              <FolderOpen size={16} />
              <span className={draft.cwds[index] ? "is-chosen" : ""}>{draft.cwds[index] || "选择文件夹"}</span>
            </InlineButton>
          </div>
        ))}
        <div><span>执行时间</span><TemplateTime draft={draft} set={set} disabled={busy} onSettings={onSettings} /></div>
        {!warning && binding.source === "folders" && draft.cwds.some(Boolean) && (
          <small>每次运行会将所选文件夹首层的可读文档正文交给任务模型。</small>
        )}
        {warning && <p className="atm-editor-error" role="status">{warning}</p>}
      </div>
      <footer className="atm-editor-footer">
        <InlineButton className="atm-text-button" type="button" disabled={busy} onClick={onBack}>暂存草稿</InlineButton>
        <div>
          {onTest && <InlineButton type="button" className="atm-detail-btn atm-detail-btn--secondary"
            disabled={disabled || needsModel} onClick={onTest}>{editing ? "保存并运行" : "创建并运行"}</InlineButton>}
          <InlineButton type="button" className="atm-detail-btn atm-detail-btn--primary"
            disabled={disabled} onClick={onSave}>{saving ? "保存中…" : editing ? "保存修改" : "创建任务"}</InlineButton>
        </div>
      </footer>
    </>}
  </div>;
}
