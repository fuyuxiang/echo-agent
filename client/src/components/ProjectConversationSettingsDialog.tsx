import { InlineButton } from "@/components/Button";
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { captureTeamProjectOperation, projectCollaborationError, teamProjectRequest, type ProjectConversationSettings } from "@/lib/team-project-client";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useUnsavedClose } from "@/lib/use-unsaved-close";
import { Select } from "./Select";

export function projectConversationModelLabel(settings?: ProjectConversationSettings) {
  if (!settings) return "组织模型";
  if (!settings.activeModelId) return "模型暂不可用";
  return settings.modelOptions.find(option => option.id === settings.activeModelId)?.label ?? settings.activeModelId;
}

export function ProjectConversationSettingsDialog({ projectId, scope, onSettings, onClose }: {
  projectId: string;
  scope: string;
  onSettings: (settings: ProjectConversationSettings) => void;
  onClose: () => void;
}) {
  const [original, setOriginal] = useState<ProjectConversationSettings>();
  const [model, setModel] = useState("");
  const [scopeIds, setScopeIds] = useState<string[]>([]);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const onSettingsRef = useRef(onSettings);
  onSettingsRef.current = onSettings;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const modelChanged = !!original && model !== (original.modelId ?? "");
  const scopesChanged = !!original && (scopeIds.length !== original.scopeIds.length || scopeIds.some(id => !original.scopeIds.includes(id)));
  const dirty = modelChanged || scopesChanged;
  const { requestClose, closeDialog } = useUnsavedClose({ dirty, busy, onClose, scopeKey: scope });
  const focus = useModalFocus<HTMLDivElement>(true, requestClose);

  useEffect(() => {
    let current = true;
    const identity = captureTeamProjectOperation();
    setError("");
    setOriginal(undefined);
    void (async () => {
      const value = await teamProjectRequest<ProjectConversationSettings>("conversationSettings", projectId, undefined, undefined, identity);
      if (!current) return;
      identity.assertCurrent();
      setOriginal(value);
      setModel(value.modelId ?? "");
      setScopeIds(value.scopeIds);
      onSettingsRef.current(value);
    })().catch(error => { if (current) setError(projectCollaborationError(error)); });
    return () => { current = false; };
  }, [loadAttempt, projectId]);

  const save = async () => {
    if (!original?.canManage || !dirty || busy) return;
    const identity = captureTeamProjectOperation();
    setBusy(true);
    setError("");
    try {
      const result = await teamProjectRequest<ProjectConversationSettings>("updateConversationSettings", projectId, {
        expectedRevision: original.revision,
        ...(modelChanged ? { modelId: model || null } : {}),
        ...(scopesChanged ? { scopeIds } : {}),
      }, undefined, identity);
      identity.assertCurrent();
      if (alive.current) { onSettingsRef.current(result); onClose(); }
    } catch (error) {
      if (alive.current) setError(projectCollaborationError(error));
    } finally { if (alive.current) setBusy(false); }
  };

  const toggleScope = (id: string) => setScopeIds(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
  const unavailable = scopeIds.filter(id => !original?.scopeOptions.some(option => option.id === id));
  return <><div className="modal-overlay" onClick={requestClose}>
    <div ref={focus} className="create-colleague-dialog project-settings-dialog" role="dialog" aria-modal="true" aria-label="共享对话设置" tabIndex={-1} onClick={event => event.stopPropagation()}>
      <div className="create-colleague-header"><h3>共享对话设置</h3><InlineButton type="button" className="create-colleague-close" aria-label="关闭共享对话设置" onClick={requestClose}><X size={18} /></InlineButton></div>
      <div className="create-colleague-body project-settings-fields">
        {!original && !error && <p role="status">正在读取模型和知识范围…</p>}
        {original && <>
          <label className="project-settings-field">共享对话模型
            <Select aria-label="共享对话模型" value={model} disabled={busy || !original.canManage} onChange={event => setModel(event.target.value)}>
              <option value="">跟随组织默认</option>
              {original.modelId && !original.modelOptions.some(option => option.id === original.modelId) && <option value={original.modelId} disabled>原选模型暂不可用</option>}
              {original.modelOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
            </Select>
            <small>Echo、项目专家和组织端项目问答使用此模型。当前使用 {projectConversationModelLabel(original)}。</small>
          </label>
          {!original.modelOptions.length && <p role="status" className="project-workspace-hint">请联系组织管理员配置并开放共享对话模型。</p>}
          <fieldset className="project-conversation-knowledge" disabled={busy || !original.canManage}>
            <legend>可用于共享回答的知识</legend>
            <label><input type="checkbox" checked disabled readOnly /> 项目文档 <small>始终包含</small></label>
            {original.scopeOptions.filter(option => original.canManage || scopeIds.includes(option.id)).map(option => <label key={option.id}>
              <input type="checkbox" checked={scopeIds.includes(option.id)} onChange={() => toggleScope(option.id)} /> {option.name}
            </label>)}
            {unavailable.map((id, index) => <InlineButton type="button" key={id} className="pd-btn pd-btn--ghost pd-btn--small" onClick={() => toggleScope(id)}>{`移除不可用范围${unavailable.length > 1 ? ` ${index + 1}` : ""}`}</InlineButton>)}
            <p className="project-workspace-hint">可以补充所有项目成员均有权阅读的组织知识；成员和资料权限变化后，服务会重新检查来源。</p>
          </fieldset>
          {!original.canManage && <p className="project-workspace-hint">只有项目管理员可以修改共享对话设置。</p>}
        </>}
        {error && <div className="project-inline-error" role="alert">{error}<InlineButton type="button" className="pd-btn pd-btn--small" onClick={() => setLoadAttempt(attempt => attempt + 1)}>{dirty ? "放弃修改并重新读取" : "重新读取"}</InlineButton></div>}
      </div>
      <div className="create-colleague-footer">
        <InlineButton type="button" className="pd-btn" onClick={requestClose} disabled={busy}>{original?.canManage ? "取消" : "关闭"}</InlineButton>
        {original?.canManage && <InlineButton type="button" className="pd-btn pd-btn--primary" onClick={() => void save()} disabled={busy || !dirty}>{busy ? "保存中…" : "保存共享设置"}</InlineButton>}
      </div>
    </div>
  </div>{closeDialog}</>;
}
