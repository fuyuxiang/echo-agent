import { InlineButton } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Button as MaiaButton } from "@/components/ui/button";
import { ProjectConnectionNotice } from "./ProjectConnectionNotice";
import { captureTeamProjectOperation, projectCollaborationCapabilities, projectCollaborationError, projectConnectionIssue, teamProjectRequest, type OpenTeamExecution, type StartTeamWork, type TeamProject } from "@/lib/team-project-client";
import { loadTeamProjectSnapshot, type CheckedProjectSnapshot } from "@/lib/use-project-workspace";
import { projectVisibleToAccount, recordSharedProjectDeletion, sharedProjectId, useSharedProjectCatalog } from "@/lib/project-sharing";
import { ManagementToolbar } from "./PageToolbar";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { MoreDotsIcon } from "@/foundation/components/Icon/icons";
import { ActionMenuItem, ActionMenu } from "./ActionMenu";
import { flushProjectPersistence, useProjectsStore, type ProjectMeta, type ProjectTab, type RefItem } from "@/stores/projects-store";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { FolderOpen, FolderPlus, X } from "lucide-react";
import {
  ConfigRow,
  RefPickerDialog,
  useProjectPickerOptions,
} from "./project-picker";
import { ProjectDetailView } from "./ProjectDetailView";
import { filesystemPickDirectory, projectsPrepareWorkspace, type PermissionMode } from "@/lib/agent-client";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useUnsavedClose } from "@/lib/use-unsaved-close";
import { useAppDialog } from "./AppDialog";
import type { ModelOption } from "./ModelSelector";
import type { SlashCommandInvocation } from "@/lib/slash-commands";
import type { StartProjectConversation } from "@/lib/project-context";
import type { ProjectViewSelection } from "@/lib/project-view";
import { displayPath } from "@/lib/display-path";
import { basenameOf } from "@/lib/drop-utils";
import { PermissionPicker } from "./PermissionPicker";
import { selectProjectPermissionMode, usePermissionModeStore } from "@/stores/permission-mode-store";

interface ProjectsPanelProps {
  onStartTeamWork?: StartTeamWork;
  onOpenTeamExecution?: OpenTeamExecution;
  cwd?: string;
  onSelectWorkspace?: (cwd: string) => void;
  onToast?: (msg: string) => void;
  onStartProject?: (project: ProjectMeta, expectedPermissionMode: PermissionMode) => void | Promise<void>;
  /** Internal project navigation supersedes pending task-opening requests. */
  onNavigate?: () => void;
  onShowProjectList?: () => void;
  /** Report the visible surface for navigation highlighting only. */
  onViewChange?: (view: ProjectViewSelection | null) => void;
  /** Start a new conversation within a project (creates a real EchoAgent session). */
  onStartProjectConversation?: StartProjectConversation;
  onOpenSession?: (sessionId: string, cwd?: string) => void;
  onOpenProjectWorkItemSession?: (projectId: string, sessionId: string, cwd?: string) => void;
  onRenameSession?: (sessionId: string, title: string, cwd?: string) => Promise<void>;
  onArchiveSession?: (sessionId: string, archived: boolean, cwd?: string) => Promise<void>;
  models?: ModelOption[];
  defaultModelId?: string;
  onOpenModelSettings?: () => void;
  onClientSlashCommand?: (invocation: SlashCommandInvocation) => boolean | void | Promise<boolean | void>;
  onOpenKnowledgeBase?: () => void;
  onOpenMeetingMinutes?: (modelId?: string) => void;
  onOpenOrganization?: () => void;
}

