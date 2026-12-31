import { InlineButton } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select } from "@/components/Select";
import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { CalendarClock, Pause, Play, Plus, Trash2 } from "lucide-react";
import { automationsDelete, automationsRun, automationsSave, automationsSetStatus, automationsSnapshot, filesystemPickDirectory, skillsList } from "@/lib/agent-client";
import { resolveAutomationSkills } from "@/lib/automation-skills";
import { AdditionalAutomationDirectories } from "./automation/AdditionalAutomationDirectories";
import { buildDraft, describeSchedule } from "./automation/schedule-utils";
import type { Automation, AutomationSnapshot } from "@/lib/types";
import { flushProjectPersistence, projectOwnsSession, useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { TaskDrawer } from "./ProjectTasks";
import { useAppDialog } from "./AppDialog";
import type { ModelOption } from "./ModelSelector";

const weeklyReportPrompt = "汇总本周项目进展、交付成果和待处理事项，生成项目周报。";

export function useProjectAutomations(project: ProjectMeta) {
  const [snapshot, setSnapshot] = useState<AutomationSnapshot>({ automations: [], records: [] });
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++generation.current; setLoading(true);
    try {
      const value = await automationsSnapshot();
      if (generation.current !== current) return;
      if (!value || !Array.isArray(value.automations) || !Array.isArray(value.records)) throw new Error("定时工作数据不可用");
      const latest = useProjectsStore.getState().projects.find(p => p.id === project.id);
      if (!latest) return;
      const owned = value.automations.filter(a => a.projectId === project.id || (!a.template && latest.automationIds?.includes(a.id)));
      const ids = new Set([...owned.map(a => a.id), ...(latest.automationIds ?? [])]);
      // A weekly template can switch projects or switch back to a folder.
      // Attribute each run to its original source, including after deletion.
      const records = value.records.filter(r => r.executionConfig?.templateId
        ? r.executionConfig.projectId === project.id : ids.has(r.automationId));
      setSnapshot({ automations: owned, records }); setError("");
      for (const record of records) {
        const live = useProjectsStore.getState().projects.find(p => p.id === project.id);
        if (record.sessionId && live && !projectOwnsSession(live, record.sessionId)) useProjectsStore.getState().addConversation(project.id, {
          sessionId: record.sessionId, title: `定时：${record.automationName}`, createdAt: record.startedAt,
          modelId: record.modelId, projectWeeklyReport: record.executionConfig?.projectWeeklyReport,
        });
      }
    } catch (e) { if (generation.current === current) setError(String(e).replace(/^Error:\s*/, "")); }
    finally { if (generation.current === current) setLoading(false); }
  }, [project.id, project.automationIds]);
  useEffect(() => {
    let active = true; let unlisten: (() => void) | undefined;
    void refresh();
    void listen("agent://automation-update", () => { if (active) void refresh(); }).then(fn => { if (active) unlisten = fn; else fn(); }).catch(() => {});
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void refresh(); }, 15000);
    window.addEventListener("focus", refresh);
    return () => { active = false; ++generation.current; unlisten?.(); clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [refresh]);
  return { ...snapshot, error, loading, refresh };
}

