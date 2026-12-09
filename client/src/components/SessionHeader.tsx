import { useContext, useState, type ReactNode } from "react";
import { SidebarLayoutContext } from "@/lib/sidebar-layout";
import { ArrowLeft, FileText, ListChecks, PanelRight } from "lucide-react";
import { SidebarToggleIcon, EchoNewTaskIcon, FolderIcon } from "@/foundation/components/Icon/icons";
import { TopbarTitle } from "./TopbarTitle";
import { TopbarActions, type TopbarActionsProps } from "./TopbarActions";
import { ActionMenu } from "./ActionMenu";
import type { SessionArtifact } from "@/lib/session-artifacts";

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
  onView, onCloseView, onToggleWorkspace, onFind, findOpen, navigation, leading, historyDisabled, projectBreadcrumb,
  artifacts = [], allArtifacts = artifacts, onOpenArtifact, onOpenTaskProgress,
}: {
  sessionId: string;
  title: string;
  onRename?: (title: string) => Promise<void>;
  actions?: Omit<TopbarActionsProps, "sessionId" | "title">;
  searchable: boolean;
  activeView: string | null;
  onView: (view: WorkspaceTarget) => void;
  onCloseView: () => void;
  onToggleWorkspace?: () => void;
  onFind: () => void;
  findOpen: boolean;
  navigation?: SessionNavigationProps;
  leading?: ReactNode;
  historyDisabled?: boolean;
  projectBreadcrumb?: ProjectSessionBreadcrumb;
  artifacts?: readonly SessionArtifact[];
  allArtifacts?: readonly SessionArtifact[];
  onOpenArtifact?: (artifact: SessionArtifact) => void;
  onOpenTaskProgress?: () => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const completed = allArtifacts.filter(artifact => artifact.status === "completed");
  const empty = completed.length === 0 && !onOpenTaskProgress;
  const visible = showAll ? completed : artifacts;
  const nameOf = (artifact: SessionArtifact) => artifact.path.split(/[\\/]/).pop() || artifact.title;
  const names = new Map<string, number>();
  for (const artifact of visible) names.set(nameOf(artifact), (names.get(nameOf(artifact)) ?? 0) + 1);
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
      <TopbarActions key={sessionId} sessionId={sessionId} title={title} {...actions} historyDisabled={historyDisabled}
        onFind={searchable ? onFind : undefined} findOpen={findOpen} />
      <ActionMenu label="成果与进度" menuLabel={showAll ? "全部成果" : "成果与进度"} resetKey={sessionId}
        contentKey={showAll ? "all-artifacts" : empty ? "empty" : "overview"} onBack={showAll ? () => setShowAll(false) : undefined}
        onOpenChange={open => { if (!open) setShowAll(false); }}
        triggerClassName="main-topbar__btn session-header__artifact-toggle" menuClassName="topbar-actions__menu session-artifacts-menu"
        trigger={<><ListChecks size={18} aria-hidden="true" />{artifacts.length > 0 && <span className="session-header__artifact-count" aria-hidden="true">{artifacts.length > 99 ? "99+" : artifacts.length}</span>}</>}>
        {({ close }) => <>
          {showAll && <button type="button" role="menuitem" className="topbar-actions__item" onClick={() => setShowAll(false)}>
            <ArrowLeft size={15} aria-hidden="true" />返回成果与进度</button>}
          {empty && <div role="menuitem" aria-disabled="true" tabIndex={-1} className="topbar-actions__item session-artifacts-menu__empty">
            暂无成果和任务进度
          </div>}
          {visible.length > 0 && <div className="action-menu__heading">{showAll ? "全部成果" : "成果"}</div>}
          {onOpenArtifact && visible.map(artifact => <button type="button" key={artifact.id} role="menuitem"
            className="topbar-actions__item" title={artifact.path} onClick={() => { close(true); onOpenArtifact(artifact); }}>
            <FileText size={15} aria-hidden="true" />
            <span className="session-artifacts-menu__name">{names.get(nameOf(artifact))! > 1 ? artifact.path : nameOf(artifact)}</span>
          </button>)}
          {!showAll && completed.length > artifacts.length && <button type="button" role="menuitem" className="topbar-actions__item"
            onClick={() => setShowAll(true)}><FileText size={15} aria-hidden="true" />查看全部成果</button>}
          {!showAll && completed.length > 0 && onOpenTaskProgress && <div role="separator" className="action-menu__separator" />}
          {!showAll && onOpenTaskProgress && <button type="button" role="menuitem" className="topbar-actions__item" aria-controls="session-task-progress"
            onClick={() => { close(true); onOpenTaskProgress(); }}><ListChecks size={15} aria-hidden="true" />任务进度</button>}
        </>}
      </ActionMenu>
      <button type="button" className="main-topbar__btn session-header__workspace-toggle"
        aria-label={activeView ? "收起工作区" : "展开工作区"} data-tip={activeView ? "收起工作区" : "展开工作区"}
        aria-expanded={Boolean(activeView)} aria-controls="session-workspace"
        onClick={onToggleWorkspace ?? (() => activeView ? onCloseView() : onView("start"))}>
        <PanelRight size={18} aria-hidden="true" />
      </button>
    </div>
  </header>;
}
