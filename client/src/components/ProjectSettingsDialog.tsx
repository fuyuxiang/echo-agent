import { InlineButton } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useState, type ComponentProps } from "react";
import { FolderOpen, X } from "lucide-react";
import { useProjectsStore, flushProjectPersistence, type ProjectMeta, type RefItem } from "@/stores/projects-store";
import { filesystemPickDirectory, projectsPrepareWorkspace } from "@/lib/agent-client";
import type { ProjectWorkspace } from "@/lib/use-project-workspace";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useUnsavedClose } from "@/lib/use-unsaved-close";
import { RefPickerDialog, type ProjectPickerOptions } from "./project-picker";
import { displayPath } from "@/lib/display-path";
import { WorkspacePicker } from "./WorkspacePicker";

export function ProjectWorkspaceDialog({ cwd, defaultCwd, onSelectWorkspace, onOpenSettings, onClose }: {
  cwd?: string;
  defaultCwd?: string;
  onSelectWorkspace: ComponentProps<typeof WorkspacePicker>["onSelectWorkspace"];
  onOpenSettings?: () => void;
  onClose: () => void;
}) {
  const focus = useModalFocus<HTMLDivElement>(true, onClose);
  return <div className="modal-overlay" onClick={onClose}>
    <div ref={focus} className="create-colleague-dialog project-settings-dialog project-workspace-dialog"
      role="dialog" aria-modal="true" aria-label="我的工作目录" tabIndex={-1} onClick={event => event.stopPropagation()}>
      <div className="create-colleague-header">
        <h3>我的工作目录</h3>
        <InlineButton type="button" className="create-colleague-close" aria-label="关闭我的工作目录" onClick={onClose}><X size={18} /></InlineButton>
      </div>
      <div className="create-colleague-body">
        <section>
          <h4>本次任务</h4>
          <p className="project-workspace-dialog__path">{cwd ? displayPath(cwd) : "自动分配任务目录"}</p>
          <WorkspacePicker cwd={cwd} projectDefault={{ cwd: defaultCwd }} actionLabel="选择文件夹"
            onSelectWorkspace={onSelectWorkspace} />
          <p className="project-workspace-hint">选择的文件夹仅用于本次任务。</p>
        </section>
        <section>
          <h4>项目默认目录</h4>
          <p className="project-workspace-dialog__path">{defaultCwd ? displayPath(defaultCwd) : "未设置"}</p>
          {onOpenSettings && <InlineButton type="button" className="pd-btn" onClick={onOpenSettings}>修改默认目录</InlineButton>}
        </section>
      </div>
    </div>
  </div>;
}

