import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageCircle, PackageOpen, RefreshCw, X } from "lucide-react";
import { agentsList } from "@/lib/agent-client";
import {
  orgDownloadExpert, orgExpertDetail, orgExperts, orgPreviewExpertPublish, orgPublishExpert, orgWithdrawExpert,
  type OrgExpert, type OrgExpertCapabilities, type OrgExpertDefinition, type OrgExpertPublishPreview,
  type OrgExpertQuery, type OrgLibraryPage, type OrgScope,
} from "@/lib/org-client";
import type { AgentEntry } from "@/lib/types";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { InlineButton, Button, IconButton } from "../Button";
import { Select } from "../Select";
import { OrganizationDetailDialog } from "./OrganizationDetailDialog";
import { OrganizationResourceIcon } from "./OrganizationResourceIcon";

const errorText = (reason: unknown) => String(reason).replace(/^Error:\s*/, "");
const scopeName = (scope: OrgScope) => `${scope.kind === "team" ? "团队" : "全组织"} · ${scope.name}`;
const emptyPage: OrgLibraryPage<OrgExpert> = { items: [], total: 0, page: 1, size: 20 };

function expertStatus(expert: OrgExpert) {
  if (expert.state === "withdrawn") return "已撤回";
  if (expert.state === "legacy") return "需要重新发布";
  switch (expert.installation) {
    case "installed": return "已下载";
    case "updateAvailable": return "有更新";
    case "edited": return "本机已有自定义副本";
    case "unknown": return "无法读取本机状态";
    default: return "";
  }
}

