import { ResourceList, ResourceMenu, ResourceRow } from "../../ResourceList";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { RefreshCwIcon, PuzzlePieceIcon } from "@/foundation/components/Icon/icons";
import {
  skillsList, skillsRemove, skillsUninstallPackage, internalReload,
} from "@/lib/agent-client";
import type { SkillInfo } from "@/lib/types";
import { ImportSkillModal } from "./ImportSkillModal";
import { UploadSkillModal } from "./UploadSkillModal";
import { listenOrgSkillsChanged } from "@/lib/org-client";
import { useAppDialog } from "../../AppDialog";
import { SkillCapabilityStatus } from "./SkillCapabilityStatus";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { CapabilityEmptyState, CapabilityError, CapabilityPage } from "../shared/CapabilityPage";
import { WorkflowCollection } from "../../workflow-skills/WorkflowSkills";
import { listenWorkflowLibrary } from "@/lib/workflow-skills";
import { builtinSkill, builtinSkillIcon, capabilityGroups, type CapabilityGroup } from "@/lib/builtin-capabilities";
import { CatalogNavigation, type CatalogGroupFilter } from "../shared/CatalogNavigation";
import { SkillArtwork, SkillDetailsDialog, SkillToggle } from "./SkillDetailsDialog";
import { isOrganizationSkill, skillCatalogKey, skillSourceLabel, updateSkillPreference } from "./skill-actions";

const skillGroup = (skill: SkillInfo): CapabilityGroup => builtinSkill(skill.name)?.group ?? "other";

interface Props {
  cwd?: string;
  pills: React.ReactNode;
  onToast?: (m: string) => void;
  onOpenSource?: (sessionId: string, cwd?: string) => void;
  onOpenMeetingMinutes?: () => void;
}

const isWorkflow = (skill: SkillInfo) => skill.name.startsWith("echo-workflow-")
  && skill.path?.split(/[\\/]/).includes("workflow-library");

function RuntimeSkillRow({
  skill,
  onOpen,
  onToggle,
  onRemove,
  onUpload,
  onManageWorkflow,
}: {
  skill: SkillInfo;
  onOpen: () => void;
  onToggle: (skill: SkillInfo, enabled: boolean) => Promise<void>;
  onRemove?: (skill: SkillInfo) => void;
  onUpload?: (skill: SkillInfo) => void;
  onManageWorkflow?: () => void;
}) {
  const [updating, setUpdating] = useState(false);
  const name = skill.displayName || skill.name;
  const icon = skill.desktopBuiltin ? builtinSkillIcon(skill.name) : undefined;
  const organizationManaged = isOrganizationSkill(skill);
  const mandatory = organizationManaged && skill.orgMandatory === true;
  const removablePath = skill.managed ? skill.path : skill.configuredPath;
  return (
    <ResourceRow className={`sk-inst-row${organizationManaged ? " sk-inst-row--organization" : ""}`}>
      <div className="sk-card-head resource-row__main">
        <SkillArtwork skill={skill} workflow={Boolean(onManageWorkflow)} />
        <div className="sk-inst-info">
          {/* 名称会换行完整显示，重复它的悬停提示只会浮在下方说明上。 */}
          <button type="button" className="sk-card-name resource-row__title capability-skill-open"
            aria-haspopup="dialog" aria-label={`查看技能 ${name} 详情`}
            onClick={event => { event.currentTarget.focus({ preventScroll: true }); onOpen(); }}>
            {name}
          </button>
          <p className="resource-description__text resource-row__description sk-card-desc">
            {skill.description || "（无描述）"}
          </p>
          <div className="sk-inst-meta resource-row__meta">
            <span>{onManageWorkflow ? "工作区可复用流程" : icon ? capabilityGroups[skillGroup(skill)] : skillSourceLabel(skill)}</span>
            {organizationManaged && <span>组织托管</span>}
            {mandatory && <span className="sk-inst-meta--mandatory">组织强制</span>}
            {skill.version && <span>v{skill.version}</span>}
            {skill.compatibility && <span title={skill.compatibility}>{skill.compatibility}</span>}
            {skill.capability && skill.capability.state !== "instruction_only" &&
              <SkillCapabilityStatus report={skill.capability} compact />}
          </div>
        </div>
      </div>
      <div className="resource-row__actions capability-skill-actions">
        {onManageWorkflow ?
          <button className="capability-button" type="button" onClick={onManageWorkflow}>管理流程</button>
        : <>
          <div className="capability-skill-toggle">
            <SkillToggle skill={skill} busy={updating} showStatus={false} onChange={async enabled => {
              setUpdating(true);
              try { await onToggle(skill, enabled); }
              finally { setUpdating(false); }
            }} />
          </div>
          <ResourceMenu label={`技能 ${name}`} actions={[
            ...(onUpload && skill.path && !organizationManaged && !skill.desktopBuiltin ? [{ label: `上传${name}到组织`, text: "上传到组织", onSelect: () => onUpload(skill) }] : []),
            ...(onRemove && removablePath && !organizationManaged ? [{ label: `移除技能 ${name}`, text: "移除技能", danger: true, onSelect: () => onRemove(skill) }] : []),
          ]} />
        </>}
      </div>
    </ResourceRow>
  );
}

