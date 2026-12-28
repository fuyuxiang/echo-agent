/**
 * 项目连接器、专家和技能的配置行与拾取器。
 * 候选数据直接来自当前 EchoAgent 运行时，不展示尚未安装或未启用的占位集成。
 */
import { InlineButton } from "@/components/Button";
import { Button as MaiaButton } from "@/components/ui/button";
import { useEffect, useState, type ReactNode } from "react";
import type { RefItem } from "@/stores/projects-store";
import { AssistantIcon, CheckIcon, McpIcon, PuzzlePieceIcon, XCloseIcon } from "@/foundation/components/Icon/icons";
import { agentsList, mcpList, skillsList } from "@/lib/agent-client";
import { builtinExpert, builtinExpertAvatar, builtinSkill, capabilityGroups } from "@/lib/builtin-capabilities";
import { useModalFocus } from "@/lib/use-modal-focus";
import { CapabilityEmptyState, CapabilitySearch } from "./experts-panel/shared/CapabilityPage";
import { ExpertAvatar } from "./experts-panel/experts/ExpertAvatar";
import { SkillArtwork } from "./experts-panel/skills/SkillArtwork";
import { skillSourceLabel } from "./experts-panel/skills/skill-actions";
import { ResourceIcon, ResourceList, ResourceRow } from "./ResourceList";

const resourceKinds = {
  connectors: { label: "连接器", Icon: McpIcon },
  experts: { label: "专家", Icon: AssistantIcon },
  skills: { label: "技能", Icon: PuzzlePieceIcon },
};

export type ProjectResourceKind = keyof typeof resourceKinds;
interface ProjectPickerOption {
  reference: RefItem;
  displayName?: string;
  description?: string;
  detail?: string;
  artwork?: ReactNode;
  searchName?: string;
}

export type ProjectPickerOptions = Record<ProjectResourceKind, ProjectPickerOption[]>;
const EMPTY_OPTIONS: ProjectPickerOptions = { connectors: [], experts: [], skills: [] };

/** Load only capabilities actually discovered by the live runtime. */
export function useProjectPickerOptions(cwd?: string): {
  options: ProjectPickerOptions;
  loading: boolean;
  error: string | null;
} {
  const [result, setResult] = useState<{ cwd?: string; options: ProjectPickerOptions; error: string | null }>();

  useEffect(() => {
    let cancelled = false;
    Promise.all([mcpList(), agentsList(cwd), skillsList(cwd)])
      .then(([connectors, experts, skills]) => {
        if (cancelled) return;
        setResult({ cwd, error: null, options: {
          connectors: connectors
            .filter((item) => item.enabled)
            .map((item) => ({
              reference: { id: item.name, name: item.name },
              displayName: item.displayName || item.name,
              detail: item.vendor,
              description: item.displayName && item.displayName !== item.name ? item.name : undefined,
            })),
          experts: experts.map((item) => {
            const builtin = item.scope === "bundled" ? builtinExpert(item.name) : undefined;
            return {
              reference: { id: item.path, name: item.name, scope: item.scope },
              description: item.description || builtin?.overview,
              detail: builtin ? capabilityGroups[builtin.group] : item.scope === "project" ? "当前项目" : item.scope === "user" ? "我的专家" : "内置专家",
              artwork: <ExpertAvatar index={item.avatar} name={item.name} image={builtin ? builtinExpertAvatar(item.name) : undefined} />,
            };
          }),
          skills: skills
            .filter((item) => item.enabled)
            .map((item) => {
              const builtin = item.desktopBuiltin ? builtinSkill(item.name) : undefined;
              return {
                reference: { id: item.path ?? item.name, name: item.displayName ?? item.name },
                searchName: item.name,
                description: item.description,
                detail: builtin ? capabilityGroups[builtin.group] : skillSourceLabel(item),
                artwork: <SkillArtwork skill={item} />,
              };
            }),
        } });
      })
      .catch((reason) => {
        if (!cancelled) setResult({ cwd, options: EMPTY_OPTIONS, error: String(reason).replace(/^Error:\s*/, "") });
      });
    return () => { cancelled = true; };
  }, [cwd]);

  if (!result || result.cwd !== cwd) return { options: EMPTY_OPTIONS, loading: true, error: null };
  return { options: result.options, loading: false, error: result.error };
}