export function OrganizationExperts({
  query, updateQuery, generation, boundary, scopes, uploadOpen, onCloseUpload, onToast, onSummon,
}: {
  query: OrgExpertQuery;
  updateQuery: (patch: Partial<OrgExpertQuery>) => void;
  generation: number;
  boundary: number;
  scopes: OrgScope[];
  uploadOpen: boolean;
  onCloseUpload: () => void;
  onToast?: (message: string) => void;
  onSummon?: (agent: AgentEntry) => void;
}) {
  const [page, setPage] = useState(emptyPage);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<OrgExpert>();
  const [detail, setDetail] = useState<OrgExpertDefinition>();
  const [detailError, setDetailError] = useState<string>();
  const [confirmWithdrawal, setConfirmWithdrawal] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const current = () => mounted.current && useOrgSessionStore.getState().boundaryRevision === boundary;
  const reload = () => setRefresh(value => value + 1);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(undefined);
    const timer = window.setTimeout(() => {
      void orgExperts(query, generation).then(next => {
        if (!active || useOrgSessionStore.getState().boundaryRevision !== boundary) return;
        const lastPage = Math.max(1, Math.ceil(next.total / next.size));
        if (query.page > lastPage) updateQuery({ page: lastPage });
        else setPage(next);
      }).catch(reason => {
        if (active && useOrgSessionStore.getState().boundaryRevision === boundary) setError(errorText(reason));
      }).finally(() => { if (active) setLoading(false); });
    }, query.query ? 250 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [boundary, generation, query, refresh, updateQuery]);

  useEffect(() => {
    if (!selected) return;
    let active = true;
    void orgExpertDetail(selected.id, generation).then(value => {
      if (active && useOrgSessionStore.getState().boundaryRevision === boundary) setDetail(value);
    }).catch(reason => {
      if (active && useOrgSessionStore.getState().boundaryRevision === boundary) setDetailError(errorText(reason));
    });
    return () => { active = false; };
  }, [boundary, generation, selected]);

  const run = async (operation: () => Promise<void>) => {
    if (pending.current || !current()) return;
    pending.current = true;
    setBusy(true);
    setActionError(undefined);
    try { await operation(); }
    catch (reason) { if (current()) setActionError(errorText(reason)); }
    finally { if (current()) { pending.current = false; setBusy(false); } }
  };

  const install = (expert: OrgExpert, summon: boolean) => run(async () => {
    const agent = await orgDownloadExpert(expert.id, expert.revision, expert.installation === "edited", generation);
    if (!current()) return;
    setPage(previous => ({ ...previous, items: previous.items.map(item => item.id === expert.id && item.revision === expert.revision
      ? { ...item, installation: "installed" } : item) }));
    setDetail(previous => previous?.id === expert.id ? { ...previous, installation: "installed" } : previous);
    if (summon) onSummon?.(agent);
    else {
      onToast?.(expert.installation === "updateAvailable" ? "本机专家已更新" : `已下载专家「${agent.name}」`);
      reload();
    }
  });

  const publish = (path: string, scopeId: string, fingerprint: string) => run(async () => {
    await orgPublishExpert(scopeId, path, fingerprint, generation);
    if (!current()) return;
    onCloseUpload();
    onToast?.("专家已发布，可在「我的发布」中查看或撤回");
    updateQuery({ mine: true, query: "", scopeId });
    reload();
  });

  const withdraw = (expert: OrgExpertDefinition) => run(async () => {
    const result = await orgWithdrawExpert(expert.id, expert.revision, generation);
    if (!current()) return;
    setDetail({ ...expert, ...result, canWithdraw: false });
    setConfirmWithdrawal(false);
    onToast?.("专家已撤回");
    reload();
  });

  const setSelection = (expert?: OrgExpert) => {
    setSelected(expert);
    setDetail(undefined);
    setDetailError(undefined);
    setActionError(undefined);
    setConfirmWithdrawal(false);
  };

  const activeExpert = detail ?? selected;
  const pages = Math.max(1, Math.ceil(page.total / page.size));
  const installLabel = detail?.installation === "edited" ? "另存本机副本"
    : detail?.installation === "updateAvailable" ? "更新本机副本" : "下载到本机";
  const hasInstallActions = detail?.state === "published";
  return <>
    <div className="org-resource-toolbar">
      <div className="org-resource-filters">
        <div className="org-resource-select">
          <Select aria-label="专家查看范围" value={query.scopeId} onChange={event => updateQuery({ scopeId: event.target.value })}>
            <option value="">全部授权范围</option>
            {scopes.map(scope => <option key={scope.id} value={scope.id}>{scopeName(scope)}</option>)}
          </Select>
        </div>
        <div className="org-resource-list-actions">
          <span className="org-resource-count" role="status">{loading ? "正在更新…" : error ? "更新失败" : `共 ${page.total} 项`}</span>
          <IconButton label="刷新专家" onClick={reload} disabled={loading || busy}><RefreshCw size={15} /></IconButton>
          <div className="org-resource-views" role="group" aria-label="专家视图">
            <InlineButton type="button" aria-pressed={!query.mine} onClick={() => updateQuery({ mine: false })}>已发布</InlineButton>
            <InlineButton type="button" aria-pressed={query.mine} onClick={() => updateQuery({ mine: true })}>我的发布</InlineButton>
          </div>
        </div>
      </div>
    </div>
    <div className="org-resource-scroll" ref={listRef} tabIndex={0} aria-label="专家资源区域">
      {error && <div className="org-workspace-status" role="alert">{error} <Button size="compact" onClick={reload}>重试</Button></div>}
      {actionError && !selected && !uploadOpen && <p className="org-workspace-status" role="alert">
        {actionError} <Button size="compact" onClick={() => { setActionError(undefined); reload(); }}>刷新专家</Button>
      </p>}
      {!loading && !error && page.items.length === 0 && <div className="org-resource-empty">
        <PackageOpen size={28} aria-hidden="true" /><strong>{query.query || query.scopeId ? "没有找到匹配的专家" : query.mine ? "还没有发布专家" : "当前范围暂无已发布专家"}</strong>
        {(query.query || query.scopeId) && <Button onClick={() => updateQuery({ query: "", scopeId: "" })}>清空筛选</Button>}
      </div>}
      {!error && <div className="org-resource-grid org-resource-grid--experts" aria-busy={loading}>
        {page.items.map(expert => <article className="org-expert-row" key={expert.id}>
          <InlineButton type="button" className="org-resource-open" onClick={() => setSelection(expert)} aria-label={`查看专家 ${expert.name} 详情`} disabled={busy || loading}>
            <OrganizationResourceIcon kind="expert" name={expert.name} />
            <span className="org-library__main">
              <strong>{expert.name}</strong>
              {expert.description && <span className="org-resource-description">{expert.description}</span>}
              <span>{expert.scopeName} · {expert.ownerName}</span>
              {expertStatus(expert) && <span>{expertStatus(expert)}</span>}
            </span>
          </InlineButton>
          {expert.state === "published" && (expert.installation === "installed" && onSummon
            ? <IconButton label={`召唤${expert.name}`} title="召唤专家" onClick={() => void install(expert, true)} disabled={busy || loading}><MessageCircle size={16} /></IconButton>
            : expert.installation !== "installed" && <Button size="compact" onClick={() => setSelection(expert)} disabled={busy || loading}>
              {expert.installation === "updateAvailable" ? "更新" : expert.installation === "edited" ? "另存" : "下载"}
            </Button>)}
        </article>)}
      </div>}
    </div>
    {pages > 1 && !error && <footer className="org-resource-pagination">
      <Button size="compact" disabled={loading || page.page <= 1} onClick={() => updateQuery({ page: page.page - 1 })}>上一页</Button>
      <span>{page.page} / {pages}</span>
      <Button size="compact" disabled={loading || page.page >= pages} onClick={() => updateQuery({ page: page.page + 1 })}>下一页</Button>
    </footer>}
    {createPortal(<div className="org-memory org-dialog-layer">
      {activeExpert && <OrganizationDetailDialog label="专家详情" title={activeExpert.name} busy={busy}
        summary={activeExpert.description} onClose={() => setSelection()} fallbackFocus={() => listRef.current}
        icon={<OrganizationResourceIcon kind="expert" name={activeExpert.name} />}
        footer={<>
          {detail?.canWithdraw && <Button disabled={busy} onClick={() => { setActionError(undefined); setConfirmWithdrawal(true); }}>撤回发布</Button>}
          {hasInstallActions && detail.installation !== "installed" &&
            <Button disabled={busy} onClick={() => void install(detail, false)}>{installLabel}</Button>}
          {hasInstallActions && onSummon && detail.installation !== "edited" &&
            <Button variant="primary" disabled={busy} onClick={() => void install(detail, true)}>
              {detail.installation === "installed" ? "召唤" : detail.installation === "updateAvailable" ? "更新并召唤" : "下载并召唤"}
            </Button>}
        </>}>
        <p className="org-expert-meta">{activeExpert.scopeName} · {activeExpert.ownerName}{expertStatus(activeExpert) ? ` · ${expertStatus(activeExpert)}` : ""}</p>
        {!detail && !detailError && <p role="status">正在读取专家详情…</p>}
        {detailError && <p role="alert">{detailError} <Button onClick={() => setSelection({ ...activeExpert })}>重试</Button></p>}
        {actionError && !confirmWithdrawal && <p role="alert">{actionError} <Button onClick={() => setSelection({ ...activeExpert })}>刷新详情</Button></p>}
        {detail?.state === "legacy" && <p>此专家需要由发布者使用新版桌面端重新发布后才能下载。</p>}
        {detail?.state === "withdrawn" && <p>此发布已撤回，组织成员无法再从专家库下载。</p>}
        {detail?.installation === "edited" && detail.state === "published" && <p>本机副本已编辑。另存后可召唤组织版本，原副本保留。</p>}
        {detail && <ExpertContent content={detail} />}
      </OrganizationDetailDialog>}
      {confirmWithdrawal && detail && <OrganizationDetailDialog label="确认撤回专家" role="alertdialog" compact title={`撤回「${detail.name}」？`}
        busy={busy} onClose={() => { setConfirmWithdrawal(false); setActionError(undefined); }}
        icon={<OrganizationResourceIcon kind="expert" name={detail.name} />}
        footer={<><Button disabled={busy} onClick={() => { setConfirmWithdrawal(false); setActionError(undefined); }}>取消</Button>
          <Button variant="danger-solid" loading={busy} onClick={() => void withdraw(detail)}>撤回</Button></>}>
        <p>「{detail.scopeName}」的成员将无法再下载该专家，已下载的副本保留。</p>
        {actionError && <p role="alert">{actionError} <Button onClick={() => setSelection({ ...detail })}>刷新详情</Button></p>}
      </OrganizationDetailDialog>}
      {uploadOpen && <ExpertUpload scopes={scopes.filter(scope => scope.canPublishDocuments === true)}
        generation={generation} busy={busy} error={actionError} onClearError={() => setActionError(undefined)}
        onClose={() => { setActionError(undefined); onCloseUpload(); }} onSubmit={publish} />}
    </div>, document.body)}
  </>;
}