/**
 * 技能页直接展示 EchoAgent Runtime 的技能扫描结果。
 *
 * Runtime 会自动扫描用户全局 `~/.echo-agent/skills`，并合并当前工作区、
 * 内置和插件技能。组织 Skill 也安装在该全局目录下，因此这里不再维护
 * 另一套“来源目录”或市场目录选择状态。
 */
export function SkillsTab({ pills, onToast, onOpenSource, onOpenMeetingMinutes, cwd }: Props) {
  const [search, setSearch] = useState("");
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [toggleError, setToggleError] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [uploadSkill, setUploadSkill] = useState<SkillInfo | null>(null);
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const detail = skills.find(skill => skillCatalogKey(skill) === detailKey);
  const [showWorkflows, setShowWorkflows] = useState(false);
  const [showBuiltin, setShowBuiltin] = useState<boolean | null>(null);
  const [group, setGroup] = useState<CatalogGroupFilter>("all");
  const reloadGeneration = useRef(0);
  const currentCwd = useRef(cwd);
  currentCwd.current = cwd;
  const { requestConfirmation, dialog } = useAppDialog();

  const reloadSkills = useCallback(async (silent = false) => {
    if (currentCwd.current !== cwd) return;
    const generation = ++reloadGeneration.current;
    setLoading(true);
    setError("");
    try {
      const next = await skillsList(cwd);
      if (reloadGeneration.current === generation && currentCwd.current === cwd) {
        setSkills(next);
        return true;
      }
    } catch (e) {
      if (reloadGeneration.current !== generation) return;
      const message = String(e).replace(/^Error:\s*/, "");
      setError(message);
      if (!silent) onToast?.(`加载技能失败：${message}`);
    } finally {
      if (reloadGeneration.current === generation) setLoading(false);
    }
  }, [onToast, cwd]);

  useEffect(() => {
    void reloadSkills(true);
    return () => { reloadGeneration.current += 1; };
  }, [reloadSkills]);
  useEffect(() => { setDetailKey(null); setToggleError(""); }, [cwd]);
  useEffect(() => {
    let active = true;
    let dispose: (() => void) | undefined;
    void listenWorkflowLibrary(() => { void reloadSkills(true); }).then((stop) => {
      if (active) dispose = stop;
      else stop();
    }).catch(() => {});
    return () => { active = false; dispose?.(); };
  }, [reloadSkills]);
  useEffect(() => useOrgSessionStore.subscribe((next, previous) => {
    if (next.boundaryRevision === previous.boundaryRevision) return;
    setSkills((current) => current.filter((skill) => !skill.orgManaged && skill.scope !== "server"));
    setUploadSkill(null);
    setDetailKey(null);
    setToggleError("");
    void reloadSkills(true);
  }), [reloadSkills]);
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listenOrgSkillsChanged(() => { void reloadSkills(true); }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [reloadSkills]);

  const builtinCount = skills.filter(skill => skill.scope === "bundled").length;
  const showingBuiltin = Boolean(builtinCount && (showBuiltin ?? true));
  const query = search.trim().toLowerCase();
  const groups = (Object.keys(capabilityGroups) as CapabilityGroup[]).filter(key =>
    skills.some(skill => skill.scope === "bundled" && skillGroup(skill) === key));
  const visible = useMemo(() => {
    const collection = query ? skills : skills.filter(skill => showingBuiltin === (skill.scope === "bundled")
      && (!showingBuiltin || group === "all" || skillGroup(skill) === group));
    if (!query && showingBuiltin) collection.sort((left, right) =>
      (builtinSkill(left.name)?.icon ?? Number.MAX_SAFE_INTEGER) - (builtinSkill(right.name)?.icon ?? Number.MAX_SAFE_INTEGER));
    if (!query) return collection;
    return collection.filter((skill) => (
      (skill.displayName || skill.name).toLowerCase().includes(query)
      || skill.name.toLowerCase().includes(query)
      || (skill.description ?? "").toLowerCase().includes(query)
      || skillSourceLabel(skill).toLowerCase().includes(query)
      || (skill.scope === "bundled" && capabilityGroups[skillGroup(skill)].includes(query))
      || skill.capability?.capabilities.some((capability) => capability.includes(query))
      || skill.capability?.manifest?.requirements.connectors.some((connector) => (
        connector.id.includes(query) || (connector.label ?? "").toLowerCase().includes(query)
      ))
    ));
  }, [query, skills, showingBuiltin, group]);

  const refreshAndReload = useCallback(async () => {
    if (currentCwd.current !== cwd) return;
    setLoading(true);
    setToggleError("");
    try {
      await internalReload("skills");
      if (await reloadSkills()) onToast?.("技能已更新");
    } catch (error) {
      if (currentCwd.current === cwd) {
        setError(String(error).replace(/^Error:\s*/, ""));
        setLoading(false);
      }
    }
  }, [cwd, onToast, reloadSkills]);

  const toggleSkill = useCallback(async (skill: SkillInfo, enabled: boolean) => {
    if (currentCwd.current !== cwd) return;
    await updateSkillPreference(skill, enabled, cwd);
    await reloadSkills();
  }, [cwd, reloadSkills]);

  const handleToggle = useCallback(async (skill: SkillInfo, enabled: boolean) => {
    setToggleError("");
    try {
      await toggleSkill(skill, enabled);
    } catch (e) {
      const message = String(e).replace(/^Error:\s*/, "");
      if (currentCwd.current === cwd) {
        await reloadSkills(true);
        if (currentCwd.current === cwd) setToggleError(message);
      }
      onToast?.(`切换失败：${message}`);
    }
  }, [onToast, toggleSkill, cwd, reloadSkills]);

  const handleRemove = useCallback((skill: SkillInfo) => {
    const removablePath = skill.managed ? skill.path : skill.configuredPath;
    if (!removablePath) {
      onToast?.("该技能由项目、内置包或插件管理，请在对应来源中修改");
      return;
    }
    const action = skill.managed ? "卸载" : "从配置中移除";
    const shared = !skill.managed
      ? skills.filter((candidate) => candidate.configuredPath === removablePath).length
      : 1;
    requestConfirmation({
      title: `${action}技能“${skill.displayName || skill.name}”？`,
      description: shared > 1
        ? `该路径共提供 ${shared} 个技能，移除后它们都将不再加载。`
        : skill.managed
          ? "技能包将从本机卸载，之后可以重新安装。"
          : "该路径将从技能配置中移除，原文件不会被删除。",
      confirmLabel: action,
      danger: true,
      action: async () => {
        if (skill.managed) await skillsUninstallPackage(removablePath);
        else await skillsRemove(removablePath, cwd);
        await reloadSkills();
      },
    });
  }, [skills, onToast, reloadSkills, requestConfirmation, cwd]);

  return (
    <div className="capability-tab">
      {pills && <header className="um-topbar"><div className="um-topbar-left">{pills}</div></header>}
      <CapabilityPage title={showWorkflows ? "可复用技能" : builtinCount ? "技能" : "已安装技能"} hideHeading={!showWorkflows} className="capability-page--skills"
        search={showWorkflows ? undefined : { value: search, onChange: setSearch, label: builtinCount ? "搜索技能" : "搜索已安装技能", placeholder: builtinCount ? "搜索技能名称、描述" : "搜索技能…" }}
        leadingActions={cwd && !showWorkflows && <button type="button" className="capability-button" onClick={() => setShowWorkflows(true)}>
          <ExternalLink size={16} aria-hidden="true" /><span>可复用技能</span>
        </button>}
        actions={showWorkflows ? (cwd && <button type="button" className="capability-button" onClick={() => setShowWorkflows(false)}>
          {builtinCount ? "返回技能目录" : "返回已安装技能"}
        </button>) : <>
          <button type="button" className="capability-button capability-toolbar-refresh" onClick={() => void refreshAndReload()}
            disabled={loading} aria-label="刷新技能" title="重新扫描全局和当前工作区技能">
            <RefreshCwIcon size="sm" /><span>刷新</span>
          </button>
          <button type="button" className="capability-button capability-button--primary" onClick={() => setImportOpen(true)}>
            <span>添加技能</span>
          </button>
        </>}
        summary={showWorkflows ? undefined : loading && skills.length === 0 ? "正在读取技能…" : error && skills.length === 0 ? "技能列表未加载" : undefined}>

        {showWorkflows && cwd ? <WorkflowCollection key={cwd} cwd={cwd} onToast={onToast} onOpenSource={onOpenSource} /> : <>
        {builtinCount > 0 && !query && <CatalogNavigation
          personalLabel="我的技能" personalCount={skills.length - builtinCount}
          showingBuiltin={showingBuiltin} onCollection={setShowBuiltin} groups={groups} group={group} onGroup={setGroup} />}
        {error && (
          <CapabilityError onRetry={() => void refreshAndReload()} retrying={loading}>
            技能列表加载失败：{error}{skills.length > 0 ? "。下方保留上次加载的结果。" : ""}
          </CapabilityError>
        )}
        {toggleError && <p className="capability-skill-error" role="alert">更新技能状态失败：{toggleError}</p>}

        {loading && skills.length === 0 ? (
          <div className="capability-loading" role="status">正在读取已安装技能…</div>
        ) : error && skills.length === 0 ? null : skills.length === 0 ? (
          <CapabilityEmptyState icon={<PuzzlePieceIcon size="lg" />} title="还没有已安装的技能"
            description="支持本地文件，也可从组织页面安装共享技能" />
        ) : visible.length === 0 ? (
          <CapabilityEmptyState icon={<PuzzlePieceIcon size="lg" />}
            title={search.trim() ? `没有找到与「${search}」匹配的技能` : showingBuiltin ? "该领域暂无内置技能" : "还没有添加其他技能"}
            onClear={search.trim() ? () => setSearch("") : undefined} />
        ) : <>
          <ResourceList hideViewSwitch layout="compact" defaultView="cards"
            toolbarStart={query ? <span className="resource-collection__count">{visible.length} 个搜索结果</span> : undefined}
            className={`sk-inst-list${showingBuiltin ? " capability-catalog-results capability-catalog-results--skills" : ""}`}
            aria-label={query ? "技能搜索结果" : showingBuiltin ? "内置技能目录" : "已安装技能"}>
            {visible.map((skill) => (
              <RuntimeSkillRow key={skillCatalogKey(skill)} skill={skill} onOpen={() => setDetailKey(skillCatalogKey(skill))}
                onToggle={handleToggle} onRemove={handleRemove} onUpload={setUploadSkill}
                onManageWorkflow={cwd && isWorkflow(skill) ? () => setShowWorkflows(true) : undefined} />
            ))}
          </ResourceList>
          {!query && <p className="capability-notice">缺少依赖或授权时，可在技能详情中查看处理方式。</p>}
        </>}
        </>}
      </CapabilityPage>

      {importOpen && (
        <ImportSkillModal onClose={() => setImportOpen(false)} onToast={onToast}
          onInstalled={async () => { setSearch(""); setShowBuiltin(false); await reloadSkills(); }} />
      )}
      {uploadSkill && (
        <UploadSkillModal skill={uploadSkill} onClose={() => setUploadSkill(null)} onToast={onToast} />
      )}
      {detail && <SkillDetailsDialog key={detailKey} title={detail.displayName || detail.name} skill={detail} cwd={cwd}
        workflow={Boolean(cwd && isWorkflow(detail))} onClose={() => setDetailKey(null)}
        onOpenMeetingMinutes={onOpenMeetingMinutes}
        onToggle={cwd && isWorkflow(detail) ? undefined : toggleSkill} />}
      {dialog}
    </div>
  );
}
