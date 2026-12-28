import { useContext, type ReactNode } from "react";
import { SidebarLayoutContext } from "@/lib/sidebar-layout";
import { PanelRight } from "lucide-react";
import { SidebarToggleIcon, EchoNewTaskIcon, FolderIcon } from "@/foundation/components/Icon/icons";
import { TopbarTitle } from "./TopbarTitle";
import { TopbarActions, type TopbarActionsProps } from "./TopbarActions";
import { SessionArtifactsMenu } from "./SessionArtifactsMenu";
import type { SessionArtifact } from "@/lib/session-artifacts";
import type { PlanEntry } from "@/lib/types";

import type { WorkspaceView } from "@/lib/use-unified-tabs";

export type WorkspaceTarget = WorkspaceView;
export interface SessionNavigationProps {
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  onNewTask?: () => void;
}

export interface ProjectSessionBreadcrumb {
  name: string;
  onOpenProjects: () => void;
  onOpenProject: () => void;
}

export function SessionNavigation({ sidebarCollapsed, onToggleSidebar, onNewTask }: SessionNavigationProps) {
  const layout = useContext(SidebarLayoutContext);
  if (!sidebarCollapsed || layout?.windowNavigationMounted) return null;
  return <>
    {onToggleSidebar && <button type="button" className="main-topbar__btn" aria-label="展开侧边栏"
      aria-expanded={false} aria-controls="app-sidebar" onClick={onToggleSidebar} data-tip="展开侧边栏">
      <SidebarToggleIcon size="md" />
    </button>}
    {onNewTask && <button type="button" className="main-topbar__btn" aria-label="新建任务" data-tip="新建任务" onClick={onNewTask}><EchoNewTaskIcon size="md" /></button>}
  </>;
}

/** One non-scrolling session header. Domain state and workspace navigation stay in ChatView. */
export function SessionHeader({ sessionId, title, onRename, actions, searchable, activeView,
  onView, onToggleWorkspace, onFind, findOpen, navigation, leading, historyDisabled, projectBreadcrumb,
  deliverables = [], allArtifacts = deliverables, onOpenArtifact, onOpenWorkspaceDirectory, onOpenTaskProgress,
  taskProgressHint, planEntries, planText, summaryContainer, projectActions,
}: {
  sessionId: string;
  title: string;
  onRename?: (title: string) => Promise<void>;
  actions?: Omit<TopbarActionsProps, "sessionId" | "title">;
  searchable: boolean;
  activeView: string | null;
  onView: (view: WorkspaceTarget) => void;
  onToggleWorkspace?: () => void;
  onFind: () => void;
  findOpen: boolean;
  navigation?: SessionNavigationProps;
  leading?: ReactNode;
  historyDisabled?: boolean;
  projectBreadcrumb?: ProjectSessionBreadcrumb;
  deliverables?: readonly SessionArtifact[];
  allArtifacts?: readonly SessionArtifact[];
  onOpenArtifact?: (artifact: SessionArtifact) => void;
  onOpenWorkspaceDirectory?: () => void;
  onOpenTaskProgress?: () => void;
  taskProgressHint?: string;
  planEntries?: readonly PlanEntry[];
  planText?: string;
  summaryContainer?: HTMLElement | null;
  projectActions?: ReactNode;
}) {
  const sessionTitle = onRename
    ? <TopbarTitle key={sessionId} title={title} onRename={onRename} />
    : <span className="main-topbar__title" title={title}>{title}</span>;

  return <header className="main-topbar session-header" data-tauri-drag-region>
    <div className="session-header__navigation"><SessionNavigation {...navigation} />{leading}</div>
    {projectBreadcrumb ? (
      <nav className="session-header__project-path" aria-label="项目会话路径">
        <button type="button" className="session-header__project-list" onClick={projectBreadcrumb.onOpenProjects}>
          <FolderIcon size="sm" aria-hidden="true" />
          项目
        </button>
        <span aria-hidden="true">/</span>
        <button type="button" className="session-header__project-name" title={projectBreadcrumb.name} onClick={projectBreadcrumb.onOpenProject}>
          {projectBreadcrumb.name}
        </button>
        <span aria-hidden="true">/</span>
        <span className="session-header__project-current" aria-current="page">{sessionTitle}</span>
      </nav>
    ) : <div className="session-header__identity" data-tauri-drag-region>{sessionTitle}</div>}
    <div className="session-header__actions">
      {projectActions}
      <TopbarActions key={sessionId} sessionId={sessionId} title={title} {...actions} historyDisabled={historyDisabled}
        onFind={searchable ? onFind : undefined} findOpen={findOpen} />
      <SessionArtifactsMenu sessionId={sessionId} deliverables={deliverables} allArtifacts={allArtifacts} onOpenArtifact={onOpenArtifact}
        onOpenWorkspaceDirectory={onOpenWorkspaceDirectory} onOpenTaskProgress={onOpenTaskProgress}
        taskProgressHint={taskProgressHint} planEntries={planEntries} planText={planText} portalContainer={summaryContainer} />
      {!activeView && <button type="button" className="main-topbar__btn session-header__workspace-toggle"
        aria-label="展开工作区" data-tip="展开工作区"
        aria-expanded={false} aria-controls="session-workspace"
        onClick={onToggleWorkspace ?? (() => onView("start"))}>
        <PanelRight size={18} aria-hidden="true" />
      </button>}
    </div>
  </header>;
}