export function ProjectsPanel({
  onStartTeamWork,
  onOpenTeamExecution,
  cwd,
  onToast,
  onStartProject,
  onNavigate,
  onShowProjectList,
  onViewChange,
  onStartProjectConversation,
  onOpenSession,
  onOpenProjectWorkItemSession,
  onRenameSession,
  onArchiveSession,
  models = [],
  defaultModelId,
  onOpenModelSettings,
  onClientSlashCommand,
  onOpenKnowledgeBase,
  onOpenMeetingMinutes,
  onOpenOrganization,
}: ProjectsPanelProps) {
  const catalog = useProjectsStore((s) => s.projects);
  const persisting = useProjectsStore((s) => s.persisting);
  const persistError = useProjectsStore((s) => s.persistError);
  const retryPersist = useProjectsStore((s) => s.retryPersist);
  const rename = useProjectsStore((s) => s.rename);
  const remove = useProjectsStore((s) => s.remove);
  const activeProjectId = useProjectsStore((s) => s.activeProjectId);
  const focusProjectDraft = useProjectsStore((s) => s.focusProjectDraft);
  const activeProjectTab = useProjectsStore((s) => s.activeProjectTab);
  const setActiveProjectId = useProjectsStore((s) => s.setActiveProjectId);
  const panelRequest = useProjectsStore((s) => s.panelRequest);
  const sharedCatalog = useSharedProjectCatalog();
  const account = sharedCatalog.enabled ? sharedCatalog.account : undefined;
  const projects = catalog.filter(project => projectVisibleToAccount(project, account));
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [checkedSnapshot, setCheckedSnapshot] = useState<CheckedProjectSnapshot>();
  const [sharedAttempt, setSharedAttempt] = useState<{ id: string; boundary: number; focusDraft: boolean; tab: ProjectTab; opening: boolean; error?: string }>();
  const [initialTab, setInitialTab] = useState<ProjectTab>("overview");
  const [navigationRequest, setNavigationRequest] = useState(0);
  const [draftFocusRequest, setDraftFocusRequest] = useState(0);
  const projectListHintRef = useRef<HTMLParagraphElement>(null);
  const picker = useProjectPickerOptions(openId ? projects.find(project => project.id === openId)?.cwd : cwd);
  const { requestInput, requestConfirmation, dialog } = useAppDialog(`${sharedCatalog.boundary}:${openId ?? ""}`);
  const navigationRevision = useRef(0);
  const cancelSharedOpen = useCallback(() => {
    ++navigationRevision.current;
    setSharedAttempt(undefined);
  }, []);
  const navigateProject = useCallback((id: string | null, focusDraft = false, tab: ProjectTab = "overview", checked?: CheckedProjectSnapshot) => {
    cancelSharedOpen();
    onNavigate?.();
    setOpenId(id);
    setCheckedSnapshot(checked);
    setInitialTab(tab);
    setNavigationRequest(value => value + 1);
    setDraftFocusRequest(current => focusDraft ? current + 1 : 0);
  }, [cancelSharedOpen, onNavigate]);

  useEffect(() => () => { ++navigationRevision.current; }, []);

  const showProjectList = () => {
    if (onShowProjectList) onShowProjectList();
    else window.requestAnimationFrame(() => projectListHintRef.current?.focus());
  };

  // Auto-open a project when navigated from the sidebar.
  useEffect(() => {
    if (activeProjectId) {
      if (activeProjectId.startsWith("shared:")) void openSharedProject(activeProjectId.slice("shared:".length), focusProjectDraft, activeProjectTab);
      else navigateProject(activeProjectId, focusProjectDraft, activeProjectTab);
      setActiveProjectId(null);
    }
  }, [activeProjectId, activeProjectTab, focusProjectDraft, setActiveProjectId, navigateProject]);

  const sharedById = new Map(sharedCatalog.projects.map(project => [project.id, project]));
  const assertCatalogCurrent = () => {
    if (useOrgSessionStore.getState().boundaryRevision !== sharedCatalog.boundary) {
      throw new Error("组织身份或权限已变化，请重新打开项目后操作");
    }
  };

  const openSharedProject = async (id: string, focusDraft = false, tab: ProjectTab = "overview") => {
    const revision = ++navigationRevision.current;
    const attempt = { id, boundary: sharedCatalog.boundary, focusDraft, tab, opening: true };
    setSharedAttempt(previous => previous?.id === id && previous.boundary === attempt.boundary
      ? { ...attempt, error: previous.error } : attempt);
    try {
      assertCatalogCurrent();
      const identity = captureTeamProjectOperation();
      const snapshot = await loadTeamProjectSnapshot(id, identity);
      if (revision !== navigationRevision.current) return;
      identity.assertCurrent();
      const store = useProjectsStore.getState();
      const existing = store.projects.find(project => projectVisibleToAccount(project, account) && sharedProjectId(project, sharedCatalog.account) === id);
      const local = existing ?? store.add({ name: snapshot.name, sharedProjects: { [sharedCatalog.account]: id }, originShared: { account: sharedCatalog.account, projectId: id } });
      const canEdit = snapshot.role === "admin" || snapshot.role === "collaborator";
      navigateProject(local.id, focusDraft && canEdit, tab, { boundary: attempt.boundary, snapshot });
      if (focusDraft && !canEdit) onToast?.("当前账号只能查看此共享项目。");
    } catch (error) {
      if (revision !== navigationRevision.current || useOrgSessionStore.getState().boundaryRevision !== attempt.boundary) return;
      const message = projectCollaborationError(error) || "打开共享项目失败";
      if (projectConnectionIssue(message) === "deleted") {
        recordSharedProjectDeletion(attempt.boundary, sharedCatalog.account, id);
        cancelSharedOpen();
        onToast?.(message);
      } else setSharedAttempt({ ...attempt, opening: false, error: message });
    }
  };

  const openProject = projects.find((p) => p.id === openId) ?? null;
  useEffect(() => {
    if (!openProject) {
      onViewChange?.(null);
      if (openId && catalog.some(p => p.id === openId)) setOpenId(null);
    }
  }, [onViewChange, openProject, openId, catalog]);
  const handleRename = (name: string, local?: ProjectMeta, sharedId?: string) => {
    const identity = sharedId ? captureTeamProjectOperation() : undefined;
    let confirmedName = name;
    requestInput({
      title: `重命名项目“${name}”`,
      fields: [{ name: "name", label: "项目名称", defaultValue: name, required: true, maxLength: 120 }],
      confirmLabel: "保存",
      validate: ({ name: next }) => {
        const trimmed = next.trim();
        if (trimmed === confirmedName) return "请输入与当前不同的项目名称。";
        return local && projects.some(project => project.id !== local.id && project.name.trim() === trimmed)
          ? "已有同名项目，请使用其他名称。"
          : null;
      },
      action: async ({ name: next }) => {
        const nextName = next.trim();
        if (sharedId && identity) {
          assertCatalogCurrent();
          try {
            const snapshot = await loadTeamProjectSnapshot(sharedId, identity);
            if (snapshot.role !== "admin") throw new Error("只有项目管理员可以重命名共享项目。");
            if (snapshot.name !== nextName) {
              if (snapshot.name !== confirmedName) {
                confirmedName = snapshot.name;
                void sharedCatalog.reload();
                throw new Error(`项目名称已更新为「${snapshot.name}」。如需改为你输入的名称，请再次点击「保存」。`);
              }
              await teamProjectRequest("update", sharedId, { name: nextName, goal: snapshot.goal, expectedRevision: snapshot.revision }, undefined, identity);
            }
            identity.assertCurrent();
          } catch (error) {
            if (projectConnectionIssue(projectCollaborationError(error)) === "deleted") {
              identity.assertCurrent();
              recordSharedProjectDeletion(sharedCatalog.boundary, sharedCatalog.account, sharedId);
            }
            throw error;
          }
          void sharedCatalog.reload();
        }
        if (local) rename(local.id, nextName);
      },
    });
  };

  const startLocalProject = (project: ProjectMeta, returnFocus: HTMLButtonElement | null) => {
    if (!onStartProject) return;
    requestConfirmation({
      title: `为「${project.name}」发起项目任务？`,
      description: <>
        <p>工作目录为{project.cwd ? `「${displayPath(project.cwd)}」` : "自动分配的独立任务目录"}。确认后立即发送项目开场消息。</p>
        <div>任务默认权限 <PermissionPicker inheritTaskDefault showLockedAsText /></div>
      </>,
      confirmLabel: "发起项目任务",
      returnFocus,
      action: () => {
        const permissionMode = selectProjectPermissionMode(usePermissionModeStore.getState());
        if (!permissionMode) throw new Error("请确认任务默认权限后重试。");
        return onStartProject(project, permissionMode);
      },
    });
  };
  const confirmLocalRemoval = (project: ProjectMeta, name: string, sharedRecord: boolean, returnFocus: HTMLButtonElement | null) => {
    requestConfirmation({
      title: sharedRecord ? `移除「${name}」的本机记录？` : `删除项目「${name}」？`,
      description: <>
        {sharedRecord && <p>组织端的共享项目仍可访问。</p>}
        <p>将删除本机的项目任务、设置、讨论和专家工作记忆。{project.assets.length > 0 && `${project.assets.length} 份本机资料副本也将删除。`}</p>
        <p>原文件和执行会话保留。</p>
      </>,
      confirmLabel: sharedRecord ? "移除" : "删除",
      danger: true,
      returnFocus,
      action: async () => {
        await remove(project.id);
        if (sharedRecord) onToast?.("已移除本机记录。组织端的共享项目仍可访问。");
        window.requestAnimationFrame(() => {
          if (!returnFocus?.isConnected) showProjectList();
        });
      },
    });
  };

  const confirmSharedDeletion = (shared: TeamProject, returnFocus: HTMLButtonElement | null) => {
    const { account, boundary } = sharedCatalog;
    const identity = captureTeamProjectOperation();
    let expectedRevision = shared.revision;
    requestConfirmation({
      title: `删除共享项目「${shared.name}」？`,
      description: <>
        <p>所有成员将失去项目、共享任务和资料的访问权限。操作将记入组织审计。</p>
        <p>本机项目记录和资料副本会保留。</p>
      </>,
      confirmLabel: "删除",
      danger: true,
      returnFocus,
      action: async () => {
        assertCatalogCurrent();
        const capabilities = await projectCollaborationCapabilities(identity);
        if (!capabilities.projectDeletion) throw new Error("当前组织服务版本尚不支持删除共享项目，请联系管理员升级后重试。");
        try {
          const result = await teamProjectRequest<{ id: string }>("delete", shared.id, { expectedRevision }, undefined, identity);
          if (result?.id !== shared.id) throw new Error("组织服务未确认项目删除，请重试。");
        } catch (error) {
          const message = projectCollaborationError(error);
          if (projectConnectionIssue(message) !== "deleted") {
            if (message !== "项目已更新，请刷新后重试") throw error;
            const updated = await loadTeamProjectSnapshot(shared.id, identity).catch(snapshotError => {
              if (projectConnectionIssue(projectCollaborationError(snapshotError)) !== "deleted") throw snapshotError;
              return undefined;
            });
            if (updated) {
              if (updated.name !== shared.name) {
                void sharedCatalog.reload();
                throw new Error("项目名称已变化，请关闭此窗口后重新确认。");
              }
              expectedRevision = updated.revision;
              throw new Error("项目刚刚有更新。再次确认可删除最新版本。");
            }
          }
          identity.assertCurrent();
        }

        const keptLocal = recordSharedProjectDeletion(boundary, account, shared.id);
        void sharedCatalog.reload();
        try {
          if (keptLocal) await flushProjectPersistence();
          onToast?.(keptLocal ? "共享项目已删除。本机记录可从左侧项目栏目进入。" : "共享项目已删除。");
        } catch (error) {
          onToast?.(`共享项目已删除。本机关联保存失败，请返回项目入口重试保存：${projectCollaborationError(error)}`);
        }
        window.requestAnimationFrame(() => {
          if (!returnFocus?.isConnected) showProjectList();
        });
      },
    });
  };

  useEffect(() => {
    const store = useProjectsStore.getState();
    if (!panelRequest || store.panelRequest !== panelRequest) return;
    store.setPanelRequest(null);
    if (panelRequest.kind === "create") {
      cancelSharedOpen();
      setCreating(true);
      return;
    }
    if (panelRequest.kind === "delete-shared") {
      if (panelRequest.boundary !== sharedCatalog.boundary) return;
      const shared = sharedById.get(panelRequest.sharedProjectId);
      if (shared?.role !== "admin") return;
      cancelSharedOpen();
      confirmSharedDeletion(shared, panelRequest.returnFocus);
      return;
    }
    const project = projects.find(item => item.id === panelRequest.projectId);
    if (!project) return;
    const sharedId = sharedCatalog.enabled ? sharedProjectId(project, sharedCatalog.account) : undefined;
    const shared = sharedId ? sharedById.get(sharedId) : undefined;
    if (panelRequest.kind === "rename") {
      if (!sharedId || shared?.role === "admin") handleRename(shared?.name ?? project.name, project, sharedId);
    } else {
      const trigger = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
      confirmLocalRemoval(project, shared?.name ?? project.name,
        Boolean(sharedId || project.sharedProjects && Object.keys(project.sharedProjects).length), trigger);
    }
  }, [panelRequest]);

  const createDialog = creating && <CreateProjectDialog
    pickerStartDirectory={cwd}
    onCancel={() => setCreating(false)}
    onConfirm={(saved) => {
      setCreating(false);
      navigateProject(saved.id);
    }}
  />;

  if (openProject) {
    const sharedId = sharedCatalog.enabled ? sharedProjectId(openProject, sharedCatalog.account) : undefined;
    const shared = sharedId ? sharedById.get(sharedId) ?? checkedSnapshot?.snapshot : undefined;
    const sharedRecord = Boolean(sharedId || openProject.sharedProjects && Object.keys(openProject.sharedProjects).length);
    const name = shared?.name ?? openProject.name;
    const start = sharedId && onStartTeamWork && (shared?.role === "admin" || shared?.role === "collaborator")
      ? () => navigateProject(openProject.id, true)
      : !sharedId && onStartProject ? (returnFocus: HTMLButtonElement | null) => startLocalProject(openProject, returnFocus) : undefined;
    return (
      <>
        <ProjectDetailView
          key={openProject.id}
          project={openProject}
          actions={items => <ProjectActions items={items} name={name} onStart={start}
            onRename={!sharedId || shared?.role === "admin" ? () => handleRename(name, openProject, sharedId) : undefined}
            onDelete={returnFocus => confirmLocalRemoval(openProject, name, sharedRecord, returnFocus)}
            onDeleteShared={shared?.role === "admin" ? returnFocus => confirmSharedDeletion(shared, returnFocus) : undefined}
            deleteLabel={sharedRecord ? "移除本机记录" : "删除"} />}
          checkedSnapshot={checkedSnapshot}
          onTeamPublished={() => { void sharedCatalog.reload(); }}
          onStartTeamWork={onStartTeamWork}
          onOpenTeamExecution={onOpenTeamExecution}
          initialTab={initialTab}
          navigationRequest={navigationRequest}
          draftFocusRequest={draftFocusRequest}
          onBack={() => { navigateProject(null); showProjectList(); }}
          onViewChange={onViewChange}
          onToast={onToast}
          onStartConversation={onStartProjectConversation}
          onOpenSession={onOpenSession}
          onOpenProjectWorkItemSession={onOpenProjectWorkItemSession}
          onRenameSession={onRenameSession}
          onArchiveSession={onArchiveSession}
          picker={picker}
          models={models}
          defaultModelId={defaultModelId}
          onOpenModelSettings={onOpenModelSettings}
          onClientSlashCommand={onClientSlashCommand}
          onOpenKnowledgeBase={onOpenKnowledgeBase}
          onOpenMeetingMinutes={onOpenMeetingMinutes}
          onOpenOrganization={onOpenOrganization}
        />
        {createDialog}
        {dialog}
      </>
    );
  }

  return (
    <>
      <section className="management-workspace project-management" aria-label="项目">
        <ManagementToolbar title="项目" />
        <div className="project-management__content">
          {persistError && <div className="project-persist-alert" role="alert">
            <span>项目已保存在本机缓存，但项目文件保存失败，请重试：{persistError}</span>
            <InlineButton type="button" onClick={() => void retryPersist().catch(() => {})} disabled={persisting}>{persisting ? "正在保存…" : "重试保存"}</InlineButton>
          </div>}
          {sharedAttempt?.opening && <p className="project-collaboration-status" role="status">正在连接共享项目…</p>}
          {sharedAttempt?.error ? <ProjectConnectionNotice error={sharedAttempt.error} openingProject loading={sharedAttempt.opening}
            onRetry={() => void openSharedProject(sharedAttempt.id, sharedAttempt.focusDraft, sharedAttempt.tab)} onOpenOrganization={onOpenOrganization} />
            : sharedCatalog.error && <ProjectConnectionNotice error={sharedCatalog.error} loading={sharedCatalog.loading}
              partialResults={sharedCatalog.projects.length > 0} onRetry={() => void sharedCatalog.reload()} onOpenOrganization={onOpenOrganization} />}
          <p className="project-management__hint" ref={projectListHintRef} tabIndex={-1}>从侧边栏打开或新建项目。</p>
        </div>
      </section>
      {createDialog}
      {dialog}
    </>
  );
}

