import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { PuzzlePieceIcon } from "@/foundation/components/Icon/icons";
import { setBuiltinInstalled, skillsList, skillsPreview } from "@/lib/agent-client";
import { builtinSkill, capabilityGroups } from "@/lib/builtin-capabilities";
import { SIDEBAR_MENU_ITEMS } from "@/lib/sidebar-menu";
import { useOrgSessionStore } from "@/stores/org-session-store";
import type { SkillInfo } from "@/lib/types";
import { OrganizationDetailDialog } from "../../organization/OrganizationDetailDialog";
import { Button } from "../../Button";
import { ResourceIcon } from "../../ResourceList";
import { CapabilityError } from "../shared/CapabilityPage";
import { SkillCapabilityStatus } from "./SkillCapabilityStatus";
import { SkillArtwork } from "./SkillArtwork";
import { isOrganizationSkill, skillSourceLabel, updateSkillPreference } from "./skill-actions";

export function SkillToggle({ skill, onChange, busy = false, showStatus = true }: {
  skill: SkillInfo;
  onChange?: (enabled: boolean) => void;
  busy?: boolean;
  /** Cards omit visible status text and retain the update announcement. */
  showStatus?: boolean;
}) {
  const organization = isOrganizationSkill(skill);
  const mandatory = organization && skill.orgMandatory === true;
  const action = organization ? skill.enabled ? "卸载" : "安装" : skill.enabled ? "停用" : "启用";
  const status = mandatory ? "组织强制" : organization ? skill.enabled ? "已安装" : "未安装" : skill.enabled ? "已启用" : "已停用";
  return <>
    {onChange && <label className={`sk-toggle${mandatory ? " sk-toggle--locked" : ""}`}
      title={mandatory ? "组织强制 Skill 不能卸载" : organization ? status : `${status} · 此设置适用于所有专家与任务`}>
      <input type="checkbox" aria-label={`${action}${skill.displayName || skill.name}`} checked={skill.enabled}
        disabled={mandatory || busy} onChange={event => onChange(event.currentTarget.checked)} />
      <span className="sk-toggle-track"><span className="sk-toggle-thumb" /></span>
    </label>}
    {(showStatus || busy) && <span className={showStatus ? "resource-switch-status" : "sr-only"}
      role={busy ? "status" : undefined}>{busy ? "更新中…" : status}</span>}
  </>;
}

function previewBody(raw: string, title: string): string | null {
  const body = raw.trimStart().replace(/^---[\t ]*\r?\n(?:[\s\S]*?\r?\n)?---[\t ]*(?:\r?\n|$)/, "").trim();
  const duplicateTitle = body.split(/\r?\n/, 1)[0] === `# ${title}`;
  return (duplicateTitle ? body.slice(title.length + 2).trimStart() : body) || null;
}

