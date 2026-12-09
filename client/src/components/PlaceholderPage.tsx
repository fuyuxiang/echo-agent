import type { OpenTeamExecution, StartTeamWork } from "@/lib/team-project-client";
import { lazy, Suspense, type ComponentProps, type ReactNode } from "react";
import { AgentToolIcon } from "@/foundation/components/Icon/icons";
import type { StartProjectConversation } from "@/lib/project-context";
import { openExternalUrl, openLocalPath } from "@/lib/agent-client";
import type { WorkspaceInfo } from "@/lib/agent-client";
import type { ModelOption } from "./ModelSelector";
import type { SlashCommandInvocation } from "@/lib/slash-commands";
import type { AutomationNavigation } from "@/lib/automation-notifications";
import type { AgentEntry } from "@/lib/types";
import { CapabilitySection } from "./CapabilitySection";

const ProjectsPanel = lazy(() =>
  import("./ProjectsPanel").then((module) => ({ default: module.ProjectsPanel })),
);
const ExpertsPanel = lazy(() =>
  import("./experts-panel").then((module) => ({ default: module.ExpertsPanel })),
);
const AutomationPanel = lazy(() =>
  import("./AutomationPanel").then((module) => ({ default: module.AutomationPanel })),
);
const PluginsPanel = lazy(() =>
  import("./PluginsPanel").then((module) => ({ default: module.PluginsPanel })),
);
const KnowledgeBasePanel = lazy(() =>
  import("./KnowledgeBasePanel").then((module) => ({ default: module.KnowledgeBasePanel })),
);
const MeetingMinutesPanel = lazy(() =>
  import("./MeetingMinutesPanel").then((module) => ({ default: module.MeetingMinutesPanel })),
);
const UsageQuotaPanel = lazy(() =>
  import("./UsageQuotaPanel").then((module) => ({ default: module.UsageQuotaPanel })),
);
const NotifyChannelsPanel = lazy(() =>
  import("./NotifyChannelsPanel").then((module) => ({ default: module.NotifyChannelsPanel })),
);
const CloudStoragePanel = lazy(() =>
  import("./CloudStoragePanel").then((module) => ({ default: module.CloudStoragePanel })),
);
const OrganizationMemoryPanel = lazy(() =>
  import("./OrganizationMemoryPanel").then((module) => ({ default: module.OrganizationMemoryPanel })),
);
function DeferredPanel({ children }: { children: ReactNode }) {
  return (
    <Suspense
      fallback={(
        <div className="placeholder-page" role="status" aria-live="polite">
          <p className="placeholder-page__desc">正在加载…</p>
        </div>
      )}
    >
      {children}
    </Suspense>
  );
}