export function ProjectSettingsDialog({ project, sharedId, workspace, picker, onClose, focusDirectory, onManageDecisions, onOpenSharedConversationSettings }: {
  project: ProjectMeta; sharedId?: string; workspace: ProjectWorkspace;
  picker: { options: ProjectPickerOptions; loading: boolean; error: string | null };
  focusDirectory?: boolean; onClose: () => void; onManageDecisions?: () => void; onOpenSharedConversationSettings?: () => void;
}) {
  const [initial] = useState(() => ({
    name: (sharedId ? workspace.snapshot?.name : undefined) ?? project.name,
    sharedGoal: sharedId ? workspace.snapshot?.goal ?? "" : "",
    instructions: project.instructions ?? "",
    cwd: project.cwd,
    refs: { experts: project.experts, skills: project.skills, connectors: project.connectors },
    revision: sharedId ? workspace.snapshot?.revision : undefined,
  }));
  const [name, setName] = useState(initial.name);
  const [sharedGoal, setSharedGoal] = useState(initial.sharedGoal);
  const [savedShared, setSavedShared] = useState<{ name: string; goal: string; expectedRevision: number }>();
  const [failedLocalDraft, setFailedLocalDraft] = useState<string>();
  const [activityId] = useState(() => crypto.randomUUID());
  const [instructions, setInstructions] = useState(initial.instructions);
  const [cwd, setCwd] = useState(initial.cwd);
  const [refs, setRefs] = useState(initial.refs);
  const [pickerFor, setPickerFor] = useState<keyof typeof refs>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const savedName = name.trim();
  const sharedChanged = Boolean(sharedId) && (sharedGoal !== (savedShared?.goal ?? initial.sharedGoal)
    || savedName !== (savedShared?.name ?? initial.name));
  const localDraft = JSON.stringify([savedName, instructions, cwd, refs]);
  const retryLocalSave = failedLocalDraft === localDraft && !sharedChanged;
  const partialSave = savedShared !== undefined && failedLocalDraft !== undefined;
  const dirty = failedLocalDraft !== undefined || sharedChanged || (!sharedId && name !== initial.name)
    || instructions !== initial.instructions || cwd !== initial.cwd || JSON.stringify(refs) !== JSON.stringify(initial.refs);
  const { requestClose, closeDialog } = useUnsavedClose({
    dirty, busy, onClose, scopeKey: project.id,
    confirmation: partialSave ? {
      title: "关闭项目设置？",
      description: "共享设置已保存。本机保存失败，你可以返回项目页重试上次保存。此后在表单里编辑的内容将被舍弃。",
      confirmLabel: "关闭",
    } : undefined,
  });
  const focus = useModalFocus<HTMLDivElement>(true, requestClose);
  const sharedWritable = !sharedId || workspace.snapshot?.role === "admin";
  const labels = { experts: "专家", skills: "技能", connectors: "连接器" };
  const save = async () => {
    if (busy) return;
    if (!savedName) { setError("请填写项目名称"); return; }
    setBusy(true); setError("");
    try {
      if (retryLocalSave) {
        await useProjectsStore.getState().retryPersist();
        onClose();
        return;
      }
      const projectCwd = cwd ?? await projectsPrepareWorkspace(project.id);
      if (sharedChanged) {
        const snapshot = workspace.snapshot;
        // A previous attempt can update the server before local persistence fails.
        // A further edit needs a fresh revision that acknowledges that update.
        let expectedRevision = initial.revision;
        if (savedShared) {
          expectedRevision = snapshot && snapshot.revision > savedShared.expectedRevision
            && snapshot.name === savedShared.name && (snapshot.goal ?? "") === savedShared.goal
            ? snapshot.revision : undefined;
        }
        if (!snapshot || !sharedWritable || !expectedRevision) throw new Error("请由管理员刷新项目后修改共享设置");
        const shared = { name: savedName, goal: sharedGoal, expectedRevision };
        await workspace.mutate("update", shared);
        setSavedShared(shared);
      }
      useProjectsStore.getState().updateConfig(project.id, { name: savedName, instructions, cwd: projectCwd, ...refs });
      useProjectsStore.getState().recordActivity(project.id, { id: activityId, kind: "settings", content: "更新了项目设置" });
      await flushProjectPersistence().catch(error => {
        setFailedLocalDraft(localDraft);
        throw error;
      });
      onClose();
    } catch (e) { setError(String(e).replace(/^Error:\s*/, "")); }
    finally { setBusy(false); }
  };
  const pickDirectory = async () => {
    if (busy) return; setBusy(true); setError("");
    try { const path = await filesystemPickDirectory(); if (path) setCwd(path); }
    catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  return <><div className="modal-overlay" onClick={requestClose}><div ref={focus} className="create-colleague-dialog project-settings-dialog" role="dialog" aria-modal="true" aria-label="项目设置" tabIndex={-1} onClick={e => e.stopPropagation()}>
    <div className="create-colleague-header"><h3>项目设置</h3><InlineButton className="create-colleague-close" aria-label="关闭项目设置" onClick={requestClose}><X size={18} /></InlineButton></div>
    <div className="create-colleague-body project-settings-fields">
      <label className="project-settings-field">项目名称<Input embedded value={name} maxLength={120} disabled={busy || !sharedWritable} onChange={e => setName(e.target.value)} /></label>
      {sharedId && <label className="project-settings-field">共享项目目标<Textarea embedded rows={3} value={sharedGoal} maxLength={12000} disabled={busy || !sharedWritable} onChange={e => setSharedGoal(e.target.value)} /></label>}
      <label className="project-settings-field">{sharedId ? "本机项目指令" : "项目指令"}<Textarea embedded rows={5} value={instructions} maxLength={128000} disabled={busy} onChange={e => setInstructions(e.target.value)} placeholder="长期适用的工作规范、风格与输出要求" /><small>{sharedId ? "这些指令与以下偏好仅用于你在本机发起的新任务。共享项目背景由管理员维护。" : "新任务自动沿用；已有任务保留原会话上下文。"}</small></label>
      <section><h4>默认工作目录</h4><div className="project-settings-choice"><span>{cwd ? displayPath(cwd) : "自动分配项目专属目录"}</span><InlineButton className="pd-btn" data-modal-initial-focus={focusDirectory || undefined} disabled={busy} onClick={() => void pickDirectory()}><FolderOpen size={14} />选择文件夹</InlineButton>{cwd && <InlineButton className="pd-btn pd-btn--ghost" disabled={busy} onClick={() => setCwd(undefined)}>使用项目专属目录</InlineButton>}</div><p className="project-workspace-hint">只影响新任务，历史任务继续使用原工作目录。</p></section>
      <details className="project-settings-advanced"><summary>高级选项</summary>
      {onOpenSharedConversationSettings && <div className="project-settings-choice"><span>共享对话模型与知识范围</span><InlineButton type="button" className="pd-btn pd-btn--small" disabled={busy} onClick={onOpenSharedConversationSettings}>共享对话设置</InlineButton></div>}
      {onManageDecisions && <div className="project-settings-choice">
        <span>{sharedId ? "团队已确认的决定与经验" : "本机项目的决定与经验"}</span>
        <InlineButton type="button" className="pd-btn pd-btn--small" disabled={busy || dirty} title={dirty ? "请先保存设置" : undefined} onClick={onManageDecisions}>管理项目决定</InlineButton>
      </div>}
      <section className="project-settings-defaults"><h4>新任务执行偏好</h4>
        {(Object.keys(labels) as (keyof typeof refs)[]).map(key => <div className="project-settings-ref" key={key}><div className="project-settings-choice"><span>{labels[key]}</span><InlineButton type="button" className="pd-btn pd-btn--small" disabled={busy} onClick={() => setPickerFor(key)}>选择{labels[key]}</InlineButton></div><div className="project-settings-tags">{refs[key].length ? refs[key].map((item: RefItem) => <span key={item.id}>{item.name}</span>) : <small>未选择，按任务需要使用可用能力</small>}</div></div>)}
      </section>
      {(project.members.length > 0 || !!project.legacyPlans?.length) && <details className="project-settings-advanced"><summary>历史记录</summary>{project.members.length > 0 && <section><h4>原参与者备注</h4>{project.members.map((note, i) => <p key={i}>{note}</p>)}</section>}{!!project.legacyPlans?.length && <section><h4>原计划记录</h4>{project.legacyPlans.map((plan, i) => <p key={`${plan.id}:${i}`}>{plan.title}</p>)}</section>}</details>}
      </details>
      {error && <p role="alert" className="project-inline-error">{partialSave && "共享设置已保存，本机设置尚未保存。"}{error}</p>}
    </div><div className="create-colleague-footer"><InlineButton className="pd-btn" disabled={busy} onClick={requestClose}>取消</InlineButton><InlineButton className="pd-btn pd-btn--primary" disabled={busy} onClick={() => void save()}>{busy ? "保存中…" : partialSave && retryLocalSave ? "重试本机保存" : "保存设置"}</InlineButton></div>
  </div></div>{pickerFor && <RefPickerDialog kind={pickerFor} options={picker.options[pickerFor]} selected={refs[pickerFor]} loading={picker.loading} error={picker.error} onCancel={() => setPickerFor(undefined)} onConfirm={items => { setRefs(previous => ({ ...previous, [pickerFor]: items })); setPickerFor(undefined); }} />}{closeDialog}</>;
}
