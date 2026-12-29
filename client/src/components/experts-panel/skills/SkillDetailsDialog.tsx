import { Switch } from "@/components/ui/switch";
import { CircleMinus, CloudUpload, LockKeyhole } from "lucide-react";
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
import { useAppDialog } from "../../AppDialog";
import { Button } from "../../Button";
import { ResourceIcon } from "../../ResourceList";
import { CapabilityError } from "../shared/CapabilityPage";
import { SkillCapabilityStatus } from "./SkillCapabilityStatus";
import { SkillArtwork } from "./SkillArtwork";
import { isOrganizationSkill, skillSourceLabel, updateSkillPreference } from "./skill-actions";

export function SkillToggle({ skill, onChange, busy = false }: {
  skill: SkillInfo;
  onChange: (enabled: boolean) => void;
  busy?: boolean;
}) {
  const mandatory = isOrganizationSkill(skill) && skill.orgMandatory;
  const action = mandatory ? "组织强制启用" : skill.enabled ? "停用" : "启用";
  return <>
    <Switch className={`sk-toggle${mandatory ? " sk-toggle--locked" : ""}`}
      title={mandatory ? "由组织统一管理，无法停用或卸载" : `${action}技能 · 此设置适用于所有专家与任务`}
      role="checkbox" aria-label={`${action}${skill.displayName || skill.name}`} checked={skill.enabled}
      disabled={mandatory || busy} onCheckedChange={onChange} />
    {busy && <span className="sr-only" role="status">更新中…</span>}
  </>;
}

function previewBody(raw: string, title: string): string | null {
  const body = raw.trimStart().replace(/^---[\t ]*\r?\n(?:[\s\S]*?\r?\n)?---[\t ]*(?:\r?\n|$)/, "").trim();
  const duplicateTitle = body.split(/\r?\n/, 1)[0] === `# ${title}`;
  return (duplicateTitle ? body.slice(title.length + 2).trimStart() : body) || null;
}