interface PlaceholderPageProps {
  onStartTeamWork?: StartTeamWork;
  onOpenTeamExecution?: OpenTeamExecution;
  onOpenAutomationSettings?: (section: "general" | "notifications") => void;
  label: string;
  /** Navigate to another sidebar view (e.g. 自动化 → 管理连接器). */
  onNavigate?: (label: string) => void;
  /** Open a session produced by an automation run record. */
  onOpenSession?: (sessionId: string, cwd?: string) => void;
  /** Navigate to the home page (used after expert summon). */
  onGoHome?: () => void;
  /** Open the custom expert editor after navigating from the conversation rail. */
  createExpertRequested?: boolean;
  onCreateExpertRequestHandled?: () => void;
  onCapabilityBack?: () => void;
  configureConnector?: boolean;
  initialConnectorName?: string;
  /** Start a new task with organization knowledge selected once. */
  onStartOrganizationConversation?: () => void;
  onStartOrganizationExpert?: (agent: AgentEntry) => void;
  /** Surface transient feedback (errors, success toasts). */
  onToast?: (message: string) => void;
  /** Current cwd (for memory workspace scope, projects panel). */
  cwd?: string;
  defaultWorkspaceCwd?: string;
  /** Switch the active workspace (projects panel). */
  onSelectWorkspace?: (cwd: string) => void;
  /** Known working directories for the project picker. */
  workspaces?: WorkspaceInfo[];
  onOpenModelSettings?: () => void;
  /** Current session id (for plugin actions that need a session). */
  sessionId?: string;
  /** 项目页：进入项目（新建会话并注入说明）。 */
  onStartProject?: ComponentProps<typeof ProjectsPanel>["onStartProject"];
  onProjectNavigate?: () => void;
  onProjectViewChange?: ComponentProps<typeof ProjectsPanel>["onViewChange"];
  onShowProjectList?: ComponentProps<typeof ProjectsPanel>["onShowProjectList"];
  onOpenProjectWorkItemSession?: ComponentProps<typeof ProjectsPanel>["onOpenProjectWorkItemSession"];
  /** 项目页：在项目中新建对话（创建真实 EchoAgent 会话）。 */
  onStartProjectConversation?: StartProjectConversation;
  projectModels?: ModelOption[];
  projectDefaultModelId?: string;
  onOpenMeetingMinutes?: () => void;
  onClientSlashCommand?: (invocation: SlashCommandInvocation) => boolean | void | Promise<boolean | void>;
  onRenameSession?: (sessionId: string, title: string, cwd?: string) => Promise<void>;
  onArchiveSession?: (sessionId: string, archived: boolean, cwd?: string) => Promise<void>;
  onDeleteSession?: (sessionId: string, cwd?: string) => Promise<void>;
  /** Native automation lifecycle refresh token. */
  automationRefreshSignal?: number;
  automationNavigation?: AutomationNavigation;
}

