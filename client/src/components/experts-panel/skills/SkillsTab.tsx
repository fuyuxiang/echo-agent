import { Button as MaiaButton } from "@/components/ui/button";
import { ResourceList, ResourceRow } from "../../ResourceList";
import { InlineButton, Button } from "../../Button";
import { ManagementAction } from "../../PageToolbar";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LockKeyhole, Plus } from "lucide-react";
import { RefreshCwIcon, PuzzlePieceIcon } from "@/foundation/components/Icon/icons";
import {
  skillsList, skillsRemove, skillsUninstallPackage, internalReload, setBuiltinInstalled,
} from "@/lib/agent-client";
import type { SkillInfo } from "@/lib/types";
import { ImportSkillModal } from "./ImportSkillModal";
import { UploadSkillModal } from "./UploadSkillModal";
import { listenOrgSkillsChanged } from "@/lib/org-client";
import { SkillCapabilityStatus } from "./SkillCapabilityStatus";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { CapabilityEmptyState, CapabilityError, CapabilityPage } from "../shared/CapabilityPage";
import { listenExtractedSkillSaved } from "@/lib/skill-extraction";
import { useElementSize } from "@/lib/use-element-size";
import { builtinSkill, builtinSkillIcon, capabilityGroups, type CapabilityGroup } from "@/lib/builtin-capabilities";
import { CatalogNavigation, type CatalogGroupFilter } from "../shared/CatalogNavigation";
import { SkillDetailsDialog, SkillToggle } from "./SkillDetailsDialog";
import { SkillArtwork } from "./SkillArtwork";
import { isOrganizationSkill, skillCatalogKey, skillSourceLabel, updateSkillPreference } from "./skill-actions";

const skillGroup = (skill: SkillInfo): CapabilityGroup => builtinSkill(skill.name)?.group ?? "other";
const PERSONAL_SKILL_PAGE_ROWS = 3;

interface Props {
  cwd?: string;
  pills: React.ReactNode;
  onToast?: (m: string) => void;
  onOpenMeetingMinutes?: () => void;
}

function RuntimeSkillRow({
  skill,
  onOpen,
  onToggle,
  onInstall,
}: {
  skill: SkillInfo;
  onOpen: () => void;
  onToggle: (skill: SkillInfo, enabled: boolean) => Promise<void>;
  onInstall: (skill: SkillInfo) => Promise<void>;
}) {
  const [updating, setUpdating] = useState(false);
  const name = skill.displayName || skill.name;
  const icon = skill.desktopBuiltin ? builtinSkillIcon(skill.name) : undefined;
  const organizationManaged = isOrganizationSkill(skill);
  const mandatory = organizationManaged && skill.orgMandatory === true;
  const builtinStatus = skill.builtinStatus;
  // Optional organization skills are installed or uninstalled, never toggled in place.
  const showSwitch = builtinStatus !== "unavailable" && (!organizationManaged || mandatory);
  return (
    <ResourceRow className={`sk-inst-row${organizationManaged ? " sk-inst-row--organization" : ""}`}>
      <div className="sk-card-head resource-row__main">
        <SkillArtwork skill={skill} />
        <div className="sk-inst-info">
          {/* 名称会换行完整显示，重复它的悬停提示只会浮在下方说明上。 */}
          <InlineButton type="button" className="sk-card-name resource-row__title capability-skill-open"
            aria-haspopup="dialog" aria-label={`查看技能 ${name} 详情`}
            onClick={event => { event.currentTarget.focus({ preventScroll: true }); onOpen(); }}>
            {name}
          </InlineButton>
          <p className="resource-description__text resource-row__description sk-card-desc">
            {builtinStatus === "unavailable" ? <span className="capability-skill-unavailable">当前工作区不可用</span>
              : skill.description || "（无描述）"}
          </p>
          <div className="sk-inst-meta resource-row__meta">
            <span>{icon ? capabilityGroups[skillGroup(skill)] : skillSourceLabel(skill)}</span>
            {organizationManaged && <span>组织托管</span>}
            {mandatory && <span className="sk-inst-meta--mandatory">组织强制</span>}
            {skill.version && <span>v{skill.version}</span>}
            {skill.compatibility && <span title={skill.compatibility}>{skill.compatibility}</span>}
            {skill.capability && skill.capability.state !== "instruction_only" &&
              <SkillCapabilityStatus report={skill.capability} compact />}
          </div>
        </div>
      </div>
      {(builtinStatus === "notInstalled" || showSwitch) && <div className="resource-row__actions capability-skill-actions">
        {builtinStatus === "notInstalled" ?
          <Button size="compact" aria-label={`安装技能 ${name}`} loading={updating} onClick={async () => {
            setUpdating(true);
            try { await onInstall(skill); }
            finally { setUpdating(false); }
          }}>安装</Button>
        : <div className="capability-skill-toggle">
            <SkillToggle skill={skill} busy={updating} onChange={async enabled => {
              setUpdating(true);
              try { await onToggle(skill, enabled); }
              finally { setUpdating(false); }
            }} />
            {mandatory && <LockKeyhole size={15} aria-hidden="true" />}
          </div>}
      </div>}
    </ResourceRow>
  );
}