export function ProjectAutomationsDialog({ project, seed, data, models, defaultModelId, onClose, onOpenSession }: {
  seed?: { name: string; prompt: string };
  project: ProjectMeta; data: ReturnType<typeof useProjectAutomations>; models: ModelOption[]; defaultModelId?: string;
  onClose: () => void; onOpenSession?: (id: string, cwd?: string) => void;
}) {
  const [editing, setEditing] = useState<Automation | "new" | undefined>(seed ? "new" : undefined);
  const [name, setName] = useState(seed?.name ?? "项目周报");
  const [prompt, setPrompt] = useState(seed?.prompt ?? weeklyReportPrompt);
  const [weeklyReport, setWeeklyReport] = useState(!seed);
  const [cwd, setCwd] = useState(project.cwd ?? "");
  const [additionalCwds, setAdditionalCwds] = useState<string[]>([]);
  const [day, setDay] = useState(() => {
    const text = seed?.prompt ?? "";
    const weekday = text.match(/每(?:周|星期)([一二三四五六日天])/);
    if (weekday) return ["MO", "TU", "WE", "TH", "FR", "SA", "SU", "SU"]["一二三四五六日天".indexOf(weekday[1])];
    return /每个?工作日/.test(text) ? "WORKDAY" : /每[天日]/.test(text) ? "DAILY" : /每月/.test(text) ? "MONTHLY" : "FR";
  });
  const [monthDay, setMonthDay] = useState(() => Number(seed?.prompt.match(/每月([1-9]|[12]\d|3[01])[日号]/)?.[1]) || 1);
  const [time, setTime] = useState("09:00");
  const [modelId, setModelId] = useState(defaultModelId ?? "");
  const [busy, setBusy] = useState(false);
  const operation = useRef(false);
  const [error, setError] = useState("");
  const { requestConfirmation, dialog } = useAppDialog(`${project.id}:automations`);
  const original = editing && editing !== "new" ? editing : undefined;
  const canEditWeeklySchedule = !original || (original.scheduleType !== "once"
    && original.schedule.freq === "WEEKLY" && original.schedule.interval === 1
    && original.schedule.byday.length === 1);
  const run = async (work: () => Promise<void>) => {
    if (operation.current) return; operation.current = true; setBusy(true); setError("");
    try { await work(); await data.refresh(); } catch (e) { setError(String(e).replace(/^Error:\s*/, "")); }
    finally { operation.current = false; setBusy(false); }
  };
  const edit = (automation?: Automation) => {
    setEditing(automation ?? "new");
    setName(automation?.name ?? "项目周报");
    setPrompt(automation?.prompt ?? weeklyReportPrompt);
    setCwd(automation ? automation.cwds[0] ?? "" : project.cwd ?? "");
    setModelId(automation ? automation.modelId ?? "" : defaultModelId ?? "");
    setWeeklyReport(!automation || automation.projectWeeklyReport === true);
    setAdditionalCwds(automation?.cwds.slice(1) ?? []);
    setMonthDay(1);
    setDay(automation?.schedule.byday[0] ?? "FR"); setTime(`${String(automation?.schedule.byhour ?? 9).padStart(2, "0")}:${String(automation?.schedule.byminute ?? 0).padStart(2, "0")}`);
  };
  const save = () => run(async () => {
    if (!name.trim() || !prompt.trim()) throw new Error("请填写名称和执行内容");
    if (modelId && (original?.status ?? "ACTIVE") === "ACTIVE" && !models.some(model => model.id === modelId)) throw new Error("请选择可用模型");
    if (!weeklyReport && !cwd && additionalCwds.length) throw new Error("请选择主工作目录，或移除附加目录后使用默认目录");
    await flushProjectPersistence();
    const [hour, minute] = time.split(":").map(Number);
    if (canEditWeeklySchedule && (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59)) throw new Error("请选择有效的执行时间");
    const draft = original ?? { ...buildDraft(undefined, cwd), createdAt: "" };
    const selectedSkills = weeklyReport ? [] : original?.skills ?? project.skills.map(s => s.id);
    const skills = selectedSkills.length && cwd && (original?.status ?? "ACTIVE") === "ACTIVE"
      ? resolveAutomationSkills(selectedSkills, await skillsList(cwd)) : selectedSkills;
    const frequency = day === "MONTHLY" ? "MONTHLY" : day === "DAILY" ? "DAILY" : "WEEKLY";
    const schedule: Automation["schedule"] = canEditWeeklySchedule
      ? { ...draft.schedule, freq: frequency, interval: 1,
          byday: day === "WORKDAY" ? ["MO", "TU", "WE", "TH", "FR"] : frequency === "WEEKLY" ? [day] : draft.schedule.byday,
          bymonthday: frequency === "MONTHLY" ? [monthDay] : [], byhour: hour, byminute: minute }
      : draft.schedule;
    const saved = await automationsSave({ ...draft, projectId: project.id, projectWeeklyReport: weeklyReport, name: name.trim(), prompt: prompt.trim(), cwds: weeklyReport || !cwd ? [] : [cwd, ...additionalCwds], modelId: modelId || undefined, status: original?.status ?? "ACTIVE", newSessionEachRun: weeklyReport || (original?.newSessionEachRun ?? true),
      skills, connectorIds: weeklyReport ? [] : original?.connectorIds ?? project.connectors.map(c => c.id),
      schedule }, original);
    setEditing(saved);
    const latest = useProjectsStore.getState().projects.find(p => p.id === project.id);
    if (latest) { useProjectsStore.getState().updateConfig(project.id, { automationIds: [...new Set([...(latest.automationIds ?? []), saved.id])] }); await flushProjectPersistence(); }
    setEditing(undefined);
  });
  const close = () => {
    if (busy) return;
    if (editing) requestConfirmation({ title: "舍弃定时工作草稿？", description: "关闭后将丢失本次修改。", confirmLabel: "舍弃", action: onClose }); else onClose();
  };
  return <><TaskDrawer title="项目定时工作" onClose={close}><p className="project-workspace-hint">「{project.name}」在本机定时执行，需保持客户端运行。新建计划的成果保留在任务工作目录，需手动发布到项目。</p>
    {data.loading && <p role="status">正在读取定时工作…</p>}{data.error && <p role="alert">{data.error}<InlineButton className="pd-btn" onClick={() => void data.refresh()}>重试</InlineButton></p>}
    {!editing ? <><InlineButton className="pd-btn" onClick={() => edit()}><Plus size={15} />新建定时工作</InlineButton>{data.automations.map(a => <article className="project-automation-row" key={a.id}><CalendarClock size={18} /><div><strong>{a.name}</strong><small>{describeSchedule(a)} · {a.status === "ACTIVE" ? "已启用" : "已暂停"}</small>
        {a.nextRunAt && a.status === "ACTIVE" && <small>下次执行 · {new Date(a.nextRunAt).toLocaleString()}</small>}
        <small>{a.projectWeeklyReport ? "读取本机周报记录" : a.cwds.join("、") || "默认任务目录"}</small>
        </div><InlineButton className="pd-btn" disabled={busy} onClick={() => edit(a)}>编辑</InlineButton><InlineButton className="pd-btn" disabled={busy} onClick={() => void run(async () => { await automationsSetStatus(a.id, a.status === "ACTIVE" ? "PAUSED" : "ACTIVE"); })}>{a.status === "ACTIVE" ? <Pause size={14} /> : <Play size={14} />}{a.status === "ACTIVE" ? "暂停" : "启用"}</InlineButton><InlineButton className="pd-btn" disabled={busy} onClick={() => void run(async () => { await automationsRun(a.id); })}>立即运行</InlineButton><InlineButton className="pd-btn pd-btn--ghost" aria-label={`删除定时工作 ${a.name}`} disabled={busy} onClick={() => requestConfirmation({ title: `删除「${a.name}」？`, description: "删除后不再自动运行，已有记录和文件保留。", confirmLabel: "删除", danger: true, action: () => run(() => automationsDelete(a.id)) })}><Trash2 size={14} /></InlineButton></article>)}
      <h4>最近执行</h4>{!data.records.length && <p className="project-workspace-hint">尚无执行记录。</p>}{data.records.slice(0, 10).map(r => <div className="project-automation-record" key={r.id}><span>{r.automationName}<small>{new Date(r.startedAt).toLocaleString()} · {({ queued: "排队中", running: "执行中", success: "本轮已结束", failed: "失败", stopped: "已停止", interrupted: "已中断" } as Record<string, string>)[r.status] ?? r.status}</small>{r.error && <small role="alert">{r.error}</small>}</span>{r.sessionId && onOpenSession && <InlineButton className="pd-btn" onClick={() => onOpenSession(r.sessionId!, r.cwd)}>打开任务</InlineButton>}</div>)}</> : <div className="project-settings-fields">
      <label className="project-settings-field">工作类型
        <Select disabled={!!original?.template} value={weeklyReport ? "report" : "custom"} onChange={event => {
          setWeeklyReport(event.target.value === "report");
          if (event.target.value === "report" && ["MONTHLY", "DAILY", "WORKDAY"].includes(day)) setDay("FR");
        }}>
          <option value="report">项目周报</option>
          <option value="custom">自定义定时工作</option>
        </Select>
      </label>
      {weeklyReport && <p className="project-workspace-hint">汇总本项目从周一到本次运行开始的登记记录，并标注来源。每次生成独立会话。</p>}
      {weeklyReport && editing !== "new" && editing.projectWeeklyReport !== true && (
        <p className="project-workspace-hint">保存后移除这项工作的目录、技能、连接器及专家配置，已有执行记录可继续查看。</p>
      )}
      <p className="project-workspace-hint">{original ? "本机计划" : "由你创建，使用当前桌面账户执行"} · {weeklyReport ? "仅使用项目周报上下文" : "按所选目录和已有权限执行，讨论附件不会自动加入"} · 成果保留在本机，发布需另行确认</p>
      <label className="project-settings-field">名称
        <Input embedded value={name} maxLength={100} onChange={e => setName(e.target.value)} />
      </label>
      <label className="project-settings-field">{weeklyReport ? "周报撰写要求" : "执行内容"}
        <Textarea embedded rows={4} value={prompt} onChange={e => setPrompt(e.target.value)} />
      </label>
      {canEditWeeklySchedule ? <div className="project-task-actions">
        <label>重复<Select value={day} onChange={e => setDay(e.target.value)}>
          {!weeklyReport && <option value="DAILY">每天</option>}
          {!weeklyReport && <option value="WORKDAY">每个工作日</option>}
          {!weeklyReport && <option value="MONTHLY">每月</option>}
          {[["MO", "周一"], ["TU", "周二"], ["WE", "周三"], ["TH", "周四"], ["FR", "周五"], ["SA", "周六"], ["SU", "周日"]].map(([id, label]) => <option value={id} key={id}>每{label}</option>)}
        </Select></label>
        {day === "MONTHLY" && <label>日期<Select value={String(monthDay)} onChange={e => setMonthDay(Number(e.target.value))}>
          {Array.from({ length: 31 }, (_, i) => <option key={i} value={i + 1}>{i + 1} 日</option>)}
        </Select></label>}
        <label>时间<Input embedded type="time" value={time} onChange={e => setTime(e.target.value)} /></label>
      </div> : original && <div className="project-settings-field">执行计划
        <span>{describeSchedule(original)}</span>
        <small className="project-workspace-hint">可在「定时任务」中调整此计划。</small>
      </div>}
      <label className="project-settings-field">模型<Select value={modelId} onChange={e => setModelId(e.target.value)}>
        <option value="">自动选择可用模型</option>
        {models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
      </Select></label>
      {!weeklyReport && <>
        <div className="project-settings-field">工作目录<span>{cwd || "默认工作目录"}</span>
          <InlineButton className="pd-btn" disabled={busy} onClick={() => void run(async () => {
            const selected = await filesystemPickDirectory();
            if (selected) setCwd(selected);
          })}>选择文件夹</InlineButton>
        </div>
        <AdditionalAutomationDirectories paths={additionalCwds} disabled={busy} onRemove={index => setAdditionalCwds(paths => paths.filter((_, i) => i !== index))} />
      </>}
      <div className="project-task-actions">
        <InlineButton className="pd-btn" disabled={busy} onClick={() => setEditing(undefined)}>取消编辑</InlineButton>
        <InlineButton className="pd-btn pd-btn--primary" disabled={busy} onClick={() => void save()}>{busy ? "保存中…" : "保存定时工作"}</InlineButton>
      </div>
    </div>}
    {error && <p role="alert" className="project-inline-error">{error}</p>}
  </TaskDrawer>{dialog}</>;
}