// ============================================================
// Project actions
// ============================================================

function ProjectActions({ items, name, onStart, onRename, onDelete, onDeleteShared, deleteLabel }: {
  name: string;
  items?: { label: string; action: () => void; disabled?: boolean }[];
  onStart?: (returnFocus: HTMLButtonElement | null) => void;
  onRename?: () => void;
  onDelete?: (returnFocus: HTMLButtonElement | null) => void;
  onDeleteShared?: (returnFocus: HTMLButtonElement | null) => void;
  deleteLabel: string;
}) {
  if (!onStart && !onRename && !onDelete && !onDeleteShared) return null;
  return <ActionMenu label={`${name} 更多操作`} menuLabel={`${name} 操作菜单`}
    trigger={<MoreDotsIcon size="sm" />} triggerClassName="pd-btn pd-btn--ghost"
    menuClassName="topbar-actions__menu resource-menu">
    {({ close, triggerRef }) => <>
      {onStart && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => { close(true); onStart(triggerRef.current); }}>发起项目任务</ActionMenuItem>}
      {items?.map(item => <ActionMenuItem type="button" key={item.label} role="menuitem" className="topbar-actions__item"
        disabled={item.disabled} onClick={() => { close(true); item.action(); }}>{item.label}</ActionMenuItem>)}
      {onRename && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => { close(true); onRename(); }}>重命名</ActionMenuItem>}
      {(onDelete || onDeleteShared) && <div className="project-card2__menu-sep" role="separator" />}
      {onDelete && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item resource-action--danger" onClick={() => { close(true); onDelete(triggerRef.current); }}>{deleteLabel}</ActionMenuItem>}
      {onDeleteShared && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item resource-action--danger" onClick={() => { close(true); onDeleteShared(triggerRef.current); }}>删除共享项目</ActionMenuItem>}
    </>}
  </ActionMenu>;
}