function ExpertContent({ content }: { content: {
  prompt: string; skills: string[]; capabilities: OrgExpertCapabilities | null;
} }) {
  const settings = content.capabilities;
  const inheritance = settings?.mcpInheritance;
  const connectorLabel = inheritance === "all" ? "继承可用连接器"
    : inheritance === "none" ? "仅使用明确引用的连接器"
    : inheritance && "named" in inheritance ? `仅继承 ${inheritance.named.join("、") || "无"}`
    : inheritance ? `继承时排除 ${inheritance.except.join("、") || "无"}` : "";
  return <>
    {content.skills.length > 0 && <><h4>Skill 引用</h4><p>{content.skills.join("、")}</p></>}
    {settings && <details className="org-expert-capabilities">
      <summary>工具与连接器设置</summary>
      <dl>
        <dt>工具</dt><dd>{settings.tools.join("、") || "使用会话工具配置"}</dd>
        {settings.disallowedTools.length > 0 && <><dt>禁用工具</dt><dd>{settings.disallowedTools.join("、")}</dd></>}
        <dt>连接器</dt><dd>{connectorLabel}{settings.mcpServers.length > 0 && `，明确引用 ${settings.mcpServers.join("、")}`}</dd>
        <dt>Skill 自动发现</dt><dd>{settings.discoverSkills ? "启用" : "关闭"}</dd>
        <dt>继承上级 Skill</dt><dd>{settings.inheritSkills ? "启用" : "关闭"}</dd>
        <dt>工作区指令</dt><dd>{settings.agentsMd ? "读取" : "关闭"}</dd>
        <dt>补充默认工具</dt><dd>{settings.injectDefaultTools ? "启用" : "关闭"}</dd>
        <dt>指令模式</dt><dd>{settings.promptMode === "full" ? "完整系统指令" : "追加到系统指令"}</dd>
      </dl>
    </details>}
    <h4>专家指令</h4><p className="org-detail-panel__text" data-selectable-text="">{content.prompt}</p>
  </>;
}