export function SkillDetailsDialog({ title, skill, cwd, catalogLoading, catalogError, onRetryCatalog, onClose, onToggle, onInstall, onOpenMeetingMinutes, workflow }: {
  title: string;
  skill?: SkillInfo;
  cwd?: string;
  catalogLoading?: boolean;
  catalogError?: string;
  onRetryCatalog?: () => void;
  onClose: () => void;
  onToggle?: (skill: SkillInfo, enabled: boolean) => Promise<void>;
  onInstall?: (skill: SkillInfo) => Promise<void>;
  onOpenMeetingMinutes?: () => void;
  workflow?: boolean;
}) {
  const [preview, setPreview] = useState<{ body?: string | null; error?: string }>({});
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [toggleError, setToggleError] = useState("");
  const path = skill?.path;
  const unavailable = skill?.builtinStatus === "notInstalled" || skill?.builtinStatus === "unavailable";
  const name = unavailable ? skill.name : skill?.qualifiedName ?? skill?.name;

  useEffect(() => {
    if (!name) return;
    let live = true;
    setPreview({});
    if (!path) { setPreview({ body: null }); return; }
    void skillsPreview(name, cwd, unavailable).then(raw => {
      if (live) setPreview({ body: previewBody(raw, title) });
    }).catch(error => {
      if (live) setPreview({ error: String(error).replace(/^Error:\s*/, "") });
    });
    return () => { live = false; };
  }, [cwd, name, path, retry, title, unavailable]);

  const update = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setToggleError("");
    try {
      await action();
    } catch (error) {
      setToggleError(String(error).replace(/^Error:\s*/, ""));
    } finally {
      setBusy(false);
    }
  };
  const packaged = skill?.desktopBuiltin ? builtinSkill(skill.name) : undefined;
  return <OrganizationDetailDialog label={`技能详情：${title}`} title={title} closeLabel="关闭技能详情"
    icon={skill ? <SkillArtwork skill={skill} workflow={workflow} /> : <ResourceIcon><PuzzlePieceIcon size={20} /></ResourceIcon>}
    panelClassName="capability-skill-dialog" summary={skill?.description}
    titleAction={skill && (unavailable
      ? skill.builtinStatus === "notInstalled" && onInstall
        ? <Button size="compact" loading={busy} onClick={() => void update(() => onInstall(skill))}>安装</Button>
        : <span className="resource-switch-status">{skill.builtinStatus === "notInstalled" ? "未安装" : "当前工作区不可用"}</span>
      : <div className="capability-skill-toggle"><SkillToggle skill={skill} busy={busy}
        onChange={onToggle ? enabled => void update(() => onToggle(skill, enabled)) : undefined} /></div>)}
    footer={!unavailable && packaged && skill?.name === "echo-audio-transcription" && onOpenMeetingMinutes &&
      <Button variant="primary" onClick={() => { onClose(); onOpenMeetingMinutes(); }}>打开{SIDEBAR_MENU_ITEMS.meetings.label}</Button>}
    onClose={onClose}>
    {catalogLoading && !skill && <p role="status">正在查找技能…</p>}
    {catalogError && onRetryCatalog && <CapabilityError onRetry={onRetryCatalog}>{catalogError}</CapabilityError>}
    {toggleError && <p className="capability-skill-error" role="alert">更新技能状态失败：{toggleError}</p>}
    {skill && <>
      <div className="capability-detail-tags">
        <span className="resource-tag">{skillSourceLabel(skill)}</span>
        {packaged && <span className="resource-tag">{capabilityGroups[packaged.group]}</span>}
        {!unavailable && onToggle && !isOrganizationSkill(skill) && <span className="resource-tag">全局技能设置</span>}
      </div>
      <div className="capability-skill-document">
        {skill.whenToUse && skill.whenToUse !== skill.description && <section>
          <h4>适用场景</h4><p>{skill.whenToUse}</p>
        </section>}
        {skill.compatibility && <section><h4>使用条件</h4><p>{skill.compatibility}</p></section>}
        <section>
          <h4>技能说明</h4>
          {preview.error ? <CapabilityError onRetry={() => setRetry(value => value + 1)}>{preview.error}</CapabilityError>
            : preview.body === undefined ? <p role="status">正在读取技能说明…</p>
              : preview.body ? <div className="markdown-body capability-skill-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]}
                components={{ img: ({ alt }) => alt ? <span>{alt}</span> : null, a: ({ children }) => <span>{children}</span> }}>
                {preview.body}
              </ReactMarkdown></div> : <p>当前可查看技能简介及使用条件。</p>}
        </section>
        {packaged?.examples.length ? <section>
          <h4>示例任务</h4><ul>{packaged.examples.map(example => <li key={example}>{example}</li>)}</ul>
        </section> : null}
      </div>
      {skill.capability?.declared && <SkillCapabilityStatus report={skill.capability} />}
    </>}
  </OrganizationDetailDialog>;
}

export function LinkedSkillDetailsDialog({ reference, cwd, onClose }: {
  reference: string;
  cwd?: string;
  onClose: () => void;
}) {
  const boundary = useOrgSessionStore(state => state.boundaryRevision);
  const context = JSON.stringify([cwd, boundary, reference]);
  const [result, setResult] = useState<{ context: string; skill?: SkillInfo; error?: string }>();
  const generation = useRef(0);
  const requestRef = useRef(context);
  requestRef.current = context;
  const load = useCallback(async () => {
    const request = ++generation.current;
    try {
      const catalog = await skillsList(cwd, true);
      const expected = reference.toLowerCase();
      const normalizedPath = (path: string) => path.replaceAll("\\", "/").replace(/\/SKILL\.md$/i, "").replace(/\/$/, "");
      const skill = catalog.find(item => item.qualifiedName?.toLowerCase() === expected)
        ?? catalog.find(item => item.name.toLowerCase() === expected)
        ?? catalog.find(item => item.path && normalizedPath(item.path) === normalizedPath(reference));
      if (generation.current === request && requestRef.current === context) {
        setResult(skill ? { context, skill } : { context, error: "当前工作区没有找到这个关联技能。" });
      }
    } catch (error) {
      if (generation.current === request && requestRef.current === context) {
        setResult({ context, error: `无法加载技能：${String(error).replace(/^Error:\s*/, "")}` });
      }
    }
  }, [context, cwd, reference]);
  useEffect(() => {
    requestRef.current = context;
    void load();
    return () => { generation.current += 1; requestRef.current = ""; };
  }, [context, load]);

  const current = result?.context === context ? result : undefined;
  const title = current?.skill?.displayName ?? builtinSkill(reference)?.title ?? reference;
  return <SkillDetailsDialog key={context} title={title} skill={current?.skill} cwd={cwd}
    catalogLoading={!current} catalogError={current?.error} onRetryCatalog={() => { setResult(undefined); void load(); }}
    onInstall={async skill => {
      try { await setBuiltinInstalled("skill", skill.name, true); }
      finally { if (requestRef.current === context) await load(); }
    }}
    onClose={onClose} onToggle={async (skill, enabled) => {
      await updateSkillPreference(skill, enabled, cwd);
      if (requestRef.current === context) await load();
    }} />;
}
