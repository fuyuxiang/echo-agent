import { InlineButton } from "@/components/Button";
import { useEffect, useRef, useState } from "react";
import { Box, ChevronRight, Users, X } from "lucide-react";
import { captureTeamProjectOperation, projectCollaborationError, teamProjectRequest, type ProjectConversationSettings } from "@/lib/team-project-client";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useUnsavedClose } from "@/lib/use-unsaved-close";
import { Select } from "./Select";

function projectConversationModelLabel(settings: ProjectConversationSettings) {
  if (!settings.activeModelId) return "模型暂不可用";
  return settings.modelOptions.find(option => option.id === settings.activeModelId)?.label ?? settings.activeModelId;
}

export function ProjectConversationSettingsDialog({ projectId, scope, group, onClose }: {
  projectId: string;
  scope: string;
  group?: { enabled: boolean; isAdmin: boolean; memberCount: number; expertCount: number; onOpen: (view: "members" | "experts", dirty: boolean) => void };
  onClose: () => void;
}) {
  const [original, setOriginal] = useState<ProjectConversationSettings>();
  const [model, setModel] = useState("");
  const [scopeIds, setScopeIds] = useState<string[]>([]);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const modelChanged = !!original && model !== (original.modelId ?? "");
  const scopesChanged = !!original && (scopeIds.length !== original.scopeIds.length || scopeIds.some(id => !original.scopeIds.includes(id)));
  const dirty = modelChanged || scopesChanged;
  const { requestClose, closeDialog } = useUnsavedClose({ dirty, busy, onClose, scopeKey: scope });
  const focus = useModalFocus<HTMLDivElement>(true, requestClose);
  const enabled = group?.enabled ?? true;
  const showSave = enabled && (original ? original.canManage : group?.isAdmin && !error);
  const title = group ? "群设置" : "共享对话设置";

  useEffect(() => {
    if (!enabled) return;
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
    })().catch(error => { if (current) setError(projectCollaborationError(error)); });
    return () => { current = false; };
  }, [enabled, loadAttempt, projectId]);

  const save = async () => {
    if (!original?.canManage || !dirty || busy) return;
    const identity = captureTeamProjectOperation();
    setBusy(true);
    setError("");
    try {
      await teamProjectRequest<ProjectConversationSettings>("updateConversationSettings", projectId, {
        expectedRevision: original.revision,
        ...(modelChanged ? { modelId: model || null } : {}),
        ...(scopesChanged ? { scopeIds } : {}),
      }, undefined, identity);
      identity.assertCurrent();
      if (alive.current) onClose();
    } catch (error) {
      if (alive.current) setError(projectCollaborationError(error));
    } finally { if (alive.current) setBusy(false); }
  };

  const services = original?.inputServices;
  const status = original?.documentCapabilities?.status ?? "unknown";
  const toggleScope = (id: string) => setScopeIds(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
  const unavailable = scopeIds.filter(id => !original?.scopeOptions.some(option => option.id === id));
  return <><div className="modal-overlay" onClick={requestClose}>
    <div ref={focus} className={`create-colleague-dialog project-settings-dialog${group ? " project-group-dialog project-group-settings" : ""}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onClick={event => event.stopPropagation()}>
      <div className="create-colleague-header"><h3>{title}</h3><InlineButton type="button" className="create-colleague-close" aria-label={`关闭${title}`} title="关闭" onClick={requestClose}><X size={18} /></InlineButton></div>
      <div className="create-colleague-body project-settings-fields">
        {group && <>
          <section className="project-group-options"><h4>群聊</h4>
            <InlineButton type="button" disabled={busy} onClick={() => group.onOpen("members", dirty)}>
              <Users size={17} aria-hidden="true" />项目成员<small>{group.memberCount} 人</small><ChevronRight size={15} aria-hidden="true" />
            </InlineButton>
            <InlineButton type="button" disabled={busy} onClick={() => group.onOpen("experts", dirty)}>
              <Box size={17} aria-hidden="true" />AI 专家<small><img src="/app-icon.png" alt="" />Echo{group.expertCount > 0 && ` + ${group.expertCount}`}</small><ChevronRight size={15} aria-hidden="true" />
            </InlineButton>
          </section>
          <h4>共享对话</h4>
        </>}
        {!enabled && <p className="project-workspace-hint" role="status">组织服务暂不支持配置共享对话模型和知识范围。</p>}
        {enabled && !original && !error && (group ? <>
          <div className="project-settings-field">对话模型
            <span className="project-group-skeleton" aria-hidden="true" />
            <small role="status">正在读取模型和知识范围…</small>
          </div>
          <fieldset className="project-conversation-knowledge" aria-hidden="true">
            <legend>可用知识</legend>
            <span className="project-group-skeleton" />
            <span className="project-group-skeleton" />
          </fieldset>
        </> : <p role="status">正在读取模型和知识范围…</p>)}
        {enabled && original && <>
          <label className="project-settings-field">{group ? "对话模型" : "共享对话模型"}
            <Select aria-label="共享对话模型" value={model} disabled={busy || !original.canManage} onChange={event => setModel(event.target.value)}>
              <option value="">跟随组织默认</option>
              {original.modelId && !original.modelOptions.some(option => option.id === original.modelId) && <option value={original.modelId} disabled>原选模型暂不可用</option>}
              {original.modelOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
            </Select>
            <small>{group ? "Echo 和项目专家在群里回复时会使用这个模型。" : `Echo、项目专家和组织端项目问答使用此模型。当前使用 ${projectConversationModelLabel(original)}。`}</small>
          </label>
          {!original.modelOptions.length && <p role="status" className="project-workspace-hint">请联系组织管理员配置并开放共享对话模型。</p>}
          <fieldset className="project-conversation-knowledge" disabled={busy || !original.canManage}>
            <legend>{group ? "可用知识" : "可用于共享回答的知识"}</legend>
            <label><input type="checkbox" checked disabled readOnly /> 项目文档 <small>始终包含</small></label>
            {original.scopeOptions.filter(option => original.canManage || scopeIds.includes(option.id)).map(option => <label key={option.id}>
              <input type="checkbox" checked={scopeIds.includes(option.id)} onChange={() => toggleScope(option.id)} /> {option.name}
            </label>)}
            {unavailable.map((id, index) => <InlineButton type="button" key={id} className="pd-btn pd-btn--ghost pd-btn--small" onClick={() => toggleScope(id)}>{`移除不可用范围${unavailable.length > 1 ? ` ${index + 1}` : ""}`}</InlineButton>)}
            {!group && <p className="project-workspace-hint">可以补充所有项目成员均有权阅读的组织知识；成员和资料权限变化后，服务会重新检查来源。</p>}
          </fieldset>
          {services && <div className="project-settings-field">组织接收服务
            <small>对话 {services.chat ?? "未配置"}。{!services.analysis || !services.documents
              ? "组织已关闭附件分析。" : !original.projectEchoMainOnly
              ? "请升级组织服务后再分析附件。"
              : ({verified:"主模型已验证可识图。",unsupported:"主模型仅支持文字。",unknown:"主模型识图能力尚未验证。",temporary:"主模型识图暂不可用。"} as const)[status]}
              群内问答不会自动执行任务。</small>
          </div>}
          <div className="project-settings-field">公开搜索
            <small>{original.publicSearch
              ? `搜索服务由组织指定为 ${original.publicSearch.host}，仅发送你在群里单独填写的公开搜索词。`
              : "组织未启用公开搜索。可在允许联网的个人任务中核实公开来源。"}</small>
          </div>
          {!original.canManage && <p className="project-workspace-hint">只有项目管理员可以修改共享对话设置。</p>}
        </>}
        {error && <div className="project-inline-error" role="alert">{error}<InlineButton type="button" className="pd-btn pd-btn--small" onClick={() => setLoadAttempt(attempt => attempt + 1)}>{dirty ? "放弃修改并重新读取" : "重新读取"}</InlineButton></div>}
      </div>
      <div className="create-colleague-footer">
        <InlineButton type="button" className="pd-btn" onClick={requestClose} disabled={busy}>{showSave ? "取消" : "关闭"}</InlineButton>
        {showSave && <InlineButton type="button" className="pd-btn pd-btn--primary" onClick={() => void save()} disabled={busy || !dirty}>{busy ? "保存中…" : group ? "保存" : "保存共享设置"}</InlineButton>}
      </div>
    </div>
  </div>{closeDialog}</>;
}