export function SkillDetailsDialog({ title, skill, cwd, catalogLoading, catalogError, onRetryCatalog, onClose, fallbackFocus,
  onToggle, onInstall, onOpenMeetingMinutes, onRemove, onUpload, sharedPathCount = 0 }: {
  title: string;
  skill?: SkillInfo;
  cwd?: string;
  catalogLoading?: boolean;
  catalogError?: string;
  onRetryCatalog?: () => void;
  onClose: () => void;
  fallbackFocus?: () => HTMLElement | null;
  onToggle?: (skill: SkillInfo, enabled: boolean) => Promise<void>;
  onInstall?: (skill: SkillInfo) => Promise<void>;
  onOpenMeetingMinutes?: () => void;
  onRemove?: (skill: SkillInfo) => Promise<void>;
  onUpload?: (skill: SkillInfo) => void;
  sharedPathCount?: number;
}) {
  const { requestConfirmation, dialog } = useAppDialog();
  const [preview, setPreview] = useState<{ body?: string | null; error?: string }>({});
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [toggleError, setToggleError] = useState("");
  const path = skill?.path;
  const missing = skill?.builtinStatus === "notInstalled";
  const unavailable = skill?.builtinStatus === "unavailable";
  const catalogOnly = missing || unavailable;
  const name = catalogOnly ? skill.name : skill?.qualifiedName ?? skill?.name;

  useEffect(() => {
    if (!name) return;
    let live = true;
    setPreview({});
    if (!path) { setPreview({ body: null }); return; }
    void skillsPreview(name, cwd, catalogOnly).then(raw => {
      if (live) setPreview({ body: previewBody(raw, title) });
    }).catch(error => {
      if (live) setPreview({ error: String(error).replace(/^Error:\s*/, "") });
    });
    return () => { live = false; };
  }, [cwd, name, path, retry, title, catalogOnly]);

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
  const organization = skill && isOrganizationSkill(skill);
  const mandatory = organization && skill.orgMandatory;
  const removablePath = skill?.managed ? skill.path : skill?.configuredPath;
  const fromConfig = !organization && !skill?.builtinStatus && !skill?.managed;
  const remove = organization
    ? !mandatory && skill.enabled && onToggle && (() => onToggle(skill, false))
    : skill && !missing && (skill.builtinStatus || removablePath) && onRemove && (() => onRemove(skill));

  const confirmRemoval = (invoker: HTMLButtonElement) => {
    if (!skill || !remove) return;
    let description = "仅移除配置，原文件保留。";
    if (organization) description = "只卸载你使用的技能，不影响组织中的其他成员。";
    else if (skill.builtinStatus) description = "所有专家和任务都将无法再使用这项技能。你可以随时在技能目录重新安装。";
    else if (skill.managed) description = "本机技能包将被卸载，需要时可重新安装。";
    else if (sharedPathCount > 1) description = `此路径的 ${sharedPathCount} 个技能将全部停用，原文件保留。`;
    requestConfirmation({
      title: `${fromConfig ? "从配置中移除" : "卸载"}技能“${title}”？`, description,
      confirmLabel: fromConfig ? "移除" : "卸载", danger: true, returnFocus: invoker,
      action: async () => {
        await remove();
        onClose();
      },
    });
  };
  const source = skill && [skillSourceLabel(skill), packaged ? capabilityGroups[packaged.group]
    : organization ? "组织托管" : skill.managed ? "本机技能包" : null].filter(Boolean).join(" · ");
  const install = organization
    ? !mandatory && !skill.enabled && onToggle && (() => onToggle(skill, true))
    : missing && onInstall && (() => onInstall(skill));
  let primary = <Button variant="primary" disabled={busy} onClick={onClose}>完成</Button>;
  if (install) {
    primary = <Button variant="primary" loading={busy} onClick={() => void update(install)}>安装</Button>;
  } else if (skill?.path && !catalogOnly && !organization && !skill.desktopBuiltin && onUpload) {
    primary = <Button variant="primary" disabled={busy} onClick={() => { onClose(); onUpload(skill); }}>
      <CloudUpload size={16} />上传到组织
    </Button>;
  } else if (!catalogOnly && packaged && skill?.name === "echo-audio-transcription" && onOpenMeetingMinutes) {
    primary = <Button variant="primary" disabled={busy} onClick={() => { onClose(); onOpenMeetingMinutes(); }}>
      打开{SIDEBAR_MENU_ITEMS.meetings.label}
    </Button>;
  }

  return <><OrganizationDetailDialog label={`技能详情：${title}`} title={title} closeLabel="关闭技能详情"
    icon={skill ? <SkillArtwork skill={skill} /> : <ResourceIcon><PuzzlePieceIcon size={20} /></ResourceIcon>}
    panelClassName="capability-skill-dialog" subtitle={source} summary={skill?.description}
    footer={<>
      {remove && <Button variant="danger" className="echo-button--ghost" disabled={busy}
        onClick={event => confirmRemoval(event.currentTarget)}>
        <CircleMinus size={16} />{fromConfig ? "从配置中移除" : "卸载技能"}
      </Button>}
      {primary}
    </>}
    onClose={onClose} fallbackFocus={fallbackFocus}>
    {catalogLoading && !skill && <p role="status">正在查找技能…</p>}
    {catalogError && onRetryCatalog && <CapabilityError onRetry={onRetryCatalog}>{catalogError}</CapabilityError>}
    {toggleError && <p className="capability-skill-error" role="alert">更新技能状态失败：{toggleError}</p>}
    {skill && <>
      {!missing && (mandatory || unavailable || (!organization && onToggle)) &&
        <div className="capability-skill-setting">
          {mandatory ? <>
            <div><strong>组织强制启用</strong>由组织统一管理，无法在本机停用或卸载。</div>
            <LockKeyhole size={15} aria-hidden="true" />
          </> : unavailable ? <div><strong className="capability-skill-unavailable">当前工作区不可用</strong>
            {remove ? "可以查看技能说明或卸载该技能。" : "可以查看技能说明。"}</div>
          : onToggle && <>
            <div><strong>启用技能</strong>此设置对所有专家和任务生效。</div>
            <SkillToggle skill={skill} busy={busy} onChange={enabled => void update(() => onToggle(skill, enabled))} />
          </>}
        </div>}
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
  </OrganizationDetailDialog>{dialog}</>;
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