/** 配置行：label + (可选) + 右「+ 添加」+ 已选 chip（对照目标新建弹窗/配置抽屉）。 */
export function ConfigRow({
  kind,
  items,
  disabled,
  onAdd,
  onRemove,
}: {
  kind: ProjectResourceKind;
  items: RefItem[];
  disabled: boolean;
  onAdd: () => void;
  onRemove: (id: string) => void;
}) {
  const { label } = resourceKinds[kind];
  return (
    <div className="proj-config-row">
      <div className="proj-config-row__head">
        <span className="proj-config-row__label">
          {label} <span className="proj-config-row__opt">（可选）</span>
        </span>
        <InlineButton type="button" className="proj-config-row__add" aria-label={`添加${label}`} disabled={disabled} onClick={onAdd}>
          + 添加
        </InlineButton>
      </div>
      {items.length > 0 && (
        <div className="proj-config-row__chips">
          {items.map((it) => (
            <span key={it.id} className="proj-chip">
              <span className="proj-chip__name" title={it.name}>{it.name}</span>
              <InlineButton
                type="button"
                className="proj-chip__x"
                aria-label={`移除 ${it.name}`}
                disabled={disabled}
                onClick={() => onRemove(it.id)}
              >
                ×
              </InlineButton>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** 通用运行时资源多选弹窗。 */
export function RefPickerDialog({
  kind,
  options,
  selected,
  loading,
  error,
  onCancel,
  onConfirm,
}: {
  kind: ProjectResourceKind;
  options: ProjectPickerOption[];
  selected: RefItem[];
  loading?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: (items: RefItem[]) => void;
}) {
  const { label, Icon } = resourceKinds[kind];
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<RefItem[]>(selected);
  const dialogRef = useModalFocus<HTMLDivElement>(true, onCancel);
  const query = search.trim().toLowerCase();
  const visible = options.filter(({ reference, displayName, description, detail, searchName }) =>
    [reference.name, displayName, description, detail, searchName].some(value => value?.toLowerCase().includes(query)));
  const pickedIds = new Set(picked.map(item => item.id));
  const changed = picked.length !== selected.length || selected.some(item => !pickedIds.has(item.id));
  const optionIds = new Set(options.map(option => option.reference.id));
  const unavailable = loading ? [] : picked.filter(item => !optionIds.has(item.id));
  const toggle = (item: RefItem) => setPicked(previous =>
    previous.some(value => value.id === item.id) ? previous.filter(value => value.id !== item.id) : [...previous, item]);

  return (
    <div className="modal-overlay" onClick={event => { event.stopPropagation(); onCancel(); }}>
      <div
        ref={dialogRef}
        className="create-colleague-dialog proj-picker-dialog"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`添加${label}`}
        tabIndex={-1}
      >
        <div className="create-colleague-header proj-picker-header">
          <h3>添加{label}</h3>
          <InlineButton type="button" className="create-colleague-close" onClick={onCancel} aria-label="关闭" data-modal-initial-focus>
            <XCloseIcon size="sm" />
          </InlineButton>
          <CapabilitySearch label={`搜索${label}`} value={search} onChange={setSearch} />
        </div>
        <div className="create-colleague-body proj-picker-body">
          {loading && <p className="proj-picker-empty" role="status">正在读取{label}…</p>}
          {error && <p className="project-inline-error" role="alert">读取{label}失败：{error}</p>}
          {!loading && !error && visible.length === 0 && <CapabilityEmptyState
            title={query ? `没有匹配的${label}` : `当前没有可用的${label}`} />}
          {visible.length > 0 && <ResourceList hideViewSwitch className="proj-picker-grid" aria-label={`${label}列表`}>
            {visible.map(({ reference, displayName, description, detail, artwork }) => {
              const checked = pickedIds.has(reference.id);
              const name = displayName || reference.name;
              return <ResourceRow key={reference.id} className={`proj-picker-card${checked ? " is-selected" : ""}`}>
                <InlineButton type="button" className="proj-picker-item" aria-pressed={checked} aria-label={name}
                  aria-description={[description, detail].filter(Boolean).join(" · ") || undefined}
                  onClick={() => toggle(reference)}>
                  <span className="proj-picker-item__heading">
                    <span className="proj-picker-item__art" aria-hidden="true">
                      {artwork || <ResourceIcon><Icon size="md" /></ResourceIcon>}
                    </span>
                    <span className="resource-row__title">{name}</span>
                    <span className={`proj-picker-check${checked ? " proj-picker-check--on" : ""}`} aria-hidden="true">
                      {checked && <CheckIcon size="sm" />}
                    </span>
                  </span>
                  {description && <span className="resource-row__description resource-clamp" title={description}>{description}</span>}
                  {detail && <span className="resource-row__meta">{detail}</span>}
                </InlineButton>
              </ResourceRow>;
            })}
          </ResourceList>}
          {unavailable.length > 0 && <ResourceList hideViewSwitch defaultView="list" aria-label={`已选${label}`}>
            {unavailable.map(item => <ResourceRow key={item.id} className="proj-picker-unavailable">
              <ResourceIcon><Icon size="md" /></ResourceIcon>
              <div className="resource-row__body">
                <span className="resource-row__title">{item.name}</span>
                <small className="resource-row__meta">{error ? "暂无法确认可用性" : "暂不可用，原配置已保留"}</small>
              </div>
              <InlineButton type="button" className="pd-btn pd-btn--small" onClick={() => toggle(item)} aria-label={`移除${item.name}`}>移除</InlineButton>
            </ResourceRow>)}
          </ResourceList>}
        </div>
        <div className="create-colleague-footer proj-picker-footer">
          <span className="proj-picker-count" role="status">已选 {picked.length} 项</span>
          <MaiaButton variant="ghost" type="button" className="btn btn--ghost" onClick={onCancel}>取消</MaiaButton>
          <MaiaButton variant="default" type="button" className="btn btn--primary" disabled={!changed} onClick={() => onConfirm(picked)}>确定</MaiaButton>
        </div>
      </div>
    </div>
  );
}
