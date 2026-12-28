import { InlineButton } from "@/components/Button";
import { ProjectFormDialog, useProjectForm } from "./ProjectFormDialog";
import { useState, type ComponentProps } from "react";
import { ChevronRight, X } from "lucide-react";
import { useProjectsStore, flushProjectPersistence, type ProjectMeta } from "@/stores/projects-store";
import { projectsPrepareWorkspace } from "@/lib/agent-client";
import type { ProjectWorkspace } from "@/lib/use-project-workspace";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useUnsavedClose } from "@/lib/use-unsaved-close";
import type { ProjectPickerOptions } from "./project-picker";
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
  const form = useProjectForm(initial);
  const { name, instructions, cwd, refs, busy, setSaving, setError } = form;
  const [sharedGoal, setSharedGoal] = useState(initial.sharedGoal);
  const [savedShared, setSavedShared] = useState<{ name: string; goal: string; expectedRevision: number }>();
  const [failedLocalDraft, setFailedLocalDraft] = useState<string>();
  const [activityId] = useState(() => crypto.randomUUID());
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
  const sharedWritable = !sharedId || workspace.snapshot?.role === "admin";
  const save = async () => {
    if (busy) return;
    if (!savedName) { setError("请填写项目名称"); return; }
    setSaving(true); setError("");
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
    } catch (e) {
      setError(String(e).replace(/^Error:\s*/, ""));
    } finally { setSaving(false); }
  };
  const hasHistory = project.members.length > 0 || Boolean(project.legacyPlans?.length);
  const hint = <span className="project-workspace-hint">
    {sharedId ? "目录、指令和资源仅用于本机新任务" : "目录、指令和资源只对新任务生效"}
  </span>;

  return <>
    <ProjectFormDialog
      form={form}
      projectId={project.id}
      shared={sharedId ? { writable: sharedWritable, goal: sharedGoal, onChangeGoal: setSharedGoal } : undefined}
      picker={picker}
      focusDirectory={focusDirectory}
      onCancel={requestClose}
      onSubmit={save}
      submitLabel={partialSave && retryLocalSave ? "重试本机保存" : "保存设置"}
      errorPrefix={partialSave ? "共享设置已保存，本机设置尚未保存。" : undefined}
    >
      {onOpenSharedConversationSettings || onManageDecisions || hasHistory ? (
        <details className="project-settings-advanced" onToggle={event => {
          if (event.currentTarget.open) event.currentTarget.scrollIntoView?.({ block: "nearest" });
        }}>
          <summary>
            <ChevronRight size={14} aria-hidden="true" />
            <span>高级选项</span>
            {hint}
          </summary>
          {onOpenSharedConversationSettings && <div className="project-settings-choice">
            <span>共享对话模型与知识范围</span>
            <InlineButton type="button" className="pd-btn pd-btn--small" disabled={busy}
              onClick={onOpenSharedConversationSettings}>共享对话设置</InlineButton>
          </div>}
          {onManageDecisions && <div className="project-settings-choice">
            <span>{sharedId ? "团队已确认的决定与经验" : "本机项目的决定与经验"}</span>
            <InlineButton type="button" className="pd-btn pd-btn--small" disabled={busy || dirty}
              title={dirty ? "请先保存设置" : undefined} onClick={onManageDecisions}>管理项目决定</InlineButton>
          </div>}
          {hasHistory && <details>
            <summary>历史记录</summary>
            {project.members.length > 0 && <section>
              <h4>原参与者备注</h4>
              {project.members.map((note, i) => <p key={i}>{note}</p>)}
            </section>}
            {!!project.legacyPlans?.length && <section>
              <h4>原计划记录</h4>
              {project.legacyPlans.map((plan, i) => <p key={`${plan.id}:${i}`}>{plan.title}</p>)}
            </section>}
          </details>}
        </details>
      ) : hint}
    </ProjectFormDialog>
    {closeDialog}
  </>;
}