/** EchoAgent 功能面板（项目/组织/专家能力/自动化/知识库/插件）。 */
export function PlaceholderPage({
  label,
  onNavigate,
  onOpenSession,
  onGoHome,
  createExpertRequested,
  onCreateExpertRequestHandled,
  onCapabilityBack,
  configureConnector,
  initialConnectorName,
  onStartOrganizationConversation,
  onStartOrganizationExpert,
  onToast,
  cwd,
  defaultWorkspaceCwd,
  onSelectWorkspace,
  workspaces,
  onOpenModelSettings,
  sessionId,
  onStartProject,
  onProjectNavigate,
  onProjectViewChange,
  onShowProjectList,
  onOpenProjectWorkItemSession,
  onStartProjectConversation,
  onStartTeamWork,
  onOpenTeamExecution,
  projectModels,
  projectDefaultModelId,
  onOpenMeetingMinutes,
  onClientSlashCommand,
  onRenameSession,
  onArchiveSession,
  onDeleteSession,
  automationRefreshSignal,
  automationNavigation,
  onOpenAutomationSettings,
}: PlaceholderPageProps) {
  if (label === "项目") {
    return (
      <DeferredPanel>
        <ProjectsPanel
          cwd={cwd}
          onSelectWorkspace={onSelectWorkspace}
          onToast={onToast}
          onStartProject={onStartProject}
          onNavigate={onProjectNavigate}
          onViewChange={onProjectViewChange}
          onShowProjectList={onShowProjectList}
          onStartProjectConversation={onStartProjectConversation}
          onStartTeamWork={onStartTeamWork}
          onOpenTeamExecution={onOpenTeamExecution}
          workspaces={workspaces}
          models={projectModels}
          defaultModelId={projectDefaultModelId}
          onOpenModelSettings={onOpenModelSettings}
          onClientSlashCommand={onClientSlashCommand}
          onOpenKnowledgeBase={() => onNavigate?.("知识库")}
          onOpenMeetingMinutes={onOpenMeetingMinutes ?? (() => onNavigate?.("录音转写"))}
          onOpenOrganization={() => onNavigate?.("组织")}
          onOpenSession={onOpenSession}
          onOpenProjectWorkItemSession={onOpenProjectWorkItemSession}
          onRenameSession={onRenameSession}
          onArchiveSession={onArchiveSession}
          onDeleteSession={onDeleteSession}
          onOpenAutomation={() => onNavigate?.("自动化")}
        />
      </DeferredPanel>
    );
  }

  if (label === "组织") {
    return <DeferredPanel><OrganizationMemoryPanel onToast={onToast} cwd={cwd} onStartConversation={onStartOrganizationConversation} onStartExpert={onStartOrganizationExpert} /></DeferredPanel>;
  }

  if (["专家·技能·连接器", "技能", "连接器"].includes(label)) {
    const initialTab = label === "技能" ? "skills" : label === "连接器" ? "connectors" : "experts";
    return (
      <DeferredPanel>
        <CapabilitySection active={label} onNavigate={onNavigate} onBack={onCapabilityBack}>
          <ExpertsPanel cwd={cwd} onGoHome={onGoHome} onToast={onToast} initialTab={initialTab} hideNavigation
            onOpenSession={onOpenSession}
            onOpenMeetingMinutes={onOpenMeetingMinutes}
            createExpertRequested={createExpertRequested} onCreateExpertRequestHandled={onCreateExpertRequestHandled}
            configureConnector={configureConnector} initialConnectorName={initialConnectorName} />
        </CapabilitySection>
      </DeferredPanel>
    );
  }

  if (label === "自动化") {
    return (
      <DeferredPanel>
        <AutomationPanel
          onOpenSettings={onOpenAutomationSettings}
          onToast={onToast}
          onNavigate={onNavigate}
          onOpenSession={onOpenSession}
          cwd={cwd}
          defaultWorkspaceCwd={defaultWorkspaceCwd}
          refreshSignal={automationRefreshSignal}
          navigation={automationNavigation}
        />
      </DeferredPanel>
    );
  }

  if (label === "插件") {
    return (
      <DeferredPanel>
        <CapabilitySection active={label} onNavigate={onNavigate}>
          <div className="capabilities-content capability-tab">
            <PluginsPanel sessionId={sessionId} onToast={onToast} />
          </div>
        </CapabilitySection>
      </DeferredPanel>
    );
  }

  // 知识库(可插拔源,对齐 EchoAgent knowledge-base-panel)。
  if (label === "知识库") {
    return (
      <DeferredPanel>
        <div className="placeholder-page knowledge-page">
          <KnowledgeBasePanel
            onOpen={(id, url) => {
              const target = url ?? id;
              return /^https?:\/\//i.test(target)
                ? openExternalUrl(target)
                : openLocalPath(target, cwd);
            }}
            onToast={onToast}
          />
        </div>
      </DeferredPanel>
    );
  }

  if (label === "录音转写") {
    return (
      <DeferredPanel>
        <MeetingMinutesPanel
          onToast={onToast}
          onOpenModelSettings={onOpenModelSettings}
        />
      </DeferredPanel>
    );
  }

  // 用量配额(对齐 EchoAgent credit-usage)。
  if (label === "用量统计") {
    return (
      <DeferredPanel>
        <div className="placeholder-page placeholder-page--panel">
          <UsageQuotaPanel />
        </div>
      </DeferredPanel>
    );
  }

  // 通知渠道(对齐 EchoAgent IM 渠道)。
  if (label === "通知渠道") {
    return (
      <DeferredPanel>
        <div className="placeholder-page placeholder-page--panel">
          <NotifyChannelsPanel onToast={onToast} />
        </div>
      </DeferredPanel>
    );
  }

  // 云存储(对齐 EchoAgent 腾讯 Drive)。
  if (label === "云存储") {
    return (
      <DeferredPanel>
        <div className="placeholder-page placeholder-page--panel">
          <CloudStoragePanel onToast={onToast} />
        </div>
      </DeferredPanel>
    );
  }

  // 未注册的路由应该只会由损坏的持久化状态或新旧版本不兼容触发。
  return (
    <div className="placeholder-page">
      <AgentToolIcon size="xl" color="var(--echo-text-tertiary)" />
      <h2 className="placeholder-page__title">无法打开「{label}」</h2>
      <p className="placeholder-page__desc">当前版本未注册该功能路由，请返回首页重试。</p>
      {onGoHome && <button type="button" className="btn btn--primary" onClick={onGoHome}>返回首页</button>}
    </div>
  );
}
