import type { SessionHistoryControls } from "@/lib/types";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Settings as SettingsIcon,
  ArrowLeft,
  ChevronRight,
  Keyboard,
  SlidersHorizontal,
  Brain,
  Cpu,
  Database,
  BarChart3,
  Shield,
  HelpCircle,
  X,
  Cloud,
  MessageCircle,
  Bell,
  type LucideIcon,
} from "lucide-react";
import {
  SettingsSection,
  GeneralSettingsPanel,
  HelpSettingsPanel,
  NotificationCenterSettingsPanel,
  SecuritySettingsPanel,
  AgentSettingsPanel,
} from "./SettingsSections";
import { UsageQuotaPanel } from "./UsageQuotaPanel";
import { ModelConnectionsPanel } from "./ModelConnectionsPanel";
import { NotifyChannelsPanel } from "./NotifyChannelsPanel";
import { WeixinChannelPanel } from "./WeixinChannelPanel";
import { CloudStoragePanel } from "./CloudStoragePanel";
import { DataSettingsPanel } from "./DataSettingsPanel";
import { ArchivedSessionsSettingsPanel } from "./ArchivedSessionsSettingsPanel";
import { PersonalMemoryPanel } from "./PersonalMemoryPanel";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useAppDialog } from "./AppDialog";
import { useSessionsStore } from "@/stores/sessions-store";
import { SettingsDraftContext, type SettingsDraftState } from "@/lib/settings-drafts";
import { AssistantSettings } from "./AssistantSettings";
import { SettingsSearch } from "./SettingsSearch";
import { Button } from "./Button";
import { KeyboardShortcutsPanel } from "./KeyboardShortcutsPanel";
import { friendlyError } from "@/lib/error-format";

export type SettingsSectionId =
  | "agent-mail"
  | "notify-channels"
  | "weixin-channel"
  | "general"
  | "assistant"
  | "agent-settings"
  | "shortcuts"
  | "memory"
  | "personal-memory"
  | "model"
  | "personalize"
  | "archived"
  | "data"
  | "usage"
  | "cloud-storage"
  | "security"
  | "help";

export type SettingsDirectTarget = "background" | "legacy-workspace" | "ui-recovery" | "automation-control";

interface NavItem {
  id: SettingsSectionId;
  label: string;
  icon: LucideIcon;
}

interface NavGroup {
  label: string;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  { label: "偏好", items: [
    { id: "general", label: "通用", icon: SettingsIcon },
    { id: "assistant", label: "我的助理", icon: MessageCircle },
    { id: "shortcuts", label: "快捷键", icon: Keyboard },
    { id: "notify-channels", label: "通知", icon: Bell },
  ] },
  { label: "智能体", items: [
    { id: "model", label: "模型", icon: Cpu },
    { id: "memory", label: "记忆", icon: Brain },
    { id: "security", label: "安全与权限", icon: Shield },
    { id: "agent-settings", label: "高级设置", icon: SlidersHorizontal },
  ] },
  { label: "连接与数据", items: [
    { id: "weixin-channel", label: "微信连接", icon: MessageCircle },
    { id: "cloud-storage", label: "云存储", icon: Cloud },
    { id: "usage", label: "模型用量", icon: BarChart3 },
    { id: "data", label: "数据管理", icon: Database },
  ] },
  { label: "关于与支持", items: [
    { id: "help", label: "帮助与更新", icon: HelpCircle },
  ] },
];

const PARENT_SECTIONS: Partial<Record<SettingsSectionId, SettingsSectionId>> = {
  "agent-mail": "notify-channels",
  archived: "data",
};

// External callers can keep using the historical section IDs.
function resolveSection(section: SettingsSectionId, target?: string): { section: SettingsSectionId; target?: string } {
  switch (section) {
    case "personalize": return { section: "general", target };
    case "personal-memory": return { section: "memory", target };
    default: return { section, target };
  }
}