// ============================================================
// Create Project Dialog
// ============================================================

function CreateProjectDialog({
  pickerStartDirectory,
  onCancel,
  onConfirm,
}: {
  pickerStartDirectory?: string;
  onCancel: () => void;
  onConfirm: (saved: ProjectMeta) => void;
}) {
  const add = useProjectsStore((s) => s.add);
  const [name, setName] = useState("");
  const [directory, setDirectory] = useState<string>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const directoryButton = useRef<HTMLButtonElement>(null);
  const restoreDirectoryFocus = useRef(false);
  const projectId = useRef<string>();
  const pendingProject = useRef<string>();
  const [instructions, setInstructions] = useState("");
  const [connectors, setConnectors] = useState<RefItem[]>([]);
  const [experts, setExperts] = useState<RefItem[]>([]);
  const [skills, setSkills] = useState<RefItem[]>([]);
  const [pickerFor, setPickerFor] = useState<null | "connectors" | "experts" | "skills">(null);
  const picker = useProjectPickerOptions(directory);
  const busy = saving || pickingDirectory;
  const directoryName = directory ? basenameOf(displayPath(directory).replace(/[\\/]+$/, "")) || "根目录" : "";
  const { requestClose, closeDialog } = useUnsavedClose({
    dirty: Boolean(name || directory || instructions || connectors.length || experts.length || skills.length),
    busy,
    onClose: onCancel,
  });
  const cancel = requestClose;
  const dialogRef = useModalFocus<HTMLFormElement>(true, cancel);

  useLayoutEffect(() => {
    if (busy || !restoreDirectoryFocus.current) return;
    restoreDirectoryFocus.current = false;
    directoryButton.current?.focus();
  }, [busy, directory]);

  const chooseDirectory = async () => {
    if (busy) return;
    setPickingDirectory(true);
    setError("");
    try {
      const selected = await filesystemPickDirectory(pickerStartDirectory);
      if (selected) setDirectory(selected);
    } catch (error) {
      setError(`选择文件夹失败：${String(error).replace(/^Error:\s*/, "")}`);
    } finally {
      restoreDirectoryFocus.current = true;
      setPickingDirectory(false);
    }
  };

  const setPicked = (k: typeof pickerFor, items: RefItem[]) => {
    if (k === "connectors") setConnectors(items);
    else if (k === "experts") setExperts(items);
    else if (k === "skills") setSkills(items);
    setPickerFor(null);
  };

  const submit = async () => {
    if (!name.trim() || busy) return;
    setSaving(true); setError("");
    try {
      const id = projectId.current ??= `proj_${crypto.randomUUID()}`;
      const projectCwd = directory ?? await projectsPrepareWorkspace(id);
      const config = { name: name.trim(), cwd: projectCwd, instructions: instructions.trim() || undefined, connectors, experts, skills };
      if (pendingProject.current) useProjectsStore.getState().updateConfig(pendingProject.current, config);
      else pendingProject.current = add({ ...config, id }).id;
      await flushProjectPersistence();
      const saved = useProjectsStore.getState().projects.find(p => p.id === pendingProject.current);
      if (!saved) throw new Error("项目已被移除，请重新创建");
      onConfirm(saved);
    } catch (e) { setError(`保存项目失败：${String(e).replace(/^Error:\s*/, "")}。输入已保留，可重试保存。`); }
    finally { setSaving(false); }
  };

  return (
    <div className="modal-overlay create-colleague-overlay" onClick={cancel}>
      <form
        ref={dialogRef}
        className="create-colleague-dialog create-project-dialog"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => { e.preventDefault(); void submit(); }}
        role="dialog"
        aria-modal="true"
        aria-label="新建项目"
        tabIndex={-1}
      >
        <div className="create-colleague-header">
          <h3>新建项目</h3>
          <InlineButton type="button" className="create-colleague-close" onClick={cancel} disabled={busy} aria-label="关闭"><X size={18} /></InlineButton>
        </div>

        <div className="create-colleague-body">
          <div className="create-colleague-field">
            <label className="create-colleague-label" htmlFor="create-project-name">项目名称</label>
            <Input embedded
              id="create-project-name"
              type="text"
              className="create-colleague-input"
              value={name}
              maxLength={120}
              required
              disabled={saving}
              onChange={(e) => setName(e.target.value)}
              placeholder="请输入项目名称"
              data-modal-initial-focus
            />
          </div>
          <div className="create-colleague-field">
            <span id="create-project-directory-label" className="create-colleague-label">工作目录 <span className="proj-config-row__opt">（可选）</span></span>
            <div className={`create-project-directory${directory ? " create-project-directory--selected" : ""}`} role="group" aria-labelledby="create-project-directory-label">
              <div className="create-project-directory__summary">
                {directory && <FolderOpen size={17} aria-hidden="true" />}
                <div className="create-project-directory__status" aria-live="polite">
                  {directory ? <span className="create-project-directory__name" title={directoryName}>{directoryName}</span>
                    : <small>留空时自动创建项目目录</small>}
                </div>
                {directory && <InlineButton
                  ref={directoryButton}
                  type="button"
                  className="pd-btn pd-btn--ghost pd-btn--icon create-project-directory__clear"
                  aria-label="清除选择"
                  title="清除选择"
                  disabled={busy}
                  onClick={() => {
                    restoreDirectoryFocus.current = true;
                    setDirectory(undefined);
                    setError("");
                  }}
                ><X size={16} aria-hidden="true" /></InlineButton>}
              </div>
              {!directory && <InlineButton ref={directoryButton} type="button" className="pd-btn create-project-directory__pick" disabled={busy} onClick={() => void chooseDirectory()}>
                <FolderPlus size={16} aria-hidden="true" />
                选择本机文件夹
              </InlineButton>}
            </div>
          </div>
          <div className="create-colleague-field">
            <label className="create-colleague-label" htmlFor="create-project-instructions">项目指令 <span className="proj-config-row__opt">（可选）</span></label>
            <Textarea embedded id="create-project-instructions" className="create-colleague-textarea" value={instructions} maxLength={128000} disabled={saving} onChange={e => setInstructions(e.target.value)} rows={3} placeholder="长期适用的背景、工作规范和输出要求" />
          </div>
          <div className="create-project-capabilities">
            <ConfigRow label="连接器" items={connectors} disabled={busy} onAdd={() => setPickerFor("connectors")} onRemove={(id) => setConnectors((p) => p.filter((x) => x.id !== id))} />
            <ConfigRow label="专家" items={experts} disabled={busy} onAdd={() => setPickerFor("experts")} onRemove={(id) => setExperts((p) => p.filter((x) => x.id !== id))} />
            <ConfigRow label="技能" items={skills} disabled={busy} onAdd={() => setPickerFor("skills")} onRemove={(id) => setSkills((p) => p.filter((x) => x.id !== id))} />
          </div>
          {error && <p role="alert" className="project-inline-error">{error}</p>}
        </div>

        <div className="create-colleague-footer">
          <MaiaButton variant="ghost" type="button" className="btn btn--ghost" onClick={cancel} disabled={busy}>取消</MaiaButton>
          <MaiaButton variant="default" type="submit" className="btn btn--primary" disabled={!name.trim() || busy}>{saving ? "保存中…" : pendingProject.current ? "重试保存" : "创建项目"}</MaiaButton>
        </div>
      </form>

      {closeDialog}
      {pickerFor && (
        <RefPickerDialog
          kind={pickerFor}
          options={picker.options[pickerFor]}
          loading={picker.loading}
          error={picker.error}
          selected={pickerFor === "connectors" ? connectors : pickerFor === "experts" ? experts : skills}
          onCancel={() => setPickerFor(null)}
          onConfirm={(items) => setPicked(pickerFor, items)}
        />
      )}
    </div>
  );
}
