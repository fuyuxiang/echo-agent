import { ResourceList, ResourceMenu, ResourceRow } from "./ResourceList";
import { TemplateCard } from "./TemplateCard";
import { ExpertAvatar, EXPERT_AVATAR_PRESETS } from "./experts-panel/experts/ExpertAvatar";
/** Expert management uses shared resource rows; creation uses shared template choices.
 * Profile, configuration and creation workflows remain feature-owned.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, ChevronDown, Copy, MessageCircle } from "lucide-react";
import {
  AssistantIcon,
  RefreshCwIcon,
  SparklesIcon,
  FileTextIcon,
  GlobeIcon,
  BriefcaseIcon,
  ChevronRightIcon,
  DeleteIcon,
  EditToolIcon,
  XCloseIcon,
  PuzzlePieceIcon,
} from "@/foundation/components/Icon/icons";
import {
  agentsDelete,
  agentsList,
  agentsSave,
  agentsUpdate,
  agentsTemplate,
  setBuiltinInstalled,
} from "@/lib/agent-client";
import type { AgentEntry } from "@/lib/types";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useUnsavedClose } from "@/lib/use-unsaved-close";
import { useAppDialog } from "./AppDialog";
import { ExpertCapabilitiesEditor } from "./experts-panel/experts/ExpertCapabilitiesEditor";
import type { ExpertSettings } from "@/lib/expert-definition";
import { configureExpertDefinition, mergeExpertDefinition } from "@/lib/expert-definition";
import { CapabilityEmptyState, CapabilityError, CapabilityPage } from "./experts-panel/shared/CapabilityPage";
import { builtinExpert, builtinExpertAvatar, builtinSkill, builtinSkillIcon, capabilityGroups, type CapabilityGroup } from "@/lib/builtin-capabilities";
import { CatalogNavigation, type CatalogGroupFilter } from "./experts-panel/shared/CatalogNavigation";
import { LinkedSkillDetailsDialog } from "./experts-panel/skills/SkillDetailsDialog";
import { Button, IconButton } from "./Button";
import { ManagementAction } from "./PageToolbar";

const expertGroup = (agent: AgentEntry): CapabilityGroup => builtinExpert(agent.name)?.group ?? "other";
const canUseExpert = (agent: AgentEntry) => !agent.builtinStatus || agent.builtinStatus === "installed";

const MODEL_TAGS: { key: string; label: string; desc: string }[] = [
  { key: "default", label: "默认", desc: "通用对话模型，平衡速度与质量" },
  { key: "multimodal", label: "多模态", desc: "支持图片/文档等输入" },
  { key: "reasoning", label: "推理", desc: "深度推理，适合复杂任务" },
];

const ASSISTANT_TEMPLATES = [
  {
    id: "doc-writer",
    name: "文档助手",
    description: "帮助撰写和优化各类文档",
    icon: FileTextIcon,
    color: "var(--echo-status-info)",
    systemPrompt: "你是一名技术文档工程师，擅长撰写清晰、结构化的文档。请根据用户需求生成易于理解的说明、教程或 API 文档。",
    defaultAvatar: 2,
    defaultTags: ["default"],
    category: "文档",
  },
  {
    id: "web-researcher",
    name: "网络研究员",
    description: "搜索和分析网络信息",
    icon: GlobeIcon,
    color: "var(--echo-status-warning)",
    systemPrompt: "你是一名网络研究员，擅长从多个来源收集、交叉验证信息，并给出带引用的结构化总结。",
    defaultAvatar: 17,
    defaultTags: ["default", "multimodal"],
    category: "研究",
  },
  {
    id: "business-analyst",
    name: "业务分析师",
    description: "数据分析和业务洞察",
    icon: BriefcaseIcon,
    color: "var(--echo-status-purple)",
    systemPrompt: "你是一名业务分析师，擅长把数据转化为可执行的洞察。请关注关键指标、趋势和风险，给出明确的行动建议。",
    defaultAvatar: 8,
    defaultTags: ["reasoning"],
    category: "分析",
  },
];

interface AssistantsPanelProps {
  cwd?: string;
  onUseAssistant?: (agent: AgentEntry, quickPrompt?: string) => void;
  onToast?: (message: string) => void;
  onPlaceholder?: (label: string) => void;
  embedded?: boolean;
  createExpertRequested?: boolean;
  onCreateExpertRequestHandled?: () => void;
}

const blankExpertDraft = (): EditorDraft => ({
  id: "", path: "", name: "", description: "",
  systemPrompt: "", avatar: 1, modelTags: ["default"], isNew: true,
});

export function AssistantsPanel({ cwd, onUseAssistant, onToast, embedded = false, createExpertRequested, onCreateExpertRequestHandled }: AssistantsPanelProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [userAssistants, setUserAssistants] = useState<AgentEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<EditorDraft | null>(null);
  const [profile, setProfile] = useState<{ path: string; invoker: HTMLButtonElement } | null>(null);
  const profileAgent = userAssistants.find(agent => agent.path === profile?.path);
  const [installing, setInstalling] = useState<string | null>(null);
  const [installError, setInstallError] = useState<{ path: string; message: string }>();
  const [showBuiltin, setShowBuiltin] = useState<boolean | null>(null);
  const [group, setGroup] = useState<CatalogGroupFilter>("all");
  const { requestConfirmation, dialog } = useAppDialog();
  const reloadGeneration = useRef(0);
  const createExpertButton = useRef<HTMLButtonElement>(null);
  const editorReturnFocus = useRef<HTMLButtonElement | null>(null);

  const reload = useCallback(async () => {
    const generation = ++reloadGeneration.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await agentsList(cwd, true);
      if (reloadGeneration.current === generation) setUserAssistants(next);
    } catch (e) {
      if (reloadGeneration.current !== generation) return;
      const message = String(e).replace(/^Error:\s*/, "");
      setLoadError(message);
      onToast?.(`加载专家失败：${message}`);
    } finally {
      if (reloadGeneration.current === generation) setLoading(false);
    }
  }, [cwd, onToast]);

  useEffect(() => {
    void reload();
    return () => {
      reloadGeneration.current += 1;
    };
  }, [reload]);

  useEffect(() => {
    if (!createExpertRequested) return;
    setProfile(null);
    editorReturnFocus.current = null;
    setSearchQuery("");
    setShowBuiltin(false);
    setEditing(blankExpertDraft());
    onCreateExpertRequestHandled?.();
  }, [createExpertRequested, onCreateExpertRequestHandled]);

  const openFromTemplate = useCallback((tpl: (typeof ASSISTANT_TEMPLATES)[number]) => {
    setEditing({
      id: "", path: "", name: tpl.name, description: tpl.description,
      systemPrompt: tpl.systemPrompt, avatar: tpl.defaultAvatar,
      modelTags: [...tpl.defaultTags], isNew: true,
    });
  }, []);

  const openFromHireExpert = useCallback((expert: AgentEntry) => {
    setEditing({
      id: "", path: "", name: `${expert.name}（副本）`,
      description: expert.description ?? "",
      systemPrompt: extractBody(expert.raw),
      avatar: expert.avatar ?? Math.floor((hashStr(expert.name) % 20) + 1),
      modelTags: expert.modelTags ? [...expert.modelTags] : ["default"],
      isNew: true,
      originalRaw: expert.raw,
      scope: expert.scope,
    });
  }, []);

  const openEdit = useCallback((a: AgentEntry) => {
    setEditing({
      id: a.name, path: a.path, name: a.name,
      description: a.description ?? "",
      systemPrompt: extractBody(a.raw),
      avatar: a.avatar, modelTags: a.modelTags ? [...a.modelTags] : [],
      isNew: false,
      originalRaw: a.raw,
      scope: a.scope,
    });
  }, []);

  const closeEditor = useCallback(() => {
    editorReturnFocus.current = null;
    setEditing(null);
  }, []);

  const handleSave = useCallback(async (draft: EditorDraft) => {
    if (!draft.name.trim()) { onToast?.("名称不能为空"); return; }
    try {
      if (userAssistants.some(agent => agent.scope !== "bundled" && agent.path !== draft.path
        && agent.name.trim().toLocaleLowerCase() === draft.name.trim().toLocaleLowerCase())) {
        throw new Error("已有同名专家，请使用其他名称；原配置不会被覆盖");
      }
      const generated = await agentsTemplate(draft.name, draft.description, draft.systemPrompt, draft.avatar, draft.modelTags.length > 0 ? draft.modelTags : undefined);
      let raw = draft.originalRaw ? await mergeExpertDefinition(draft.originalRaw, generated) : generated;
      if (draft.capabilities) raw = await configureExpertDefinition(raw, draft.capabilities);
      if (draft.isNew) await agentsSave(draft.name, raw);
      else await agentsUpdate(draft.path, draft.originalRaw ?? "", raw);
      closeEditor();
      setSearchQuery("");
      setShowBuiltin(false);
      await reload();
    } catch (e) {
      onToast?.(`保存失败：${String(e).replace(/^Error:\s*/, "")}`);
    }
  }, [closeEditor, onToast, reload, userAssistants]);

  const handleDelete = useCallback((agent: AgentEntry, returnFocus?: HTMLButtonElement) => {
    requestConfirmation({
      title: `删除专家“${agent.name}”？`,
      description: "该专家的本地配置将被删除，此操作无法撤销。",
      confirmLabel: "删除专家",
      danger: true,
      returnFocus,
      action: async () => {
        await agentsDelete(agent.path);
        setUserAssistants((current) => current.filter((entry) => entry.path !== agent.path));
        await reload();
        setProfile((current) => current?.path === agent.path ? null : current);
      },
    });
  }, [reload, requestConfirmation]);

  const installExpert = async (agent: AgentEntry) => {
    setInstalling(agent.path);
    setInstallError(undefined);
    try {
      await setBuiltinInstalled("expert", agent.name, true);
    } catch (error) {
      setInstallError({ path: agent.path, message: String(error).replace(/^Error:\s*/, "") });
    } finally {
      await reload();
      setInstalling(null);
    }
  };

  const uninstallExpert = (agent: AgentEntry, returnFocus?: HTMLButtonElement) => {
    requestConfirmation({
      title: `卸载专家“${agent.name}”？`,
      description: "卸载后可在内置目录重新安装。已安装的关联技能仍可单独使用。",
      confirmLabel: "卸载",
      danger: true,
      returnFocus,
      action: async () => {
        try { await setBuiltinInstalled("expert", agent.name, false); }
        finally { await reload(); }
      },
    });
  };

  const query = searchQuery.trim().toLowerCase();
  const builtinExperts = userAssistants.filter(agent => agent.scope === "bundled").sort((left, right) =>
    (builtinExpert(left.name)?.icon ?? Number.MAX_SAFE_INTEGER) - (builtinExpert(right.name)?.icon ?? Number.MAX_SAFE_INTEGER));
  const personalExperts = userAssistants.filter(agent => agent.scope !== "bundled"
    || agent.builtinStatus === "installed" || agent.builtinStatus === "unavailable");
  const showingBuiltin = showBuiltin ?? builtinExperts.length > 0;
  const groups = (Object.keys(capabilityGroups) as CapabilityGroup[]).filter(key =>
    builtinExperts.some(agent => expertGroup(agent) === key));
  const filteredTemplates = ASSISTANT_TEMPLATES.filter((t) =>
    t.name.toLowerCase().includes(query) ||
    t.description.toLowerCase().includes(query));
  const filteredAssistants = (query ? [...builtinExperts, ...userAssistants.filter(agent => agent.scope !== "bundled")]
    : showingBuiltin ? builtinExperts : personalExperts).filter(agent => {
    if (!query) return !showingBuiltin || group === "all" || expertGroup(agent) === group;
    return [agent.name, agent.description, ...(agent.scope === "bundled" ? [
      capabilityGroups[expertGroup(agent)],
      ...(agent.skills?.map(name => builtinSkill(name)?.title ?? name) ?? []),
    ] : [])].some(value => value?.toLowerCase().includes(query));
  });

  return (
    <>
    <CapabilityPage title={builtinExperts.length ? "专家" : "我的专家"} hideHeading className={embedded ? "capability-page--experts capability-page--embedded" : "capability-page--experts"}
      search={{ value: searchQuery, onChange: setSearchQuery, label: "搜索专家", placeholder: "搜索专家名称、描述" }}
      actions={<>
        <button type="button" className="capability-button capability-toolbar-refresh" disabled={loading} onClick={() => void reload()} aria-label="刷新专家" title="刷新专家">
          <RefreshCwIcon size="sm" /><span>刷新</span>
        </button>
        <ManagementAction add ref={createExpertButton} onClick={() => setEditing(blankExpertDraft())}>创建专家</ManagementAction>
      </>}
      summary={loading && userAssistants.length === 0 ? "正在读取专家…" : loadError && userAssistants.length === 0 ? "专家列表未加载" : undefined}>
      <div className="colleagues-panel colleagues-panel--dashboard">
        {builtinExperts.length > 0 && !query && <CatalogNavigation
          personalLabel="我的专家" personalCount={personalExperts.length}
          showingBuiltin={showingBuiltin} onCollection={setShowBuiltin} groups={groups} group={group} onGroup={setGroup} />}
        <div className="colleagues-panel-section">
          {/* My Assistants Cards */}
          {loading && filteredAssistants.length === 0 && (
            <div className="capability-loading" role="status">加载中…</div>
          )}
          {loadError && (
            <CapabilityError onRetry={() => void reload()} retrying={loading}>专家列表加载失败：{loadError}{userAssistants.length > 0 ? "。下方保留上次加载的结果。" : ""}</CapabilityError>
          )}
          {!loading && !loadError && !showingBuiltin && !searchQuery.trim() && personalExperts.length === 0 && (
            <CapabilityEmptyState icon={<AssistantIcon size="lg" />} title="创建你的第一个专家，或选择下方模板开始" />
          )}
          {!loading && !loadError && searchQuery.trim() && filteredAssistants.length === 0 && (
            <CapabilityEmptyState icon={<AssistantIcon size="lg" />} title={`没有找到与「${searchQuery}」匹配的专家`} onClear={() => setSearchQuery("")} />
          )}
          {!loading && !loadError && showingBuiltin && !query && filteredAssistants.length === 0 && (
            <CapabilityEmptyState icon={<AssistantIcon size="lg" />} title="该领域暂无内置专家" />
          )}

          {filteredAssistants.length > 0 && (
            <ResourceList hideViewSwitch layout="compact" defaultView="cards" className={`capability-expert-results${showingBuiltin ? " capability-catalog-results capability-catalog-results--experts" : ""}`}
              toolbarStart={query ? <span className="resource-collection__count">{filteredAssistants.length} 个搜索结果</span> : undefined}
              aria-label={query ? "专家搜索结果" : showingBuiltin ? "内置专家目录" : "我的专家"}>
              {filteredAssistants.map((agent) => {
                const bundled = agent.scope === "bundled";
                return <ResourceRow key={agent.path}>
                  <button type="button" className="colleague-card-profile-main resource-row__main"
                    onClick={event => { setInstallError(undefined); setProfile({ path: agent.path, invoker: event.currentTarget }); }}
                    aria-haspopup="dialog" aria-label={`查看专家 ${agent.name} 详情`}>
                    <ExpertAvatar index={agent.avatar} name={agent.name} size={48}
                      image={bundled ? builtinExpertAvatar(agent.name) : undefined} />
                    <span className="resource-row__body">
                      <span className="resource-row__title">{agent.name}</span>
                      <span className="resource-row__description resource-clamp">{agent.description || "（无描述）"}</span>
                      <span className="resource-row__meta">
                        {query && <span className="resource-tag">{bundled ? "内置专家" : agent.scope === "project" ? "项目专家" : "我的专家"}</span>}
                        {bundled ? capabilityGroups[expertGroup(agent)]
                          : agent.modelTags?.map((t) => MODEL_TAGS.find(m => m.key === t)?.label ?? t).join(" · ") || "通用专家"}
                      </span>
                    </span>
                  </button>
                  <div className="resource-row__actions">
                    {agent.builtinStatus === "notInstalled" && <Button size="compact" aria-label={`安装专家 ${agent.name}`}
                      title={agent.skills?.length ? "同时安装关联的内置技能" : undefined}
                      disabled={installing !== null} loading={installing === agent.path} onClick={() => void installExpert(agent)}>安装</Button>}
                    {agent.builtinStatus === "unavailable" || (showingBuiltin && agent.builtinStatus === "installed") ?
                      <span className="resource-switch-status">{agent.builtinStatus === "unavailable" ? "当前工作区不可用" : "已安装"}</span> : null}
                    {canUseExpert(agent) && <IconButton className="capability-expert-chat" label={`与${agent.name}对话`} title="开始对话" onClick={() => onUseAssistant?.(agent)}>
                      <MessageCircle size={20} aria-hidden="true" />
                    </IconButton>}
                    {agent.builtinStatus !== "notInstalled" && <ResourceMenu label={`专家 ${agent.name}`} actions={bundled ? [
                      ...(canUseExpert(agent) ? [{ label: `复制专家 ${agent.name}`, text: "创建副本", onSelect: () => openFromHireExpert(agent) }] : []),
                      ...(agent.builtinStatus ? [{ label: `卸载专家 ${agent.name}`, text: "卸载", danger: true, onSelect: () => uninstallExpert(agent) }] : []),
                    ] : [
                      { label: `编辑专家 ${agent.name}`, text: "编辑专家", onSelect: () => openEdit(agent) },
                      { label: `删除专家 ${agent.name}`, text: "删除专家", danger: true, onSelect: () => handleDelete(agent) },
                    ]} />}
                  </div>
                  {!profile && installError?.path === agent.path &&
                    <p className="capability-skill-error" role="alert">安装专家失败：{installError.message}</p>}
                </ResourceRow>;
              })}
            </ResourceList>
          )}
        </div>

        {/* Recommended Templates */}
        {!showingBuiltin && !query && filteredTemplates.length > 0 && <div className="colleagues-panel-section">
          <div className="colleagues-panel-section-header">
            <h3 className="colleagues-panel-section-subtitle">
              <SparklesIcon size="sm" />
              <span>推荐模板</span>
            </h3>
          </div>
          <div className="template-grid">
            {filteredTemplates.map((tpl) => (
              <TemplateCard key={tpl.id} icon={<tpl.icon size="md" />} title={tpl.name}
                description={tpl.description} category={tpl.category}
                metadata={tpl.defaultTags.map(t => <span key={t} className="resource-tag">
                  {MODEL_TAGS.find(m => m.key === t)?.label ?? t}
                </span>)}
                onSelect={() => openFromTemplate(tpl)} />
            ))}
          </div>
        </div>}

        {/* Hire from Expert */}
        {!showingBuiltin && !query && personalExperts.length > 0 && (
          <div className="colleagues-panel-section">
            <div className="colleagues-panel-section-header">
              <h3 className="colleagues-panel-section-subtitle">
                <AssistantIcon size="sm" />
                <span>从已有专家创建</span>
              </h3>
            </div>
            <p className="colleagues-panel-hire-hint">
              选一个现有专家作为模板，可改名/换头像后另存为新专家。
            </p>
            <div className="colleagues-panel-hire-list">
            {personalExperts.filter(canUseExpert).slice(0, 8).map((expert) => (
                <button
                  key={expert.path}
                  className="colleagues-panel-hire-item"
                  onClick={() => openFromHireExpert(expert)}
                  title={`基于「${expert.name}」创建新专家`}
                >
                  <ExpertAvatar index={expert.avatar} name={expert.name} size={32}
                    image={expert.desktopBuiltin ? builtinExpertAvatar(expert.name) : undefined} />
                  <span>{expert.name}</span>
                  <ChevronRightIcon size="sm" />
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </CapabilityPage>

      {profile && profileAgent && (
        <ExpertDetailsDialog
          agent={profileAgent}
          cwd={cwd}
          invoker={profile.invoker}
          fallbackFocus={() => createExpertButton.current}
          onClose={() => setProfile(null)}
          installing={installing === profileAgent.path}
          installError={installError?.path === profileAgent.path ? installError.message : undefined}
          onInstall={profileAgent.builtinStatus === "notInstalled" ? () => void installExpert(profileAgent) : undefined}
          onChat={onUseAssistant && canUseExpert(profileAgent) ? (quickPrompt => {
            if (quickPrompt) onUseAssistant(profileAgent, quickPrompt);
            else onUseAssistant(profileAgent);
            setProfile(null);
          }) : undefined}
          onEdit={canUseExpert(profileAgent) ? () => {
            editorReturnFocus.current = profile.invoker;
            if (profileAgent.scope === "bundled") openFromHireExpert(profileAgent);
            else openEdit(profileAgent);
            setProfile(null);
          } : undefined}
          onDelete={profileAgent.scope === "bundled" ? undefined : invoker => handleDelete(profileAgent, invoker)}
          onUninstall={profileAgent.builtinStatus && profileAgent.builtinStatus !== "notInstalled"
            ? invoker => uninstallExpert(profileAgent, invoker) : undefined}
        />
      )}
      {editing && (
        <CreateColleagueDialog
          draft={editing}
          cwd={cwd}
          existingAgents={userAssistants.filter(canUseExpert)}
          returnFocus={editorReturnFocus.current}
          onCancel={closeEditor}
          onSave={handleSave}
          onHireExpert={openFromHireExpert}
        />
      )}
      {dialog}
    </>
  );
}

function ExpertDetailsDialog({
  agent, cwd, invoker, fallbackFocus, onClose, onChat, onEdit, onDelete, onInstall, onUninstall, installing, installError,
}: {
  agent: AgentEntry;
  cwd?: string;
  invoker: HTMLButtonElement;
  fallbackFocus: () => HTMLElement | null;
  onClose: () => void;
  onChat?: (quickPrompt?: string) => void;
  onEdit?: () => void;
  onDelete?: (invoker: HTMLButtonElement) => void;
  onInstall?: () => void;
  onUninstall?: (invoker: HTMLButtonElement) => void;
  installing: boolean;
  installError?: string;
}) {
  const bundled = agent.scope === "bundled";
  const guide = bundled ? builtinExpert(agent.name) : undefined;
  const [skillReference, setSkillReference] = useState<string | null>(null);
  const headingId = useId();
  const dialogRef = useModalFocus<HTMLElement>(true, onClose, invoker, fallbackFocus);
  const description = guide?.overview ?? agent.description;
  const linkedSkills = Array.from(new Set(agent.skills));

  useLayoutEffect(() => {
    // The portal sits outside the app root, so the directory and its toolbar stay mounted behind it.
    const background = invoker.closest<HTMLElement>("#root");
    if (!background) return;
    const wasInert = background.hasAttribute("inert");
    background.setAttribute("inert", "");
    return () => { background.toggleAttribute("inert", wasInert); };
  }, [invoker]);

  const skills = linkedSkills.length > 0 && (
    <section className="capability-expert-section capability-expert-linked">
      <h3>关联技能</h3>
      {onInstall && <p>安装专家时会一并安装关联的内置技能。</p>}
      <ul className="capability-expert-skills">
        {linkedSkills.map(name => {
          const icon = builtinSkillIcon(name);
          return <li key={name}><button type="button" aria-haspopup="dialog"
            onClick={event => { event.currentTarget.focus(); setSkillReference(name); }}>
            {icon ? <img src={icon} alt="" width={32} height={32} /> : <PuzzlePieceIcon size="sm" aria-hidden="true" />}
            <span>{builtinSkill(name)?.title ?? name}</span><ChevronRightIcon size={12} aria-hidden="true" />
          </button></li>;
        })}
      </ul>
    </section>
  );

  return createPortal(
    <>
      <div className="modal-overlay capability-expert-overlay" onClick={event => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}>
        <section ref={dialogRef} className="capability-expert-dialog"
          role="dialog" aria-modal="true" aria-labelledby={headingId} tabIndex={-1}>
          <header className="capability-expert-hero">
            <ExpertAvatar index={agent.avatar} name={agent.name} size={64} image={bundled ? builtinExpertAvatar(agent.name) : undefined} />
            <div className="capability-expert-identity">
              <h2 id={headingId}>{agent.name}</h2>
              <div className="capability-detail-tags">
                <span className="resource-tag">{bundled ? "内置专家" : agent.scope === "user" ? "用户级" : "项目级"}</span>
                {agent.builtinStatus && <span className="resource-tag">{agent.builtinStatus === "notInstalled" ? "未安装"
                  : agent.builtinStatus === "installed" ? "已安装" : "当前工作区不可用"}</span>}
                {guide && <span className="resource-tag">{capabilityGroups[guide.group]}</span>}
                {agent.modelTags?.map(tag => <span className="resource-tag" key={tag}>{MODEL_TAGS.find(item => item.key === tag)?.label ?? tag}</span>)}
              </div>
              {description && <p>{description}</p>}
            </div>
            <IconButton className="capability-expert-close" label="关闭专家详情" title="关闭专家详情"
              data-modal-initial-focus onClick={onClose}>
              <XCloseIcon size="md" aria-hidden="true" />
            </IconButton>
          </header>

          <div className="capability-expert-body">
            {guide ? <div className="capability-expert-columns">
              <section className="capability-expert-section capability-expert-suggestions">
                <h3>试试这样问我</h3>
                <ul className="capability-expert-examples">
                  {guide.examples.map(example => <li key={example}>
                    {onChat ? <button type="button" onClick={() => onChat(example)}>
                      <span>{example}</span><ArrowRight size={16} aria-hidden="true" />
                    </button> : <span>{example}</span>}
                  </li>)}
                </ul>
              </section>
              <div className="capability-expert-aside">
                <section className="capability-expert-section">
                  <h3>擅长领域</h3>
                  <ul className="capability-detail-tags">
                    {guide.specialties.map(specialty => <li className="resource-tag" key={specialty}>{specialty}</li>)}
                  </ul>
                </section>
                {skills}
              </div>
            </div> : skills}
            <details className="capability-expert-instructions">
              <summary>专家指令<ChevronDown size={14} aria-hidden="true" /></summary>
              <pre>{extractBody(agent.raw) || "未设置专家指令"}</pre>
            </details>
            {installError && <p className="capability-skill-error" role="alert">安装专家失败：{installError}</p>}
          </div>

          <footer className="capability-expert-footer">
            {onDelete && <Button variant="danger" className="echo-button--ghost colleague-profile-btn--danger"
              onClick={event => onDelete(event.currentTarget)}>
              <DeleteIcon size="md" aria-hidden="true" />删除
            </Button>}
            {onUninstall && <Button variant="danger" className="echo-button--ghost colleague-profile-btn--danger"
              onClick={event => onUninstall(event.currentTarget)}>卸载</Button>}
            <div className="capability-expert-footer-actions">
              {onEdit && <Button onClick={onEdit}>
                {bundled ? <Copy size={18} aria-hidden="true" /> : <EditToolIcon size="md" aria-hidden="true" />}
                {bundled ? "创建副本" : "编辑"}
              </Button>}
              {onInstall && <Button variant="primary" loading={installing} onClick={onInstall}>安装</Button>}
              {onChat && <Button variant="primary" onClick={() => onChat()}>开始对话</Button>}
            </div>
          </footer>
        </section>
      </div>
      {skillReference && <LinkedSkillDetailsDialog key={skillReference} reference={skillReference} cwd={cwd} onClose={() => setSkillReference(null)} />}
    </>,
    document.body,
  );
}

// ============================================================
// Create Colleague Dialog (对齐 EchoAgent CreateColleagueDialog)
// ============================================================

interface EditorDraft {
  id: string;
  path: string;
  name: string;
  description: string;
  systemPrompt: string;
  avatar?: number;
  modelTags: string[];
  isNew: boolean;
  originalRaw?: string;
  scope?: string;
  capabilities?: ExpertSettings;
}

function CreateColleagueDialog({
  draft, cwd, existingAgents, returnFocus, onCancel, onSave, onHireExpert,
}: {
  draft: EditorDraft;
  cwd?: string;
  existingAgents: AgentEntry[];
  returnFocus?: HTMLElement | null;
  onCancel: () => void;
  onSave: (draft: EditorDraft) => void | Promise<void>;
  onHireExpert: (agent: AgentEntry) => void;
}) {
  const [d, setD] = useState<EditorDraft>(draft);
  const [tab, setTab] = useState<"create" | "hire">("create");
  useEffect(() => {
    // Hiring a template replaces the draft while this editor remains mounted.
    setD(draft);
    setTab("create");
  }, [draft]);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const { requestClose, closeDialog } = useUnsavedClose({
    dirty: JSON.stringify(d) !== JSON.stringify(draft),
    busy: saving,
    onClose: onCancel,
  });
  const cancel = () => {
    if (!savingRef.current) requestClose();
  };
  const dialogRef = useModalFocus<HTMLDivElement>(true, cancel, returnFocus);
  useEffect(() => {
    if (tab === "create") dialogRef.current?.querySelector<HTMLElement>("[data-modal-initial-focus]")?.focus();
  }, [draft, tab]);
  const set = <K extends keyof EditorDraft>(k: K, v: EditorDraft[K]) =>
    setD((prev) => ({ ...prev, [k]: v }));

  const toggleTag = (key: string) => {
    setD((prev) => ({
      ...prev,
      modelTags: prev.modelTags.includes(key)
        ? prev.modelTags.filter((t) => t !== key)
        : [...prev.modelTags, key],
    }));
  };

  const submit = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await onSave(d);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <div className="modal-overlay create-colleague-overlay" onClick={cancel}>
      <div
        ref={dialogRef}
        className="create-colleague-dialog"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={d.isNew ? "创建专家" : `编辑 ${d.name}`}
        tabIndex={-1}
      >
        <div className="create-colleague-header">
          <h3>{d.isNew ? "创建专家" : `编辑 ${d.name}`}</h3>
          <button className="create-colleague-close" onClick={cancel} aria-label="关闭" disabled={saving}>
            <XCloseIcon size="md" />
          </button>
        </div>

        {/* Tab bar (only for new) */}
        {d.isNew && existingAgents.length > 0 && (
          <div className="create-colleague-tabs">
            <button
              className={`create-colleague-tab${tab === "create" ? " create-colleague-tab--active" : ""}`}
              onClick={() => setTab("create")}
              disabled={saving}
            >
              自定义创建
            </button>
            <button
              className={`create-colleague-tab${tab === "hire" ? " create-colleague-tab--active" : ""}`}
              onClick={() => setTab("hire")}
              disabled={saving}
            >
              从专家雇佣
            </button>
          </div>
        )}

        {tab === "hire" ? (
          <div className="create-colleague-hire-body">
            <p className="create-colleague-hire-desc">选择一个已有专家作为模板</p>
            <div className="create-colleague-hire-grid">
              {existingAgents.map((agent) => (
                <button
                  key={agent.path}
                  className="create-colleague-hire-card"
                  disabled={saving}
                  onClick={() => { onHireExpert(agent); }}
                >
                  <ExpertAvatar index={agent.avatar} name={agent.name} size={40} />
                  <div className="create-colleague-hire-card-info">
                    <span className="create-colleague-hire-card-name">{agent.name}</span>
                    <span className="create-colleague-hire-card-desc">{agent.description ?? "（无描述）"}</span>
                  </div>
                  <ChevronRightIcon size="sm" />
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="create-colleague-body">
            {/* Avatar picker */}
            <div className="create-colleague-field">
              <label className="create-colleague-label">头像</label>
              <div className="create-colleague-avatar-picker">
                <ExpertAvatar index={d.avatar} name={d.name || "?"} size={56} />
                <div className="create-colleague-avatar-grid">
                  {EXPERT_AVATAR_PRESETS.map((preset, i) => (
                    <button
                      key={i}
                      type="button"
                      className={`create-colleague-avatar-item${d.avatar === i + 1 ? " create-colleague-avatar-item--selected" : ""}`}
                      style={{ background: preset.bg }}
                      aria-label={`选择头像 ${i + 1}`}
                      aria-pressed={d.avatar === i + 1}
                      disabled={saving}
                      onClick={() => set("avatar", i + 1)}
                    >
                      {(d.name || "?").charAt(0).toUpperCase()}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Name */}
            <div className="create-colleague-field">
              <label className="create-colleague-label">名称 *</label>
              <input
                type="text"
                className="create-colleague-input"
                aria-label="专家名称"
                value={d.name}
                disabled={saving}
                onChange={(e) => set("name", e.target.value)}
                placeholder="例如：代码审查专家"
                data-modal-initial-focus
              />
            </div>

            {/* Description */}
            <div className="create-colleague-field">
              <label className="create-colleague-label">描述</label>
              <input
                type="text"
                className="create-colleague-input"
                aria-label="专家描述"
                value={d.description}
                disabled={saving}
                onChange={(e) => set("description", e.target.value)}
                placeholder="一句话描述专家的职责"
              />
            </div>

            {/* Model tags */}
            <details className="create-colleague-field">
              <summary>卡片展示标签（不影响实际模型）</summary>
              <div className="create-colleague-tags">
                {MODEL_TAGS.map((tag) => (
                  <button
                    key={tag.key}
                    type="button"
                    className={`create-colleague-tag${d.modelTags.includes(tag.key) ? " create-colleague-tag--on" : ""}`}
                    onClick={() => toggleTag(tag.key)}
                    title={tag.desc}
                    aria-pressed={d.modelTags.includes(tag.key)}
                    disabled={saving}
                  >
                    {tag.label}
                  </button>
                ))}
              </div>
            </details>

            <div className="create-colleague-field">
              <ExpertCapabilitiesEditor key={d.originalRaw ?? "new"} cwd={d.scope === "project" && d.path.replaceAll("\\", "/").includes("/.echo-agent/agents/") ? d.path.slice(0, d.path.replaceAll("\\", "/").indexOf("/.echo-agent/agents/")) : cwd} raw={d.originalRaw} disabled={saving} onChange={value => set("capabilities", value)} />
            </div>

            {/* System Prompt */}
            <div className="create-colleague-field">
              <label className="create-colleague-label">专家指令</label>
              <textarea
                className="create-colleague-textarea"
                aria-label="专家指令"
                value={d.systemPrompt}
                disabled={saving}
                onChange={(e) => set("systemPrompt", e.target.value)}
                rows={6}
                placeholder="定义专家的角色、语气、行为约束…"
              />
            </div>
          </div>
        )}

        <div className="create-colleague-footer">
          <button className="btn btn--ghost" onClick={cancel} disabled={saving}>取消</button>
          {tab === "create" && (
            <button
              className="btn btn--primary"
              onClick={() => void submit()}
              disabled={saving || !d.name.trim() || !d.systemPrompt.trim()}
            >
              {saving ? "保存中…" : d.isNew ? "创建" : "保存"}
            </button>
          )}
        </div>
      </div>
      {closeDialog}
    </div>
  );
}

// ============================================================
// Helpers
// ============================================================

function extractBody(raw: string): string {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith("---")) return raw;
  const afterOpen = trimmed.indexOf("\n");
  if (afterOpen === -1) return raw;
  const end = trimmed.indexOf("\n---", afterOpen);
  if (end === -1) return raw;
  return trimmed.slice(end + 4).trim();
}

function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}