export function SettingsPanel({
  open,
  onClose,
  onModelsChanged,
  sessionId,
  cwd,
  initialSection = "general",
  requestRevision,
  initialModelId,
  initialTarget,
  assistantSetup = false,
  onRestoreSession,
  sessionHistory,
  onDeleteSession,
  onOpenSession,
  onOpenAutomation,
  onOpenOrganization,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  /** Called after a provider is saved/deleted so the app can refresh its
   *  model picker without a restart. */
  onModelsChanged?: () => void | Promise<void>;
  /** Current live session, required by memory flush/consolidation actions. */
  sessionId?: string;
  /** Current workspace for viewing and editing workspace memory. */
  cwd?: string;
  /** Section selected whenever the dialog is opened. */
  initialSection?: SettingsSectionId;
  /** Repeated links can target the same section after navigating within Settings. */
  requestRevision?: number;
  initialModelId?: string;
  initialTarget?: SettingsDirectTarget;
  assistantSetup?: boolean;
  sessionHistory?: SessionHistoryControls;
  onRestoreSession?: (sessionId: string, archived: boolean, cwd?: string) => Promise<void>;
  onDeleteSession?: (sessionId: string, cwd?: string) => Promise<void>;
  onOpenSession?: (sessionId: string, cwd?: string) => void | Promise<void>;
  onOpenAutomation?: (automationId: string, recordId?: string) => void | Promise<void>;
  onOpenOrganization?: () => void;
  onToast?: (message: string) => void;
}) {
  const [active, setActive] = useState<SettingsSectionId>(() => resolveSection(initialSection).section);
  const [cloudDirty, setCloudDirty] = useState(false);
  const [memoryDirty, setMemoryDirty] = useState(false);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryEntry, setMemoryEntry] = useState(0);
  const [modelTargetId, setModelTargetId] = useState(initialModelId);
  const [modelResetRequest, setModelResetRequest] = useState(0);
  const drafts = useRef(new Map<string, SettingsDraftState>());
  const [draftBusy, setDraftBusy] = useState(false);
  const reportDraft = useCallback((id: string, state: SettingsDraftState | null) => {
    if (state) drafts.current.set(id, state);
    else drafts.current.delete(id);
    setDraftBusy([...drafts.current.values()].some(draft => draft.busy));
  }, []);
  const [leaveFeedback, setLeaveFeedback] = useState("");
  useEffect(() => {
    if (!draftBusy && !memoryBusy) setLeaveFeedback("");
  }, [draftBusy, memoryBusy]);
  const [navigationTarget, setNavigationTarget] = useState<{ target?: string; page?: boolean } | null>(
    () => {
      const { target } = resolveSection(initialSection, initialTarget);
      return target ? { target } : null;
    },
  );
  const legacyRequested = navigationTarget?.target === "legacy-workspace";
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestConfirmation, dialog } = useAppDialog();
  const confirmLeave = (action: () => void) => {
    const isMemory = active === "memory";
    const isCloudDraft = active === "cloud-storage" && cloudDirty;
    const isBusy = () => (isMemory && memoryBusy) || [...drafts.current.values()].some(draft => draft.busy);
    if (isBusy()) { setLeaveFeedback("正在处理，请等待完成后再关闭或切换页面。"); return; }
    setLeaveFeedback("");
    const dirty = [...drafts.current.values()].filter(draft => draft.dirty);
    if (!isCloudDraft && !(isMemory && memoryDirty) && !dirty.length) {
      action();
      return;
    }
    // Search options unmount when the confirmation takes focus. Return to
    // their stable input on cancel so keyboard users can continue searching.
    const origin = document.activeElement;
    const returnFocus = origin instanceof HTMLElement
      ? origin.closest(".settings-search")?.querySelector<HTMLInputElement>("input")
      : undefined;
    requestConfirmation({
      title: isMemory ? "舍弃未保存的记忆？" : isCloudDraft ? "舍弃云端文件未保存的修改？" : "舍弃未保存的修改？",
      description: isMemory ? "记忆编辑或导入尚未保存。继续将丢失这些修改。" : isCloudDraft ? "当前云端文本尚未保存。继续将丢失这些修改。" : `${[...new Set(dirty.map(draft => draft.label ?? "编辑内容"))].join("、")}尚未保存。继续将丢失这些修改。`,
      confirmLabel: "舍弃修改",
      danger: true,
      returnFocus,
      action: () => { if (!isBusy()) action(); },
    });
  };
  const selectSection = (section: SettingsSectionId, modelId?: string, target?: SettingsDirectTarget, focusPage = false) => {
    const requested = resolveSection(section, target);
    const next = requested.section;
    if (next !== active || next === "memory" || next === "model" || requested.target || legacyRequested) confirmLeave(() => {
      setModelTargetId(next === "model" ? modelId : undefined);
      if (next === "model" && !modelId) setModelResetRequest(value => value + 1);
      if (next === "memory" && next === active) setMemoryEntry(value => value + 1);
      setActive(next);
      setNavigationTarget(focusPage ? { page: true } : requested.target ? { target: requested.target } : null);
    });
  };
  const requestClose = () => confirmLeave(onClose);
  const modalRef = useModalFocus<HTMLDivElement>(open, requestClose, undefined, () => {
    if (assistantSetup) return document.querySelector<HTMLElement>(".chatview .echo-composer__input")
      ?? document.getElementById("sidebar-assistant-entry");
    return initialTarget ? document.querySelector<HTMLElement>(`[data-settings-return-focus="${initialTarget}"]`) : null;
  });
  const archivedCount = useSessionsStore((state) => state.independent
    .filter((session) => session.archived && !session.hidden).length);

  const selectRequested = useRef(selectSection);
  selectRequested.current = selectSection;
  const wasOpen = useRef(false);
  // A new direct link while Settings is open follows the same draft guard.
  useEffect(() => {
    if (open) {
      if (wasOpen.current) selectRequested.current(initialSection, initialModelId, initialTarget);
      else {
        const { section, target } = resolveSection(initialSection, initialTarget);
        setActive(section);
        setModelTargetId(initialModelId);
        setNavigationTarget(target ? { target } : null);
        setLeaveFeedback("");
      }
    }
    wasOpen.current = open;
  }, [initialSection, initialModelId, initialTarget, open, requestRevision]);

  useEffect(() => {
    if (!navigationTarget || !open) return;
    const panel = panelRef.current;
    const target = navigationTarget.target && panel?.querySelector<HTMLElement>(`[data-setting-id="${navigationTarget.target}"]`);
    if (!target) {
      const frame = requestAnimationFrame(() => {
        const search = modalRef.current?.querySelector<HTMLInputElement>(".settings-search input");
        if (!navigationTarget.page && search?.value.trim()) return;
        const entry = navigationTarget.page && panel?.querySelector<HTMLElement>("[data-settings-page-focus]");
        const heading = panel?.querySelector<HTMLElement>("h2");
        if (entry) entry.focus({ preventScroll: true });
        else if (heading) {
          if (panel) panel.scrollTop = 0;
          heading.tabIndex = -1;
          heading.focus({ preventScroll: true });
        }
      });
      return () => cancelAnimationFrame(frame);
    }
    // Opening summaries through their normal interaction preserves controlled
    // disclosure state and mounts any lazily rendered secondary content.
    const ancestors: HTMLDetailsElement[] = [];
    for (let node: HTMLElement | null = target; node && node !== panel; node = node.parentElement) {
      if (node instanceof HTMLDetailsElement && !node.open) ancestors.unshift(node);
    }
    ancestors.forEach(details => details.querySelector<HTMLElement>(":scope > summary")?.click());
    target.querySelector<HTMLElement>(':scope > button[aria-expanded="false"]')?.click();
    const frame = requestAnimationFrame(() => {
      // A new query can arrive before the previous selection's next frame.
      // Preserve its focus and results instead of applying stale navigation.
      const search = modalRef.current?.querySelector<HTMLInputElement>(".settings-search input");
      if (search?.value.trim()) return;
      target.scrollIntoView?.({ block: "center" });
      const control = target.querySelector<HTMLElement>("[data-settings-focus]:not(:disabled)")
        ?? target.querySelector<HTMLElement>("summary, button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), h2")
        ?? target.querySelector<HTMLElement>("h3");
      const focusTarget = control ?? target;
      if (!focusTarget.matches("button,input,select,textarea,summary")) focusTarget.tabIndex = -1;
      focusTarget.focus({ preventScroll: true });
      target.classList.add("settings-search-highlight");
    });
    const timer = window.setTimeout(() => target.classList.remove("settings-search-highlight"), 3000);
    return () => { cancelAnimationFrame(frame); clearTimeout(timer); target.classList.remove("settings-search-highlight"); };
  }, [navigationTarget, active, open]);

  if (!open) return null;

  const category = PARENT_SECTIONS[active] ?? active;
  const openPage = (section: SettingsSectionId) => selectSection(section, undefined, undefined, true);
  const back = category !== active ? (
    <Button className="settings-page-back" size="compact" variant="ghost" data-settings-page-focus onClick={() => openPage(category)}>
      <ArrowLeft size={14} aria-hidden="true" />返回{active === "agent-mail" ? "通知" : "数据管理"}
    </Button>
  ) : undefined;

  return (
    <SettingsDraftContext.Provider value={reportDraft}>
    <div
      className="settings-modal-overlay"
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-label="设置"
      onClick={(e) => {
        // 仅当点击遮罩本身(而非弹窗内容)时关闭,与 EchoAgent 一致。
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div className="settings-modal">
        <nav className="settings-modal__nav" aria-label="设置分类">
          <div className="settings-navigation">
            {NAV_GROUPS.map((group) => (
              <section className="settings-navigation__group" key={group.label}>
                <h2 className="settings-navigation__group-label">{group.label}</h2>
                <ul className="settings-navigation__list">
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    return (
                      <li key={item.id}>
                        <button
                          className={
                            "settings-navigation__item" +
                            (category === item.id ? " settings-navigation__item--active" : "")
                          }
                          type="button"
                          onClick={() => selectSection(item.id)}
                          aria-current={category === item.id ? "page" : undefined}
                        >
                          <span className="settings-navigation__icon">
                            <Icon size={17} strokeWidth={1.75} />
                          </span>
                          <span className="settings-navigation__label">{item.label}</span>
                          {item.id === "data" && archivedCount > 0 && (
                            <span className="settings-navigation__badge" aria-label={`${archivedCount} 个已归档会话`}>
                              {archivedCount > 99 ? "99+" : archivedCount}
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        </nav>

        <div className="settings-modal__content">
          <div className="settings-modal__toolbar">
            <SettingsSearch onSelect={(entry, onSelected) => {
              const navigate = () => {
                const { section, target } = resolveSection(entry.section, entry.target);
                setModelTargetId(undefined);
                if (section === "memory") setMemoryEntry(value => value + 1);
                if (section === "model") setModelResetRequest(value => value + 1);
                setActive(section);
                setNavigationTarget({ target });
                onSelected();
              };
              if (resolveSection(entry.section).section === active && active !== "memory" && active !== "model") navigate();
              else confirmLeave(navigate);
            }} />
            <button
              type="button"
              className="settings-modal__close"
              onClick={requestClose}
              aria-label="关闭设置"
              title="关闭 (Esc)"
              data-modal-initial-focus
            >
              <X size={16} strokeWidth={1.75} />
            </button>
          </div>
          {leaveFeedback && <p className="settings-navigation-feedback" role="status">{leaveFeedback}</p>}
          <div className="settings-modal__panel" key={active}>
            <div className="settings-modal__page" ref={panelRef} tabIndex={-1}>
              {active === "model" ? (
                <ModelConnectionsPanel resetRequest={modelResetRequest} onModelsChanged={onModelsChanged}
                  initialModelId={modelTargetId}
                  onOpenOrganization={onOpenOrganization ? () => confirmLeave(onOpenOrganization) : undefined} />
              ) : active === "memory" ? (
                <div className="settings-subview settings-personal-memory">
                  <PersonalMemoryPanel key={memoryEntry} initialView={navigationTarget?.target === "memory-status" ? "support" : navigationTarget?.target === "memory-management" ? "manage" : "overview"} cwd={cwd} sessionId={sessionId} onToast={onToast} onOpenSession={onOpenSession} onUnsavedChange={setMemoryDirty} onBusyChange={setMemoryBusy} />
                </div>
              ) : active === "help" ? (
                <HelpSettingsPanel />
              ) : active === "security" ? (
                <SecuritySettingsPanel onOpenTask={onOpenSession ? id => confirmLeave(() => {
                  void Promise.resolve().then(() => onOpenSession(id)).then(onClose)
                    .catch(error => onToast?.(`无法打开任务：${friendlyError(error)}`));
                }) : undefined} />
              ) : active === "data" ? (
                <DataSettingsPanel onOpenArchived={() => openPage("archived")} archivedCount={archivedCount}
                  recoveryRequested={navigationTarget?.target === "ui-recovery"} legacyRequested={legacyRequested} />
              ) : active === "archived" ? (
                <ArchivedSessionsSettingsPanel
                  back={back}
                  onRestoreSession={onRestoreSession}
                  sessionHistory={sessionHistory}
                  onDeleteSession={onDeleteSession}
                  onOpenSession={onOpenSession}
                  onClose={onClose}
                  onToast={onToast}
                />
              ) : active === "usage" ? (
                <SettingsSection title="模型用量" desc="费用以服务商账单为准。"><UsageQuotaPanel /></SettingsSection>
              ) : active === "notify-channels" ? (
                <SettingsSection title="通知设置"
                  actions={<Button size="compact" data-settings-page-focus onClick={() => openPage("agent-mail")}>通知记录<ChevronRight size={14} aria-hidden="true" /></Button>}>
                  <NotifyChannelsPanel onToast={onToast} />
                </SettingsSection>
              ) : active === "weixin-channel" ? (
                <SettingsSection title="微信连接" desc="在微信继续任务时，电脑需联网且 EchoAgent 正在运行。"><WeixinChannelPanel onToast={onToast} /></SettingsSection>
              ) : active === "cloud-storage" ? (
                <SettingsSection title="云存储" desc="连接 WebDAV 浏览和传输文件，仅在手动操作时上传本地资料。"><CloudStoragePanel onToast={onToast} onUnsavedChange={setCloudDirty} /></SettingsSection>
              ) : active === "assistant" ? (
                <SettingsSection className="settings-section--preferences" title="我的助理" desc="这些偏好同时适用于桌面和微信。" actions={assistantSetup && (
                  <Button size="compact" variant="ghost" onClick={requestClose}>
                    <ArrowLeft size={14} aria-hidden="true" />返回会话
                  </Button>
                )}>
                  <AssistantSettings firstUse={assistantSetup} onSaved={assistantSetup ? onClose : undefined} />
                </SettingsSection>
              ) : active === "general" ? (
                <GeneralSettingsPanel />
              ) : active === "shortcuts" ? (
                <KeyboardShortcutsPanel />
              ) : active === "agent-settings" ? (
                <SettingsSection className="settings-section--preferences" title="高级设置" desc="重新加载配置，或调整需要单独保存的运行参数和监控。">
                  <AgentSettingsPanel />
                </SettingsSection>
              ) : active === "agent-mail" ? (
                <NotificationCenterSettingsPanel back={back} onOpenSession={onOpenSession} onOpenAutomation={onOpenAutomation} onToast={onToast} onClose={onClose} />
              ) : null}
            </div>
          </div>
        </div>
      </div>
      {dialog}
    </div>
    </SettingsDraftContext.Provider>
  );
}