function ExpertUpload({ scopes, generation, busy, error, onClearError, onClose, onSubmit }: {
  scopes: OrgScope[];
  generation: number;
  busy: boolean;
  error?: string;
  onClearError: () => void;
  onClose: () => void;
  onSubmit: (path: string, scope: string, fingerprint: string) => void;
}) {
  const [local, setLocal] = useState<AgentEntry[]>();
  const [loadError, setLoadError] = useState<string>();
  const [reload, setReload] = useState(0);
  const [previewReload, setPreviewReload] = useState(0);
  const [preview, setPreview] = useState<{ path: string; content: OrgExpertPublishPreview }>();
  const [previewError, setPreviewError] = useState<string>();
  const [path, setPath] = useState("");
  const [scope, setScope] = useState("");
  const target = scopes.find(item => item.id === scope);
  const reviewed = preview?.path === path ? preview.content : undefined;
  const close = () => { if (!busy) onClose(); };
  const ref = useModalFocus<HTMLDivElement>(true, close);
  useEffect(() => {
    let active = true;
    setLoadError(undefined);
    void agentsList().then(value => {
      if (active) setLocal(value.filter(agent => agent.scope === "user"));
    }).catch(reason => { if (active) setLoadError(errorText(reason)); });
    return () => { active = false; };
  }, [reload]);
  useEffect(() => {
    if (!path) return;
    let active = true;
    void orgPreviewExpertPublish(path, generation).then(content => {
      if (active) setPreview({ path, content });
    }).catch(reason => { if (active) setPreviewError(errorText(reason)); });
    return () => { active = false; };
  }, [generation, path, previewReload]);
  const resetPreview = () => {
    setPreview(undefined);
    setPreviewError(undefined);
    onClearError();
  };
  const refreshPreview = () => { resetPreview(); setPreviewReload(value => value + 1); };
  return <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-busy={busy} aria-label="发布专家"
    className="org-document-modal" onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="org-editor-dialog org-expert-upload">
      <header><h3>发布专家</h3><IconButton label="关闭发布专家" disabled={busy} onClick={close}><X size={18} /></IconButton></header>
      <form onSubmit={event => {
        event.preventDefault();
        if (!busy && target && reviewed && !error) onSubmit(path, target.id, reviewed.fingerprint);
      }}>
        <div className="org-memory-form">
          <label className="org-memory-form__wide">本机专家
            <Select data-modal-initial-focus value={path} onChange={event => { resetPreview(); setPath(event.target.value); }} disabled={busy || !local?.length}>
              <option value="">{loadError ? "加载失败" : local ? "选择本机专家" : "正在加载…"}</option>
              {local?.map(agent => <option key={agent.path} value={agent.path}>{agent.name}</option>)}
            </Select>
          </label>
          <label className="org-memory-form__wide">共享范围
            <Select value={scope} onChange={event => { onClearError(); setScope(event.target.value); }} disabled={busy || !scopes.length}>
              <option value="">选择共享范围</option>
              {scopes.map(item => <option key={item.id} value={item.id}>{scopeName(item)}</option>)}
            </Select>
          </label>
          {local?.length === 0 && <p className="org-memory-form__wide">请先在「专家·技能·连接器」中创建一个本机专家。</p>}
          {loadError && <div className="org-memory-form__wide" role="alert">{loadError} <Button onClick={() => setReload(value => value + 1)}>重试</Button></div>}
          {path && !reviewed && !previewError && <p className="org-memory-form__wide" role="status">正在生成发布预览…</p>}
          {previewError && <p className="org-memory-form__wide" role="alert">{previewError} <Button onClick={refreshPreview}>重新预览</Button></p>}
          {reviewed && <section className="org-memory-form__wide org-expert-publish-preview" aria-label="发布内容预览">
            <h4>{reviewed.name}</h4>
            {reviewed.description && <p className="org-detail-panel__text" data-selectable-text="">{reviewed.description}</p>}
            <ExpertContent content={reviewed} />
          </section>}
          {error && <p className="org-memory-form__wide" role="alert">{error} <Button onClick={refreshPreview}>重新预览</Button></p>}
        </div>
        <footer>
          <p aria-live="polite">{target && reviewed
            ? `安全检查通过后，将发布到「${target.name}」，并更新你在该范围已有的同名发布。`
            : "请选择本机专家和共享范围，并核对发布内容。"} 模型、连接器配置及 Skill 安装包由使用者在本机管理。</p>
          <div><Button onClick={close} disabled={busy}>取消</Button>
            <Button type="submit" variant="primary" loading={busy} disabled={!target || !reviewed || !!error}>确认发布</Button></div>
        </footer>
      </form>
    </div>
  </div>;
}