/**
 * 管理页还显示随应用分发、可按需安装的技能。
 */
export function SkillsTab({ pills, onToast, onOpenMeetingMinutes, cwd }: Props) {
  const [search, setSearch] = useState("");
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [toggleError, setToggleError] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [uploadSkill, setUploadSkill] = useState<SkillInfo | null>(null);
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const detail = skills.find(skill => skillCatalogKey(skill) === detailKey);
  const [showBuiltin, setShowBuiltin] = useState<boolean | null>(null);
  const [group, setGroup] = useState<CatalogGroupFilter>("all");
  const [extraSkillRows, setExtraSkillRows] = useState(0);
  const addSkillButton = useRef<HTMLButtonElement>(null);
  const listContainer = useRef<HTMLDivElement>(null);
  const nextSkillFocus = useRef<number | null>(null);
  const reloadGeneration = useRef(0);
  const currentCwd = useRef(cwd);
  currentCwd.current = cwd;

  const reloadSkills = useCallback(async (silent = false) => {
    if (currentCwd.current !== cwd) return;
    const generation = ++reloadGeneration.current;
    setLoading(true);
    setError("");
    try {
      const next = await skillsList(cwd, true);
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
  useEffect(() => { setDetailKey(null); setToggleError(""); setExtraSkillRows(0); }, [cwd]);
  useEffect(() => {
    let active = true;
    let dispose: (() => void) | undefined;
    void listenExtractedSkillSaved(() => { void reloadSkills(true); }).then((stop) => {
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
  const personalSkills = useMemo(() => skills.filter(skill =>
    skill.scope !== "bundled" || skill.builtinStatus === "installed" || skill.builtinStatus === "unavailable"
  ), [skills]);
  const showingBuiltin = Boolean(builtinCount && (showBuiltin ?? true));
  const query = search.trim().toLowerCase();
  const groups = (Object.keys(capabilityGroups) as CapabilityGroup[]).filter(key =>
    skills.some(skill => skill.scope === "bundled" && skillGroup(skill) === key));
  const visible = useMemo(() => {
    const collection = query ? skills : showingBuiltin
      ? skills.filter(skill => skill.scope === "bundled" && (group === "all" || skillGroup(skill) === group))
      : personalSkills;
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
  }, [query, skills, showingBuiltin, group, personalSkills]);

  const browsingPersonal = !query && !showingBuiltin;
  const listWidth = useElementSize(listContainer, "width", browsingPersonal && visible.length > 0) ?? 0;
  const personalColumns = listWidth >= 920 ? 3 : listWidth >= 620 ? 2 : 1;
  const personalSlots = (PERSONAL_SKILL_PAGE_ROWS + extraSkillRows) * personalColumns;
  const shownCount = browsingPersonal && visible.length > personalSlots ? personalSlots - 1 : visible.length;
  const remainingCount = visible.length - shownCount;

  useLayoutEffect(() => {
    const index = nextSkillFocus.current;
    if (index === null) return;
    nextSkillFocus.current = null;
    listContainer.current?.querySelectorAll<HTMLButtonElement>(".capability-skill-open")[index]?.focus({ preventScroll: true });
  }, [extraSkillRows]);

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

  const installSkill = useCallback(async (skill: SkillInfo) => {
    setToggleError("");
    try {
      await setBuiltinInstalled("skill", skill.name, true);
      await reloadSkills();
    } catch (error) {
      await reloadSkills(true);
      throw error;
    }
  }, [reloadSkills]);

  const handleRemove = async (skill: SkillInfo) => {
    if (skill.builtinStatus) {
      try { await setBuiltinInstalled("skill", skill.name, false); }
      finally { await reloadSkills(true); }
      return;
    }
    if (skill.managed && skill.path) await skillsUninstallPackage(skill.path);
    else if (skill.configuredPath) await skillsRemove(skill.configuredPath, cwd);
    await reloadSkills();
  };

  return (
    <div className="capability-tab">
      {pills && <header className="um-topbar"><div className="um-topbar-left">{pills}</div></header>}
      <CapabilityPage title={builtinCount ? "技能" : "已安装技能"} hideHeading className="capability-page--skills"
        search={{ value: search, onChange: setSearch, label: builtinCount ? "搜索技能" : "搜索已安装技能", placeholder: builtinCount ? "搜索技能名称、描述" : "搜索技能…" }}
        actions={<>
          <MaiaButton variant="secondary" type="button" className="capability-button capability-toolbar-refresh" onClick={() => void refreshAndReload()}
            disabled={loading} aria-label="刷新技能" title="重新扫描全局和当前工作区技能">
            <RefreshCwIcon size="sm" /><span>刷新</span>
          </MaiaButton>
          <ManagementAction ref={addSkillButton} add onClick={() => setImportOpen(true)}>添加技能</ManagementAction>
        </>}
        summary={loading && skills.length === 0 ? "正在读取技能…" : error && skills.length === 0 ? "技能列表未加载" : undefined}>

        {builtinCount > 0 && !query && <CatalogNavigation
          personalLabel="我的技能" personalCount={personalSkills.length}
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
          <CapabilityEmptyState centered icon={<PuzzlePieceIcon />} title="还没有已安装的技能"
            description="支持本地文件，也可从组织页面安装共享技能" />
        ) : visible.length === 0 ? (
          <CapabilityEmptyState icon={<PuzzlePieceIcon size="lg" />}
            centered={browsingPersonal && !loading && !error}
            title={search.trim() ? `没有找到与「${search}」匹配的技能` : showingBuiltin ? "该领域暂无内置技能" : "还没有已安装的技能"}
            onClear={search.trim() ? () => setSearch("") : undefined} />
        ) : (
          <div ref={listContainer}>
            <ResourceList hideViewSwitch layout="compact" defaultView="cards"
              toolbarStart={query ? <span className="resource-collection__count">{visible.length} 个搜索结果</span> : undefined}
              className={`sk-inst-list${browsingPersonal ? " sk-inst-list--personal" : showingBuiltin ? " capability-catalog-results capability-catalog-results--skills" : ""}`}
              style={browsingPersonal ? { gridTemplateColumns: `repeat(${personalColumns}, minmax(0, 1fr))` } : undefined}
              aria-label={query ? "技能搜索结果" : showingBuiltin ? "内置技能目录" : "已安装技能"}>
              {visible.slice(0, shownCount).map((skill) => (
                <RuntimeSkillRow key={skillCatalogKey(skill)} skill={skill} onOpen={() => setDetailKey(skillCatalogKey(skill))}
                  onInstall={async item => {
                    try { await installSkill(item); }
                    catch (error) { setToggleError(String(error).replace(/^Error:\s*/, "")); }
                  }}
                  onToggle={handleToggle} />
              ))}
              {remainingCount > 0 && <div role="listitem" className="sk-show-more">
                <InlineButton type="button" onClick={() => {
                  nextSkillFocus.current = shownCount;
                  setExtraSkillRows(rows => rows + PERSONAL_SKILL_PAGE_ROWS);
                }}>
                  <span className="sk-show-more__icon" aria-hidden="true"><Plus size={16} /></span>
                  <span>显示更多（剩 {remainingCount} 个）</span>
                </InlineButton>
              </div>}
            </ResourceList>
          </div>
        )}
      </CapabilityPage>

      {importOpen && (
        <ImportSkillModal onClose={() => setImportOpen(false)} onToast={onToast}
          onInstalled={async () => { setSearch(""); setShowBuiltin(false); await reloadSkills(); }} />
      )}
      {uploadSkill && (
        <UploadSkillModal skill={uploadSkill} onClose={() => setUploadSkill(null)} onToast={onToast} />
      )}
      {detail && <SkillDetailsDialog key={detailKey} title={detail.displayName || detail.name} skill={detail} cwd={cwd}
        onClose={() => setDetailKey(current => current === detailKey ? null : current)}
        fallbackFocus={() => listContainer.current?.querySelector<HTMLButtonElement>(".capability-skill-open") ?? addSkillButton.current}
        onOpenMeetingMinutes={onOpenMeetingMinutes}
        onInstall={installSkill}
        onUpload={setUploadSkill}
        onRemove={handleRemove}
        sharedPathCount={detail.configuredPath ? skills.filter(item => item.configuredPath === detail.configuredPath).length : 0}
        onToggle={toggleSkill} />}
    </div>
  );
}
