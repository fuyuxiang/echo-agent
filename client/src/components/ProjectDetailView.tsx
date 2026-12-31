import { Button as MaiaButton } from "@/components/ui/button";
import { ProjectExecutionGrant } from "./ProjectExecutionGrant";
import { ProjectParticipantsButton } from "./ProjectParticipantsButton";
import { ProjectTasks } from "./ProjectTasks";
import { ProjectExecutionCard } from "./ProjectExecutionCard";
import { ProjectFileDialog } from "./ProjectFileDialog";
import { ProjectMaterials } from "./ProjectMaterials";
import { ProjectReminderDialog } from "./ProjectReminderDialog";
import { ProjectSettingsDialog, ProjectWorkspaceDialog } from "./ProjectSettingsDialog";
import { ProjectConversationSettingsDialog } from "./ProjectConversationSettingsDialog";
import { ProjectStatus, ProjectActivity, ProjectDecisionsDialog } from "./ProjectWorkspaceSections";
import { ProjectResourcePreview, type ProjectResource } from "./ProjectResourcePreview";
import { ProjectAutomationsDialog, useProjectAutomations } from "./ProjectAutomationsDialog";
import { ProjectQuestionsDialog } from "./ProjectQuestionsDialog";
import { useProjectArtifacts } from "@/lib/use-project-artifacts";
import { isProjectOriginVisible, projectAssetRows, projectReviewOutputs, projectTaskRows, taskDiscussionSource, type UnifiedTask } from "@/lib/project-tasks";
import { projectPublicationLinks } from "@/lib/project-sharing";
import { importProjectOutput, isPersonalProjectDocument } from "@/lib/project-files";
import type { TaskArtifact } from "@/lib/artifact-catalog";
import { orgDownloadDocument } from "@/lib/org-client";
import { FolderOpen, Maximize2, MessagesSquare, Minimize2, Settings, Settings2, SquareCheck, UserPlus, Users } from "lucide-react";
import { useProjectWorkspace, type CheckedProjectSnapshot } from "@/lib/use-project-workspace";
import { useSharedProjectCatalog, useSharedProjectId, projectSharingAccount } from "@/lib/project-sharing";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { isPrivateMemoryLookup, privateMemoryInSharedProject } from "@/lib/private-memory-lookup";
import { canEditTeamProject, captureTeamProjectOperation, projectRoleUnavailable, projectCollaborationCapabilities, PROJECT_DELETED_MESSAGE, teamProjectRequest, type TeamProjectSnapshot, type StartTeamWork, type OpenTeamExecution, type ProjectEchoCapabilities } from "@/lib/team-project-client";
import { findModelDisplayName } from "@/lib/model-presentation";
import { isConfiguredModelId, resolveConfiguredModelId } from "@/lib/model-selection";
import { InlineButton, Button, IconButton } from "./Button";
import { ProjectCatalogNotice } from "./ProjectCatalogNotice";
import { ActionMenuItem, ActionMenu } from "./ActionMenu";
import { useSessionsStore } from "@/stores/sessions-store";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ProjectConnectionNotice } from "./ProjectConnectionNotice";
import {
  useProjectsStore,
  type ProjectMeta,
  type TaskItem,
  type ProjectTab,
  canonicalProjectTab,
  type RefItem,
} from "@/stores/projects-store";
import {
  type ProjectPickerOptions,
  useProjectPickerOptions,
} from "./project-picker";
import { decisionChange, decisionRevision, suggestedProjectDecision } from "@/lib/project-decision";
import { parseProjectMemory } from "@/lib/project-memory";
import { ProjectTaskHome } from "./ProjectTaskHome";
import { ProjectProgress } from "./ProjectProgress";
import { type ModelOption } from "./ModelSelector";
import { ChevronLeftIcon, FolderIcon } from "@/foundation/components/Icon/icons";
import { useAppDialog } from "./AppDialog";
import type { AgentEntry } from "@/lib/types";
import type { SlashCommandInvocation } from "@/lib/slash-commands";
import { useWorkspaceMentions } from "@/lib/use-workspace-mentions";
import { agentFindSessionSummaries, projectAssetsUse, projectAssetsImport, filesystemAttachmentStats, filesystemPickDirectory } from "@/lib/agent-client";
import { reconcileSessionCatalog } from "@/lib/session-catalog";
import { friendlyError, isTaskWorkspaceError } from "@/lib/error-format";
import { draftAttachments } from "@/lib/draft-attachments";
import { draftRevision, touchDraft } from "@/lib/draft-lifecycle";
import { displayPath } from "@/lib/display-path";
import { relativeToWorkspace } from "@/lib/windows-path";
import { hasRelativeWorkspaceMention } from "@/lib/at-commands";
import type { StartProjectConversation } from "@/lib/project-context";
import type { ProjectViewSelection } from "@/lib/project-view";
import { selectProjectPermissionMode, usePermissionModeStore } from "@/stores/permission-mode-store";
import { flushProjectPersistence } from "@/stores/projects-store";
import { ProjectConversation } from "./ProjectConversation";
import { WorkFolderNotice } from "./WorkFolderNotice";
import { ProjectConversationDetails, ProjectGroupDirectoryDialog } from "./ProjectConversationDetails";
import { echoProjectMember, isProjectChatDeliveryUncertain, prepareProjectChatRequest, projectChatReceipt, readProjectChatComposition, sendLocalProjectConversation, useProjectConversation, type ProjectChatAttachment, type ProjectChatAuthor, type ProjectChatDraft, type ProjectChatMessage, type ProjectChatReference } from "@/lib/project-conversation";
import { requirePrivateProjectReview } from "@/lib/project-delivery";
import { isQuotaBlocking, loadQuotaConfig, loadUsage } from "@/lib/usage-quota";
import "@/styles/project-context.css";
import { openWorkBackup } from "@/lib/work-backup";
import { projectTaskState } from "@/lib/project-workspace-model";
import { draftProjectInputs, prepareTaskInputs } from "@/lib/project-task-inputs";
import { ProjectSidePanel, useProjectDrawer, type ProjectPanel } from "./ProjectSidePanel";
import { ProjectGroupSplit } from "./ProjectGroupSplit";
import { useProjectAssignment } from "./ProjectAssignment";
import "@/styles/project-workspace.css";
import "@/styles/project-hub.css";
import "@/styles/project-group-dialogs.css";

export function ProjectDetailView({
  onTeamPublished,
  onStartTeamWork,
  onOpenTeamExecution,
  project,
  actions,
  checkedSnapshot,
  initialTab = "overview",
  initialTaskId,
  onCloseEmbeddedGroup,
  embeddedDrawer,
  onOpenEmbeddedDraft,
  navigationRequest,
  draftFocusRequest,
  onBack,
  onViewChange,
  onToast,
  onStartConversation,
  onOpenSession,
  onRenameSession,
  onOpenProjectWorkItemSession,
  onArchiveSession,
  picker,
  models = [],
  defaultModelId,
  onOpenModelSettings,
  onClientSlashCommand,
  onOpenKnowledgeBase,
  onOpenMeetingMinutes,
  onOpenOrganization,
}: {
  project: ProjectMeta;
  actions?: ReactNode | ((items: { label: string; action: () => void; disabled?: boolean }[]) => ReactNode);
  checkedSnapshot?: CheckedProjectSnapshot;
  onTeamPublished?: (id: string) => void;
  onStartTeamWork?: StartTeamWork;
  onOpenTeamExecution?: OpenTeamExecution;
  initialTab?: ProjectTab;
  initialTaskId?: string;
  onCloseEmbeddedGroup?: () => void;
  embeddedDrawer?: boolean;
  onOpenEmbeddedDraft?: () => void;
  navigationRequest?: number;
  draftFocusRequest?: number;
  onBack: () => void;
  /** Report the visible surface for project navigation. */
  onViewChange?: (view: ProjectViewSelection | null) => void;
  onToast?: (msg: string) => void;
  /** Start a new conversation within this project (creates a real EchoAgent session). */
  onStartConversation?: StartProjectConversation;
  onOpenSession?: (sessionId: string, cwd?: string) => void;
  onOpenProjectWorkItemSession?: (projectId: string, sessionId: string, cwd?: string) => void;
  onRenameSession?: (sessionId: string, title: string, cwd?: string) => Promise<void>;
  onArchiveSession?: (sessionId: string, archived: boolean, cwd?: string) => Promise<void>;
  picker: { options: ProjectPickerOptions; loading: boolean; error: string | null };
  models?: ModelOption[];
  /** Application default, used only by projects that do not yet have a persisted choice. */
  defaultModelId?: string;
  onOpenModelSettings?: () => void;
  onClientSlashCommand?: (invocation: SlashCommandInvocation) => boolean | void | Promise<boolean | void>;
  onOpenKnowledgeBase?: () => void;
  onOpenMeetingMinutes?: (modelId?: string) => void;
  onOpenOrganization?: () => void;
}) {
  // 读最新（交互后 store 更新，父传入的快照可能过期）。
  const live = useProjectsStore((s) => s.projects.find((p) => p.id === project.id)) ?? project;
  const updateConfig = useProjectsStore((s) => s.updateConfig);
  const sharedId = useSharedProjectId(live);
  const sharingAccount = useOrgSessionStore(state => projectSharingAccount(state.session));
  const visibleAssets = useMemo(() => live.assets.filter(asset => isProjectOriginVisible(asset.originShared, sharingAccount, sharedId)), [live.assets, sharingAccount, sharedId]);

  // Keep legacy personal drafts on this device, even when the project is subsequently shared.
  const [teamDraftScope, setTeamDraftScope] = useState<string>();
  const projectScope = sharedId ? `${project.id}:team:${JSON.stringify([sharingAccount, sharedId])}` : project.id;
  // Keep the former published drafts separate. Switching modes must never prefill a public task with a private prompt.
  const teamDraft = !!sharedId && teamDraftScope === projectScope;
  const draftScope = sharedId && !teamDraft ? `${projectScope}:private` : projectScope;
  const draftKey = `project:${draftScope}`;
  const workspaceDraftKey = `project-workspace:${draftScope}`;
  const assetDraftKey = `project-assets:${draftScope}`;
  const modelDraftKey = `project-model:${draftScope}`;
  const projectDraft = useSessionsStore((state) => state.drafts[draftKey] ?? "");
  const workspaceOverride = useSessionsStore((state) => state.drafts[workspaceDraftKey]);
  const taskCwd = workspaceOverride || live.cwd;
  // This early hint handles visible path overlaps. The host also checks the
  // physical directory before binding and again on every project turn.
  const teamWorkspaceOverlap = useProjectsStore(state => !!sharedId && !!taskCwd && state.projects.some(item =>
    item.id !== live.id && !!item.cwd && (relativeToWorkspace(item.cwd, taskCwd) !== null ||
      relativeToWorkspace(taskCwd, item.cwd) !== null)));
  const selectedAssetDraft = useSessionsStore(state => state.drafts[assetDraftKey] ?? "[]");
  let selectedAssetIds: string[] = [];
  try { const parsed: unknown = JSON.parse(selectedAssetDraft); if (Array.isArray(parsed)) selectedAssetIds = parsed.filter((id): id is string => typeof id === "string"); } catch { /* An invalid optional selection never changes the text draft. */ }
  const selectedAssets = visibleAssets.filter(asset => selectedAssetIds.includes(asset.id) && asset.kind === "file" && asset.path);
  const hasInvalidAssetSelection = selectedAssetIds.some(id => !selectedAssets.some(asset => asset.id === id));
  const selectAssets = (ids: string[]) => {
    touchDraft(assetDraftKey);
    useSessionsStore.getState().setDraft(assetDraftKey, ids.length ? JSON.stringify(ids) : "");
  };
  const selectAsset = (id: string, forTeam = false) => {
    const key = `project-assets:${sharedId && !forTeam ? projectScope + ":private" : projectScope}`;
    const store = useSessionsStore.getState();
    let ids: unknown;
    try { ids = JSON.parse(store.drafts[key] || "[]"); } catch { ids = []; }
    touchDraft(key);
    store.setDraft(key, JSON.stringify([...new Set([...(Array.isArray(ids) ? ids.filter(item => typeof item === "string") : []), id])]));
  };
  const prepareProjectAttachments = async (attachments: string[] = [], onReady?: (files: NonNullable<TaskItem["executionInputs"]>) => void) => {
    if (hasInvalidAssetSelection) throw new Error("部分已选项目资料已删除或没有文件，请移除失效选择后重试");
    await flushProjectPersistence();
    const revisions = Object.fromEntries(selectedAssets.flatMap(asset => asset.fileRevision ? [[asset.path!, asset.fileRevision]] : []));
    const paths = selectedAssets.map(asset => asset.path!);
    const granted = !paths.length ? [] : Object.keys(revisions).length
      ? await projectAssetsUse(live.id, paths, undefined, revisions) : await projectAssetsUse(live.id, paths);
    if (sharedId && (currentScope.current !== scopeKey || !mounted.current)) throw new Error("项目已切换，请重新核对本次资料");
    const all = [...new Set([...attachments, ...granted])];
    if (all.length > 20) throw new Error("本次附件与项目资料合计不能超过20个文件");
    if (granted.length !== paths.length) throw new Error("部分项目资料未获授权，请移除后重新选择");
    if (granted.length) {
      const stats = await filesystemAttachmentStats(all);
      if (stats.rejected.length) throw new Error(stats.rejected.map(file => file.reason).join("；"));
      if (stats.files.length !== all.length || stats.files.reduce((bytes, file) => bytes + file.sizeBytes, 0) > 64 * 1024 * 1024) throw new Error("本次附件与项目资料总大小不能超过64MB");
    }
    if (paths.length) {
      const identity = sharedId && selectedAssets.some(a => a.originShared?.documentId) ? captureTeamProjectOperation() : undefined;
      const snapshot = sharedId && identity ? await teamProjectRequest<TeamProjectSnapshot>("snapshot", sharedId, undefined, undefined, identity) : undefined;
      identity?.assertCurrent();
      if (sharedId && (currentScope.current !== scopeKey || !mounted.current)) throw new Error("项目已切换，请重新核对本次资料");
      onReady?.(draftProjectInputs(selectedAssets, sharingAccount, sharedId, snapshot));
    }
    return all;
  };
  const [groupOpen, setGroupOpen] = useState(initialTab === "conversation" || Boolean(onCloseEmbeddedGroup));
  const [groupExpanded, setGroupExpanded] = useState(false);
  const [resourceExpanded, setResourceExpanded] = useState(false);
  const panelsFor = (tab: ProjectTab, taskId?: string): ProjectPanel[] => {
    if (tab === "task" && taskId) return [{ type: "task", id: taskId }];
    if (tab === "activity" && sharedId) return [{ type: "activity" }];
    return tab === "asset" ? [{ type: "materials" }] : [];
  };
  const [panels, setPanels] = useState<ProjectPanel[]>(() => panelsFor(initialTab, initialTaskId));
  // Group dialogs share the back stack without replacing the task or preview underneath.
  const top = panels[panels.length - 1];
  const groupDialog = top?.type === "group" ? top : undefined;
  let panelDepth = panels.length;
  while (panels[panelDepth - 1]?.type === "group") panelDepth--;
  const panel = panels[panelDepth - 1];
  const selectedTaskId = panel?.type === "task" ? panel.id : undefined;
  const tab: ProjectTab = panel?.type === "materials" ? "asset" : panel?.type === "activity" ? "activity"
    : groupOpen ? "conversation" : "overview";
  const [settingsOpen, setSettingsOpen] = useState(initialTab === "settings");
  const [focusDirectory, setFocusDirectory] = useState(false);
  const [workspaceDialog, setWorkspaceDialog] = useState<string>();
  const [remindersOpen, setRemindersOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const narrow = useProjectDrawer(root);
  const [memberRequest, setMemberRequest] = useState<{ id: string }>();
  const [mention, setMention] = useState<{ member: ProjectChatAuthor; text?: string; sequence: number }>();
  const mentionSequence = useRef(0);
  const [scheduleSeed, setScheduleSeed] = useState<{ name: string; prompt: string }>();
  const [decisionTask, setDecisionTask] = useState<UnifiedTask>();
  const pushPanel = (next: ProjectPanel) => setPanels(previous => [...previous.slice(-10), next]);
  const popPanel = () => setPanels(previous => previous.slice(0, -1));
  const closeGroupDialogs = () => setPanels(panels.slice(0, panelDepth));
  const changeView = (next: ProjectTab, taskId?: string) => {
    setPanels(panelsFor(next, taskId));
    if (next === "settings") setSettingsOpen(true);
    if (next === "schedule") { setScheduleSeed(undefined); setAutomationsOpen(true); }
    setTeamDraftScope(undefined);
    setGroupOpen(next === "conversation");
    setGroupExpanded(false);
    setResourceExpanded(false);
  };
  const appliedNavigation = useRef(navigationRequest);
  useEffect(() => {
    if (appliedNavigation.current === navigationRequest) return;
    appliedNavigation.current = navigationRequest;
    changeView(canonicalProjectTab(initialTab), initialTaskId);
  }, [initialTab, initialTaskId, navigationRequest]);
  const [assetFilter, setAssetFilter] = useState<"all" | "reference" | "output">("all");
  const [decisionsOpen, setDecisionsOpen] = useState(false);
  const [decisionSource, setDecisionSource] = useState<ProjectChatMessage>();
  const [selectedDecision, setSelectedDecision] = useState<string>();
  const [libraryTab, setLibraryTab] = useState<"memory" | "documents">("memory");
  const [libraryAttach, setLibraryAttach] = useState(false);
  const [librarySharedId, setLibrarySharedId] = useState<string>();
  const [taskSource, setTaskSource] = useState<ComponentProps<typeof ProjectTasks>["createFromMessage"]>();
  const [localDiscussion, setLocalDiscussion] = useState(false);
  const [focusMessage, setFocusMessage] = useState<string>();
  const [sourceRequest, setSourceRequest] = useState<{ id: string; scope: string }>();
  const [automationsOpen, setAutomationsOpen] = useState(initialTab === "schedule");
  const [questionsOpen, setQuestionsOpen] = useState(false);
  const [localFocus, setLocalFocus] = useState(0);
  const organizationBoundary = useOrgSessionStore(state => state.boundaryRevision);
  const deletedSharedId = live.deletedSharedProjects?.[sharingAccount];
  const sharingDeleted = !sharedId && Boolean(deletedSharedId);
  const scopeKey = JSON.stringify([live.id, sharingAccount, sharedId, organizationBoundary]);
  const [inviting, setInviting] = useState<string>();
  const [pinned, setPinned] = useState<{ scope: string; id: string; revision: string | number }>();
  const pin = !teamDraft && pinned?.scope === scopeKey ? pinned : undefined;
  const currentScope = useRef(scopeKey); currentScope.current = scopeKey;
  const workspaceScope = JSON.stringify([scopeKey, workspaceDraftKey]);
  const currentWorkspaceScope = useRef(workspaceScope); currentWorkspaceScope.current = workspaceScope;
  const resource = panel?.type === "resource" ? panel : undefined;
  const openResource = (value: ProjectResource, fromLocalDiscussion = false) => {
    const remote = Boolean(value.asset?.remote);
    if (remote && organizationBoundary !== useOrgSessionStore.getState().boundaryRevision) return;
    setResourceExpanded(false);
    pushPanel({ type: "resource", value, localDiscussion: fromLocalDiscussion,
      organization: remote ? captureTeamProjectOperation() : undefined });
  };
  const previousScope = useRef(scopeKey);
  useLayoutEffect(() => {
    if (scopeKey === previousScope.current) return;
    previousScope.current = scopeKey;
    setPanels([]); setSettingsOpen(false); setWorkspaceDialog(undefined); setRemindersOpen(false); setDecisionsOpen(false); setAutomationsOpen(false);
    setQuestionsOpen(false); setTaskSource(undefined); setFocusMessage(undefined); setSourceRequest(undefined);
    setMemberRequest(undefined); setMention(undefined); setScheduleSeed(undefined); setDecisionTask(undefined);
    setPinned(undefined); setLocalDiscussion(false); setTeamDraftScope(undefined);
    setGroupOpen(Boolean(onCloseEmbeddedGroup)); setGroupExpanded(false); setResourceExpanded(false);
    setSendError(null); setWorkspaceError(undefined); setComposerExpert(null);
  }, [scopeKey]);
  useEffect(() => {
    // Upgrade the old localStorage association without modifying any source data.
    if (sharedId && live.sharedProjects?.[sharingAccount] !== sharedId) {
      void useProjectsStore.getState().linkSharedProject(live.id, sharingAccount, sharedId).catch(error => onToast?.(`协作关联待保存：${String(error)}`));
    }
  }, [sharedId, live.id, sharingAccount, live.sharedProjects, onToast]);
  const workspace = useProjectWorkspace(sharedId, checkedSnapshot);
  const pinnedDecision = pin && (sharedId ? workspace.snapshot?.decisions : live.decisions)?.find(
    d => d.id === pin.id && d.status === "active" && decisionRevision(d) === pin.revision);
  useLayoutEffect(() => {
    if (sharedId && !workspace.snapshot) {
      setPanels(stack => stack.some(p => p.type === "resource" && p.organization) ? [] : stack);
    }
  }, [sharedId, workspace.snapshot]);
  const members = workspace.snapshot?.members ?? (sharedId ? undefined : [{ userId: "self", displayName: "我" }]);
  const { artifacts, error: outputError, refresh: refreshOutputs } = useProjectArtifacts(live);
  const visibleTasks = useMemo(() => live.tasks.filter(task => isProjectOriginVisible(task.originShared, sharingAccount, sharedId)), [live.tasks, sharingAccount, sharedId]);
  const foreignSessions = useMemo(() => new Set([...live.conversations, ...live.tasks]
    .filter(item => !isProjectOriginVisible(item.originShared, sharingAccount, sharedId))
    .map(item => item.sessionId)), [live.conversations, live.tasks, sharingAccount, sharedId]);
  const outputs = useMemo(() => artifacts.filter(output => !foreignSessions.has(output.sessionId)), [artifacts, foreignSessions]);
  const automation = useProjectAutomations(live);
  const openProjectSession = (id: string, cwd?: string) => {
    const actualCwd = useSessionsStore.getState().independent.find(s => s.sessionId === id)?.cwd ?? cwd ?? live.cwd;
    if (onOpenProjectWorkItemSession) onOpenProjectWorkItemSession(live.id, id, actualCwd);
    else onOpenSession?.(id, actualCwd);
  };
  const actorId = useOrgSessionStore(state => state.session?.user?.id);
  const summaries = useSessionsStore(state => state.independent);
  const sessions = useMemo(() => new Map(summaries.map(s => [s.sessionId, s])), [summaries]);
  const rows = useMemo(() => projectTaskRows(live, workspace.snapshot, sharingAccount,
    projectPublicationLinks(live.id, sharingAccount, sharedId).tasks, actorId, sharedId, summaries),
    [live, workspace.snapshot, sharingAccount, actorId, sharedId, summaries]);
  const status = (row: UnifiedTask) => projectTaskState(row, row.sessionId ? sessions.get(row.sessionId) : undefined);
  const rowIndex = useMemo(() => new Map(rows.flatMap(row => [[row.id, row] as const, ...(row.remote ? [[row.remote.id, row] as const] : [])])), [rows]);
  const projectSessionIds = useMemo(() => JSON.stringify([...new Set([
    ...live.conversations.map(item => item.sessionId),
    ...live.plans.map(item => item.sessionId),
    ...rows.map(item => item.sessionId),
  ].filter((id): id is string => !!id && !foreignSessions.has(id)))].sort()), [live.conversations, live.plans, rows, foreignSessions]);
  const [sessionStatusAttempt, setSessionStatusAttempt] = useState(0);
  const [sessionStatusError, setSessionStatusError] = useState<string>();
  useEffect(() => {
    let active = true;
    const store = useSessionsStore.getState();
    const present = new Set(store.independent.filter(entry => entry.status).map(entry => entry.sessionId));
    const ids = (JSON.parse(projectSessionIds) as string[])
      .filter(id => !present.has(id) && !store.deletedSessionIds.includes(id));
    setSessionStatusError(undefined);
    if (!ids.length) return;
    const load = async () => {
      for (let offset = 0; offset < ids.length && active; offset += 200) {
        const before = useSessionsStore.getState().independent;
        const summaries = await agentFindSessionSummaries(ids.slice(offset, offset + 200));
        if (!active) return;
        const latest = useSessionsStore.getState();
        const reconciled = reconcileSessionCatalog(summaries, before, latest.independent);
        latest.mergeSessions(reconciled);
        useProjectsStore.getState().reconcileSessionArchiveStates(reconciled);
      }
    };
    void load().catch(error => {
      if (active) setSessionStatusError(friendlyError(error));
    });
    return () => { active = false; };
  }, [projectSessionIds, scopeKey, sessionStatusAttempt]);
  const persisting = useProjectsStore(state => state.persisting);
  const toggleContext = () => setPanels(panel?.type === "overview" ? [] : [{ type: "overview" }]);
  const startTeamDraft = () => { changeView(groupVisible && chatSharedId ? "conversation" : "task"); setTeamDraftScope(projectScope); setLocalFocus(n => n + 1); };
  const openTask = (id: string) => {
    const row = rowIndex.get(id) ?? rowIndex.get(id.replace(/^shared:/, ""));
    if (!row) { onToast?.("任务已移除或当前不可访问。"); return; }
    if (selectedTaskId !== row.id) {
      pushPanel({ type: "task", id: row.id });
    }
  };
  const startDraft = () => {
    if (onOpenEmbeddedDraft) onOpenEmbeddedDraft();
    else { changeView(groupVisible && chatSharedId ? "conversation" : "overview"); setLocalFocus(n => n + 1); }
  };
  const showFiles = (filter: "all" | "reference" | "output" = "all") => {
    setAssetFilter(filter); setPanels([{ type: "materials" }]);
  };
  const preparePrivateDraft = (prompt: string) => {
    const key = `project:${sharedId ? projectScope + ":private" : projectScope}`;
    const drafts = useSessionsStore.getState();
    const existing = drafts.drafts[key] ?? "";
    if (existing.trim() && !existing.includes(prompt)) {
      requestConfirmation({
        title: "追加到已有草稿？", description: "保留已有的个人草稿，并在末尾追加这项任务。", confirmLabel: "追加到草稿",
        action: () => {
          if (currentScope.current !== scopeKey || useSessionsStore.getState().drafts[key] !== existing) throw new Error("草稿已更改，请重新核对。");
          touchDraft(key); drafts.setDraft(key, `${existing}\n\n${prompt}`); startDraft();
        },
      });
    } else {
      if (!existing.trim()) { touchDraft(key); drafts.setDraft(key, prompt); }
      startDraft();
    }
  };
  const useOutput = async (output: TaskArtifact, forTeam = false) => {
    const scope = scopeKey;
    const fromSharedRun = workspace.snapshot?.runs?.some(run => run.sessionId === output.sessionId);
    const asset = await importProjectOutput(live.id, output, sharedId && fromSharedRun ? { account: sharingAccount, projectId: sharedId } : undefined);
    if (currentScope.current !== scope) return;
    if (asset) { selectAsset(asset.id, forTeam); forTeam ? startTeamDraft() : startDraft(); }
  };
  const useResource = async (chosen: ProjectResource, forTeam = false) => {
    const scope = scopeKey;
    if (chosen.output) return useOutput(chosen.output, forTeam);
    const row = chosen.asset;
    let asset = row.local;
    const currentRemote = row.remote && asset?.sharedAssets?.[sharingAccount]?.documentId === row.remote.id;
    if (row.remote && !currentRemote) {
      const identity = captureTeamProjectOperation();
      const path = await orgDownloadDocument(row.remote.id, false, row.name, identity.expectedGeneration);
      identity.assertCurrent(); if (!path) return;
      await flushProjectPersistence();
      identity.assertCurrent();
      const imported = await projectAssetsImport(live.id, [path]);
      identity.assertCurrent();
      useProjectsStore.getState().addAssets(live.id, imported.map(file => ({ ...file, originShared: { account: sharingAccount, projectId: sharedId ?? "", documentId: row.remote!.id } })));
      asset = useProjectsStore.getState().projects.find(p => p.id === live.id)?.assets.find(a => a.path === imported[0]?.path);
      if (asset && sharedId) await useProjectsStore.getState().linkSharedAsset(live.id, asset.id, sharingAccount, { projectId: sharedId, documentId: row.remote.id, familyId: row.remote.familyId });
      identity.assertCurrent();
    }
    if (currentScope.current !== scope) return;
    if (!asset?.path || asset.kind !== "file") throw new Error("当前资料不是可引用的文件");
    selectAsset(asset.id, forTeam); forTeam ? startTeamDraft() : startDraft();
  };
  // Composer 失败原因。Composer 内部不持有"失败 alert",必须由调用方展示,
  // 否则用户看到"按了发送但什么都没发生"。
  const [sendError, setSendError] = useState<string | null>(null);
  const [workspaceError, setWorkspaceError] = useState<{ scope: string; cwd?: string; message: string }>();
  const workspaceMessage = workspaceError?.scope === workspaceScope && workspaceError.cwd === taskCwd ? workspaceError.message : undefined;
  const [composerExpert, setComposerExpert] = useState<AgentEntry | null>(null);
  const { requestConfirmation, requestInput, dialog } = useAppDialog(scopeKey);
  const sharedDraft = useRef<{ text: string; taskId: string; sharedId: string; account: string }>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const projectPermissionMode = usePermissionModeStore(selectProjectPermissionMode);
  useEffect(() => {
    // The embedded group has no new-task permission picker to load the default.
    if (!onCloseEmbeddedGroup || !onStartTeamWork) return;
    const {projectPermissionRead, refreshProjectPermission} = usePermissionModeStore.getState();
    if (!projectPermissionRead || projectPermissionRead.phase==="failed") void refreshProjectPermission();
  }, [!!onCloseEmbeddedGroup, !!onStartTeamWork, organizationBoundary]);
  const mentionCandidates = useWorkspaceMentions(taskCwd);
  const draftModelOverride = useSessionsStore(state => state.drafts[modelDraftKey]);
  const projectModelId = live.defaultModelId
    ? isConfiguredModelId(models, live.defaultModelId) ? live.defaultModelId : undefined
    : resolveConfiguredModelId(models, defaultModelId);
  const draftModelId = draftModelOverride
    ? isConfiguredModelId(models, draftModelOverride) ? draftModelOverride : undefined
    : projectModelId;
  const unavailableModelId = !draftModelId ? draftModelOverride || live.defaultModelId : undefined;
  const unavailableModelMessage = unavailableModelId
    ? `${draftModelOverride ? "所选模型" : "原项目模型"}「${findModelDisplayName(models, unavailableModelId)}」已不可用，请重新选择。`
    : undefined;

  const chatSharedId = localDiscussion ? undefined : sharedId;
  const sharedChatScope = scopeKey;
  const localChatScope = `local:${live.id}`;
  const chatScope = chatSharedId ? sharedChatScope : localChatScope;
  const chatDraftKey = chatSharedId ? `project-chat:${sharingAccount}:${chatSharedId}` : `project-chat:${live.id}`;
  const compositionKey = `${chatDraftKey}:composition`;
  const composition = useSessionsStore(state => state.drafts[compositionKey]);
  const chatDraft = useSessionsStore(state => state.drafts[chatDraftKey] ?? "");
  const chatAttachmentsKey = `${chatDraftKey}:attachments`;
  const chatAttachmentsRaw = useSessionsStore(state => state.drafts[chatAttachmentsKey] ?? "[]");
  let chatAttachments: ProjectChatAttachment[] = [];
  try {
    const parsed: unknown = JSON.parse(chatAttachmentsRaw);
    if (Array.isArray(parsed)) chatAttachments = parsed.filter(item => typeof item?.id === "string" && typeof item?.title === "string");
  } catch { /* A malformed cached attachment list does not change the text draft. */ }
  const useChatTab = groupOpen;
  const settingsProjectId = sharedId;
  const [conversationSupport, setConversationSupport] = useState<{ scope: string; supported?: boolean; files?: boolean; taskFiles?: boolean; replyFiles?: boolean; echo?: ProjectEchoCapabilities; settings?: boolean; unread?: boolean; automaticMemory?: boolean; error?: string }>();
  const [sharedSettingsOpen, setSharedSettingsOpen] = useState<string>();
  const [supportAttempt, setSupportAttempt] = useState(0);
  const sharedSnapshotAvailable = Boolean(workspace.snapshot);
  useEffect(() => {
    if (!sharedId || !sharedSnapshotAvailable) return;
    let current = true;
    const identity = captureTeamProjectOperation();
    setConversationSupport({ scope: sharedChatScope });
    void projectCollaborationCapabilities(identity).then(async caps => {
      if (!current) return;
      if (caps.projectEchoMainOnly && caps.documentPlanVersion === 1 && caps.projectEchoAnalysis && caps.projectEchoDocuments) {
        const documentSettings = await teamProjectRequest<import("@/lib/team-project-client").ProjectConversationSettings>(
          "conversationSettings", sharedId, undefined, undefined, identity).catch(() => undefined);
        if (!current) return;
        caps = { ...caps, documentSettings };
      }
      identity.assertCurrent();
      setConversationSupport({ scope: sharedChatScope, supported: caps.projectConversation === true, files: caps.projectChatFiles === true,
        replyFiles:caps.projectTaskReplyFiles === true,
        taskFiles: caps.projectTaskChatFiles === true && caps.executionLeases === true && caps.assignmentBatches === true,
        echo: caps, settings: caps.projectConversationSettings === true, unread: caps.projectUnread === true, automaticMemory: caps.automaticProjectMemory === true });
    }).catch(error => {
      if (current) setConversationSupport({ scope: sharedChatScope, error: String(error).replace(/^Error:\s*/, "") });
    });
    return () => { current = false; };
  }, [sharedId, sharedChatScope, sharedSnapshotAvailable, supportAttempt]);
  const capability = conversationSupport?.scope === sharedChatScope ? conversationSupport : undefined;
  const taskChatFilesEnabled = !!chatSharedId && capability?.taskFiles === true && workspace.snapshot?.projectTaskChatFiles === true;
  const sharedSettingsEnabled = Boolean(sharedId && sharedSnapshotAvailable && capability?.settings);
  const openSharedSettings = sharedSettingsEnabled ? () => setSharedSettingsOpen(sharedChatScope) : undefined;
  const conversationEnabled = !chatSharedId || (sharedSnapshotAvailable && capability?.supported === true);
  const conversation = useProjectConversation({ projectId: live.id, sharedId: chatSharedId, scope: chatScope, enabled: conversationEnabled, poll: useChatTab && conversationEnabled, modelId: projectModelId });
  const refreshChat = conversation.refresh;
  useEffect(() => {
    if (useChatTab && !chatSharedId) void refreshChat(true);
  }, [live.assets, refreshChat, useChatTab, chatSharedId]);
  const canSendChat = conversationEnabled && (!chatSharedId || canEditTeamProject(workspace.snapshot?.role));
  const chatHumans: ProjectChatAuthor[] = (chatSharedId ? members ?? [] : [{ userId: "self", displayName: "我" }]).filter(member => !("status" in member) || member.status === "active").map(member => ({ id: member.userId, name: member.displayName, kind: "human" }));
  const chatMembers = [...chatHumans, echoProjectMember, ...conversation.experts.filter(expert => expert.mode !== "paused").map(expert => ({ id: expert.id, name: expert.name, kind: "expert" as const }))];
  const memberDetails = Object.fromEntries([
    ...(chatSharedId ? workspace.snapshot?.members ?? [] : []).map(member => [member.userId, `@${member.username}`]),
    ...conversation.experts.filter(expert => expert.role).map(expert => [expert.id, expert.role!]),
  ]);
  const assets = useMemo(() => projectAssetRows(live, workspace.snapshot, sharingAccount,
    projectPublicationLinks(live.id, sharingAccount, sharedId).assets, sharedId), [live, workspace.snapshot, sharingAccount, sharedId]);
  const documentRows = chatSharedId ? assets : projectAssetRows(live, null, sharingAccount);
  const canUseLocalDocument = (asset: typeof live.assets[number]) => isPersonalProjectDocument(asset)
    && (!conversation.localDocumentIds || conversation.localDocumentIds.includes(asset.id));
  const chatDocuments = documentRows.flatMap<ProjectChatAttachment>(row => chatSharedId
    ? row.remote ? [{ id: row.remote.id, title: row.name, version: row.remote.version }] : []
    : row.local?.kind === "file" && canUseLocalDocument(row.local) ? [{ id: row.local.id, title: row.name }] : []);
  const chatDecisions = chatSharedId ? workspace.snapshot?.decisions ?? [] : live.decisions ?? [];
  const scopeAtRender = useRef(chatScope);
  scopeAtRender.current = chatScope;
  const reviewedSend = useRef<{ scope: string; previous: string; fingerprint: string }>();
  useEffect(() => { reviewedSend.current = undefined; }, [chatScope, useChatTab]);
  const setChatAttachments = (attachments: ProjectChatAttachment[]) => {
    touchDraft(chatAttachmentsKey);
    useSessionsStore.getState().setDraft(chatAttachmentsKey, attachments.length ? JSON.stringify(attachments) : "");
  };
  const openChatLibrary = (mode: "memory" | "documents", attach = false, decision?: string, source?: ProjectChatMessage) => {
    setLibrarySharedId(chatSharedId);
    setLibraryTab(mode); setLibraryAttach(attach); setSelectedDecision(decision); setDecisionSource(source); setDecisionsOpen(true);
  };
  const closeChatLibrary = () => { setDecisionTask(undefined); setDecisionsOpen(false); setDecisionSource(undefined); setSelectedDecision(undefined); };
  const addChatAttachment = (item: ProjectChatAttachment) => {
    if (chatAttachments.some(attachment => attachment.id === item.id)) { closeChatLibrary(); return; }
    if (chatAttachments.length >= 10) { onToast?.("一条消息最多添加 10 份资料。"); return; }
    setChatAttachments([...chatAttachments, item]);
    closeChatLibrary();
  };
  const openChatDocument = (id: string) => {
    const row = documentRows.find(item => chatSharedId ? item.remote?.id === id : item.local?.id === id && canUseLocalDocument(item.local));
    if (row) { openResource({ asset: row }, !chatSharedId); return; }
    onToast?.("此资料已移除、版本已更新或当前无权访问。");
  };
  const sendChat = async (draft: ProjectChatDraft, planning = false) => {
    const store = useSessionsStore.getState();
    const key = `${chatDraftKey}:request`;
    const textRevision = draftRevision(chatDraftKey);
    const compositionRevision = draftRevision(compositionKey);
    const attachmentRevision = draftRevision(chatAttachmentsKey);
    const previous = store.drafts[key];
    const {previousId, retry, uncertain, fingerprint, message, receipt, pendingReceipt} =
      prepareProjectChatRequest(draft, previous, chatSharedId ? undefined : projectModelId, planning);
    const assertSharedScope = () => {
      if (!mounted.current || scopeAtRender.current !== chatScope || organizationBoundary !== useOrgSessionStore.getState().boundaryRevision) {
        throw new Error("组织身份或项目已切换，本次修改尚未发送。");
      }
    };
    if (chatSharedId) {
      assertSharedScope();
      // Team history does not expose request IDs. Never replay the old
      // payload to find out whether a lost acknowledgement meant success.
      const checked = reviewedSend.current;
      if (previous && uncertain && !retry &&
        (checked?.scope !== chatScope || checked.previous !== previous || checked.fingerprint !== fingerprint)) {
        reviewedSend.current = undefined;
        const refreshed = await conversation.refresh(true);
        assertSharedScope();
        if (!refreshed || useSessionsStore.getState().drafts[key] !== previous) {
          throw new Error("暂时无法核对上次消息。本次修改尚未发送，请刷新历史记录后重试。");
        }
        reviewedSend.current = {scope:chatScope, previous, fingerprint};
        throw new Error("上次消息可能已送达，已刷新历史记录。本次修改尚未发送，请核对记录，确认后再次点击发送。");
      }
      reviewedSend.current = undefined;
    }
    if (!chatSharedId) await flushProjectPersistence();
    // The team endpoint performs its own transactional lookup by request ID.
    // The local lookup must never resend an old search just to check its status.
    const committed = !chatSharedId && previousId ? await projectChatReceipt(live.id, previousId) : null;
    if (useSessionsStore.getState().drafts[key] !== previous) throw new Error("项目消息已变化，请核对后重试。");
    if (committed && (!retry || committed.retracted || committed.text !== draft.text)) {
      store.setDraft(key, "");
      await conversation.refresh(true);
      throw new Error("上次消息已保存。当前修改尚未发送，请核对历史记录后再发送。");
    }
    const allowReplies = !planning && (Boolean(chatSharedId) || !isQuotaBlocking(loadUsage(), loadQuotaConfig()));
    if (!committed && !planning && !allowReplies && draft.mentionIds.length && !retry) {
      throw new Error("已达到本机 Token 限额。请在「用量统计」调整限额，或取消提及后发送消息。");
    }
    // Persist uncertain status before dispatch so a restart cannot silently
    // turn an interrupted team request into a new send.
    const inFlight = chatSharedId ? pendingReceipt : receipt;
    if (!store.persistSendReceipt(key, inFlight)) {
      throw new Error("发送记录未能保存，消息尚未发送。草稿已保留，请检查本机存储空间后重试。");
    }
    let sent: ProjectChatMessage | undefined;
    try {
      sent = committed ?? await conversation.send(message, allowReplies);
    } catch (error) {
      if (chatSharedId && !(uncertain && retry) && !isProjectChatDeliveryUncertain(error)
        && organizationBoundary === useOrgSessionStore.getState().boundaryRevision
        && useSessionsStore.getState().drafts[key] === inFlight) {
        store.setDraft(key, receipt);
      }
      throw error;
    }
    if (committed) await conversation.refresh(true);
    const latest = useSessionsStore.getState();
    if (latest.drafts[key] !== inFlight) return sent;
    // A tab switch can unmount the composer before a reply or a task-only
    // message is acknowledged. Consume the persisted composition here, too.
    if (draftRevision(chatDraftKey) === textRevision && (latest.drafts[chatDraftKey] ?? "").trim() === draft.text
      && draftRevision(compositionKey) === compositionRevision && latest.drafts[compositionKey] === composition) {
      latest.setDraft(compositionKey, "");
      latest.setDraft(chatDraftKey, "");
    }
    if (draftRevision(chatAttachmentsKey) === attachmentRevision) setChatAttachments(chatAttachments.filter(item => !draft.attachmentIds?.includes(item.id)));
    latest.setDraft(key, "");
    return sent;
  };
  const retryChatReply = (id: string) => {
    if (!chatSharedId && isQuotaBlocking(loadUsage(), loadQuotaConfig())) {
      return Promise.reject(new Error("已达到本机 Token 限额，请在「用量统计」调整后重试。"));
    }
    return conversation.retryReply(id);
  };
  const openChatSource = (id: string, shared = Boolean(chatSharedId)) => {
    if (shared && !sharedId) return;
    setLocalDiscussion(!shared);
    changeView("conversation");
    setFocusMessage(undefined);
    setSourceRequest({ id, scope: shared ? sharedChatScope : localChatScope });
  };
  useEffect(() => {
    if (!sourceRequest || sourceRequest.scope !== chatScope || !useChatTab || !conversationEnabled) return;
    let active = true;
    void conversation.findMessage(sourceRequest.id).then(found => {
      if (!active) return;
      if (found) setFocusMessage(sourceRequest.id);
      else onToast?.("来源消息已移除或当前不可访问。");
    }).catch(error => { if (active) onToast?.(friendlyError(error)); }).finally(() => { if (active) setSourceRequest(undefined); });
    return () => { active = false; };
  }, [sourceRequest, chatScope, useChatTab, conversationEnabled]);
  const openChatReference = (reference: ProjectChatReference) => {
    if (reference.kind === "decision") openChatLibrary("memory", false, reference.id);
    if (reference.kind === "document") openChatDocument(reference.id);
    if (reference.kind === "task") openTask(reference.id);
    if (reference.kind === "message") void openChatSource(reference.id);
  };
  const editChatMessage = (message: ProjectChatMessage) => {
    if (!message.revision) return;
    requestInput({
      title: "编辑项目消息",
      description: "修改后，依赖旧消息内容的 AI 回复将标记为过时。",
      fields: [{ name: "text", label: "消息内容", defaultValue: message.text, required: true, multiline: true, maxLength: 8000 }],
      confirmLabel: "保存修改",
      action: values => conversation.rewriteMessage(message.id, message.revision!, values.text.trim()),
    });
  };
  const retractChatMessage = (message: ProjectChatMessage) => {
    if (!message.revision) return;
    requestConfirmation({
      title: "撤回这条项目消息？",
      description: "讨论中保留撤回标记，相关回复不再作为项目依据。",
      danger: true,
      confirmLabel: "撤回",
      action: () => conversation.rewriteMessage(message.id, message.revision!),
    });
  };
  const chatRows = useMemo(() => rows.filter(row => chatSharedId ? !!row.remote : !!row.local && !row.local.originShared
    && row.local.scope !== "shared" && (row.private || row.local.localTaskSource)), [rows, chatSharedId]);
  const taskOptions = useMemo(() => chatRows.map(row => ({
    id: chatSharedId ? row.remote!.id : row.id, title: chatSharedId ? row.title : row.local!.title,
  })), [chatRows, chatSharedId]);
  const chatMessages = useMemo(() => {
    const byMessage = new Map<string, ProjectChatReference[]>();
    const link = (id: string, ref: ProjectChatReference) => {
      const items = byMessage.get(id) ?? [];
      items.push(ref);
      byMessage.set(id, items);
    };
    for (const row of chatRows) {
      const source = taskDiscussionSource(chatSharedId ? row : { ...row, remote: undefined }, sharingAccount, sharedId);
      const ids = new Set(source?.shared === !!chatSharedId ? [source.id] : []);
      if (chatSharedId) {
        const primary = row.remote?.sourceMessageId ?? row.remote?.sourceMessageIds?.[0] ?? row.local?.sourceMessageId;
        if (primary) ids.add(primary);
      } else if (!row.local?.originShared) row.local?.sourceMessageIds?.forEach(id => ids.add(id));
      for (const id of ids) link(id, { kind: "task", id: chatSharedId ? row.remote!.id : row.id, title: chatSharedId ? row.title : row.local!.title });
    }
    for (const decision of chatDecisions) if (decision.sourceMessageId) link(decision.sourceMessageId,
      { kind: "decision", id: decision.id, title: parseProjectMemory(decision.content).content.slice(0, 60) });
    return conversation.messages.map(message => {
      const extra = byMessage.get(message.id)?.filter(ref => !message.references?.some(old => old.id === ref.id && old.kind === ref.kind));
      return extra?.length && !message.retracted ? { ...message, references: [...(message.references ?? []), ...extra] } : message;
    });
  }, [conversation.messages, chatRows, chatDecisions, chatSharedId, sharingAccount, sharedId]);
  const [dismissedDecision, setDismissedDecision] = useState<string>();
  // The manual message action stays available. Do not ask members to approve
  // each sentence when the project model manages memory in the background.
  const needsManualFallback = chatSharedId ? capability?.automaticMemory === false : !projectModelId;
  const suggested = needsManualFallback && canSendChat && suggestedProjectDecision(chatMessages, chatDecisions);
  const suggestedChange = suggested && decisionChange(suggested.text, chatDecisions);
  const suggestionKey = suggested && JSON.stringify([chatScope, suggested.id, suggested.revision]);
  const decisionSuggestion = suggested && suggestionKey && suggestionKey !== dismissedDecision ? {
    sourceId: suggested.id,
    card: <div className="project-decision-suggestion">
      {suggestedChange ? <span>项目要求可能有变更　<s>{suggestedChange.from}</s> → <strong>{suggestedChange.to}</strong></span>
        : <span>后续任务需要遵循这条约定吗？</span>}
      <InlineButton type="button" className="pd-btn pd-btn--small" onClick={() => openChatLibrary("memory", false, undefined, suggested)}>
        {chatSharedId && workspace.snapshot?.role !== "admin" ? "提议项目决定" : suggestedChange ? "核对变更" : "核对并记录"}
      </InlineButton>
      <InlineButton type="button" className="pd-btn pd-btn--ghost" onClick={() => setDismissedDecision(suggestionKey)}>忽略</InlineButton>
    </div>,
  } : undefined;

  const assignment = useProjectAssignment({ project: live, scope: chatScope, account: sharingAccount, sharedId: chatSharedId,
    workspace, modelId: projectModelId, messages: chatMessages, members: chatMembers, documents: chatDocuments,
    canEdit: canSendChat, onOpenTask: openTask });
  const planTasks = async (messages: ProjectChatMessage[], draft?: ProjectChatDraft) => {
    if (!draft) return assignment.extract(messages);
    const sent = await sendChat({ ...draft, mentionIds: draft.mentionIds.filter(id => chatSharedId && chatHumans.some(m => m.id === id)) }, true);
    if (scopeAtRender.current !== chatScope || !mounted.current) return;
    // A quoted attachment analysis can be chosen on its own, never bundled with the command or other messages.
    if (messages.length === 1 && messages[0].attachmentAnalysis && draft.replyTo === messages[0].id) return assignment.extract(messages);
    return sent?.id ? assignment.extract([...messages, sent]) : assignment.extract(messages, draft);
  };
  const mentionMember = (member: ProjectChatAuthor, text?: string) => {
    if (groupDialog) closeGroupDialogs();
    else changeView("conversation");
    setMention({ member, text, sequence: ++mentionSequence.current });
  };
  const beforeReview = async (row: UnifiedTask, currentOutputs: TaskArtifact[], decision: "accepted" | "returned") => {
    if (decision === "accepted" && row.private && row.local?.delivery) {
      const file = live.assets.find(asset => asset.id === row.local?.delivery?.id && isPersonalProjectDocument(asset));
      if (!file?.path) throw new Error("提交的本机文件已移除，请退回并重新提交");
      await flushProjectPersistence();
      const revisions = file.fileRevision ? { [file.path]: file.fileRevision } : undefined;
      const [validated] = await projectAssetsUse(live.id, [file.path], undefined, revisions);
      if (!validated) throw new Error("提交文件不可访问，请退回并重新提交");
    }
    const ids: string[] = [];
    for (const output of currentOutputs.filter(file => file.sessionId === row.sessionId && (row.private ||
      workspace.snapshot?.runs?.some(run => run.actorId === actorId && run.taskId === row.remoteId && run.sessionId === file.sessionId)))) {
      if (currentScope.current !== scopeKey || !mounted.current) throw new Error("项目已切换，请重新核对成果");
      const asset = await importProjectOutput(live.id, output, row.remote && sharedId ? { account: sharingAccount, projectId: sharedId } : undefined);
      if (!asset) throw new Error("成果未存档，请重新授权后再审核");
      ids.push(asset.id);
    }
    if (currentScope.current !== scopeKey || !mounted.current) throw new Error("项目已切换，请重新核对成果");
    return ids;
  };
  const taskAttachments = (row: UnifiedTask, onReady: (inputs: NonNullable<TaskItem["executionInputs"]>) => void) => prepareTaskInputs(row, live.id, sharingAccount, sharedId, actorId, () => {
    if (currentScope.current !== scopeKey || organizationBoundary !== useOrgSessionStore.getState().boundaryRevision
      || !mounted.current || useProjectsStore.getState().projects.find(p => p.id === live.id)?.cwd !== live.cwd
      || (useSessionsStore.getState().drafts[workspaceDraftKey] || live.cwd) !== taskCwd)
      throw new Error("项目身份或工作目录已更改，请重新核对");
  }, onReady);

  const publishConversationOutput = (output: TaskArtifact, row: UnifiedTask) => {
    const source = taskDiscussionSource(row, sharingAccount, sharedId);
    if (!source || (source.shared ? !sharedId || !row.remote : !row.private)) return;
    if (source.shared || row.remote) {
      try {
        requirePrivateProjectReview(workspace.snapshot);
        if (selectedTaskId !== row.id) openTask(row.id);
        onToast?.("请从任务详情提交成果，审核通过后再发布。");
      } catch (error) {
        onToast?.(friendlyError(error));
      }
      return;
    }
    if (status(row) !== "completed") return;
    const sourceMessageId = source.id;
    const title = output.path.split(/[\\/]/).pop();
    const version = new Date(output.producedAt ?? output.updatedAt).toLocaleString();
    const assertTarget = () => {
      if (!mounted.current || currentScope.current !== scopeKey || organizationBoundary !== useOrgSessionStore.getState().boundaryRevision
        || scopeAtRender.current !== chatScope) throw new Error("项目已切换，请回到原项目继续发布");
    };
    requestConfirmation({
      title: "将成果发布到项目讨论？",
      description: `「${title}」 · ${version} 版本，将回复到「${live.name}」的原讨论。副本仅保存在本机项目讨论中。`,
      confirmLabel: "发布成果",
      action: async () => {
        assertTarget();
        const asset = await importProjectOutput(live.id, output);
        if (!asset?.path) throw new Error("文件授权已取消，成果尚未发布");
        assertTarget();
        await sendLocalProjectConversation(live.id, { clientRequestId: `output-${asset.id}-${sourceMessageId}`, text: "已发布交付成果。", mentionIds: [], replyTo: sourceMessageId, attachmentIds: [asset.id], references: [{ kind: "task", id: row.id, title: asset.name }] }, projectModelId);
        if (scopeAtRender.current === chatScope) openChatSource(sourceMessageId, source.shared);
      },
    });
  };
  const selectDraftModel = (modelId: string) => {
    touchDraft(modelDraftKey);
    useSessionsStore.getState().setDraft(modelDraftKey, modelId === projectModelId ? "" : modelId);
  };

  const addComposerExpert = (agent: AgentEntry) => {
    const item: RefItem = {
      id: agent.path || agent.name,
      name: agent.name,
      scope: agent.scope,
    };
    if (!live.experts.some((expert) => expert.id === item.id || expert.name === item.name)) {
      updateConfig(live.id, { experts: [...live.experts, item] });
    }
    setComposerExpert(agent);
  };

  const selectWorkspace = (cwd: string, trigger?: HTMLButtonElement | null) => {
    if (!mounted.current || currentWorkspaceScope.current !== workspaceScope) return;
    const next = cwd || live.cwd;
    const apply = () => {
      if (!mounted.current || currentWorkspaceScope.current !== workspaceScope) throw new Error("任务草稿已切换，请重新选择工作目录。");
      if (next !== taskCwd) touchDraft(workspaceDraftKey);
      useSessionsStore.getState().setDraft(workspaceDraftKey, next === live.cwd ? "" : cwd);
      setWorkspaceError(undefined);
    };
    if (next === taskCwd || !hasRelativeWorkspaceMention(useSessionsStore.getState().drafts[draftKey] ?? "")) {
      apply();
      return;
    }
    requestConfirmation({
      title: "更改草稿的工作目录？",
      description: <>从「{taskCwd ? displayPath(taskCwd) : "默认任务目录"}」切换至「{next ? displayPath(next) : "默认任务目录"}」。相对 @ 引用将按新目录解析，请在发送前核对。</>,
      confirmLabel: "切换目录",
      returnFocus: trigger,
      action: apply,
    });
  };

  const runProjectConversation = async (
    text: string,
    modelId: string,
    attachments: string[],
    fromDraft: boolean,
    row?: UnifiedTask,
  ): Promise<string | undefined> => {
    if (!onStartConversation && !(fromDraft && teamDraft && onStartTeamWork)) {
      if (!fromDraft) throw new Error("当前项目无法启动会话");
      onToast?.("当前项目无法启动会话");
      return;
    }
    const expectedPermissionMode = projectPermissionMode;
    if (expectedPermissionMode === undefined) {
      if (!fromDraft) throw new Error("任务权限正在更新，请稍后重试。");
      return;
    }
    setSendError(null);
    setWorkspaceError(undefined);
    // Legacy manual items can use the visible selection. Discussion tasks have their own inputs.
    const scopedTask = row && (row.remote || row.local?.sourceMessageId || row.local?.sourceMessageIds?.length
      || row.local?.assignmentId || row.local?.inputResources || row.local?.dependencyIds?.length);
    const submittedRevision = draftRevision(draftKey);
    const workspaceRevision = draftRevision(workspaceDraftKey);
    const assetRevision = draftRevision(assetDraftKey);
    const modelRevision = draftRevision(modelDraftKey);
    try {
      let executionInputs: TaskItem["executionInputs"];
      const options = {
        cwd: taskCwd ?? null,
        expectedPermissionMode,
        prepareAttachments: () => scopedTask && row ? taskAttachments(row, files => { executionInputs = files; }) : prepareProjectAttachments(attachments, files => { executionInputs = files; }),
        sourceTab: "task" as const,
        ...(row?.local && { taskId: row.local.id }),
        ...(fromDraft && pin && { decisionRef: { id: pin.id, revision: pin.revision } }),
        ...(fromDraft && sharedId && !teamDraft && { teamContext: { projectId: sharedId, account: sharingAccount } }),
      };
      let sessionId: string | undefined;
      if (fromDraft && sharedId && teamDraft) {
        const identity = captureTeamProjectOperation();
        if (!onStartTeamWork || !workspace.snapshot || !canEditTeamProject(workspace.snapshot.role)) throw new Error("项目连接或编辑权限不可用，请刷新后重试");
        if (await isPrivateMemoryLookup(text)) throw new Error(privateMemoryInSharedProject);
        identity.assertCurrent();
        const caps = await projectCollaborationCapabilities(identity);
        identity.assertCurrent();
        if (!caps.taskIdentity) throw new Error("组织服务需升级后才能新建协作任务");
        const store = useProjectsStore.getState();
        let pending = sharedDraft.current;
        if (!pending || pending.text !== text || pending.sharedId !== sharedId || pending.account !== sharingAccount) {
          const existing = store.projects.find(p => p.id === live.id)?.tasks.find(task => task.source === "project-draft" && task.description === text && task.modelId === modelId && !task.sessionId && task.sharedTasks?.[sharingAccount]?.projectId === sharedId && task.sharedTasks[sharingAccount].requestId);
          const taskId = existing?.id ?? store.addTask(live.id, text.split("\n")[0].slice(0, 120) || "新任务", modelId, {
            description: text, source: "project-draft", originShared: { account: sharingAccount, projectId: sharedId },
            sharedTasks: { [sharingAccount]: { projectId: sharedId, requestId: crypto.randomUUID() } },
          });
          await flushProjectPersistence();
          pending = { text, taskId, sharedId, account: sharingAccount }; sharedDraft.current = pending;
        }
        const local = useProjectsStore.getState().projects.find(p => p.id === live.id)?.tasks.find(t => t.id === pending.taskId);
        const link = local?.sharedTasks?.[sharingAccount];
        if (!local || !link) throw new Error("本机任务关联不可用，请重新打开项目后重试");
        let remoteId = link.taskId;
        if (!remoteId) {
          const created = await workspace.mutate<{id: string}>("createTask", { title: local.title, description: text, clientRequestId: link.requestId });
          if (!created.id) throw new Error("创建任务结果未确认，请重试同一任务");
          remoteId = created.id;
          await store.linkSharedTask(live.id, local.id, sharingAccount, { ...link, taskId: remoteId });
        }
        const snapshot = await teamProjectRequest<TeamProjectSnapshot>("snapshot", sharedId, undefined, undefined, identity);
        identity.assertCurrent();
        const task = snapshot.tasks.find(task => task.id === remoteId);
        if (!task) throw new Error("任务不可用，请刷新后核对");
        if (snapshot.runs?.some(run => run.taskId === task.id && run.actorId === useOrgSessionStore.getState().session?.user?.id)) throw new Error("任务已有执行记录，请从任务详情打开后继续，草稿已保留");
        try {
          sessionId = await onStartTeamWork(snapshot, task, modelId, { localProjectId: live.id, options });
          identity.assertCurrent();
          if (sessionId) { store.linkTaskSession(live.id, local.id, sessionId, modelId); sharedDraft.current = undefined; }
        } finally { await workspace.refresh(); }
      } else sessionId = await onStartConversation!(live.id, text, modelId, options);
      if (!sessionId) {
        if (!fromDraft) throw new Error("任务尚未启动，请检查模型、配额与权限后重试。");
        setSendError(fromDraft ? "消息尚未发送，请查看提示后重试。" : "任务尚未启动，请查看提示后重试。");
      } else {
        if (executionInputs && (!sharedId || organizationBoundary === useOrgSessionStore.getState().boundaryRevision)) {
          const store = useProjectsStore.getState();
          const target = store.projects.find(p => p.id === live.id)?.tasks.find(t =>
            row?.local ? t.id === row.local.id : t.sessionId === sessionId);
          if (target && (!target.sessionId || target.sessionId === sessionId)) store.updateTask(live.id, target.id, { executionInputs });
        }
        const drafts = useSessionsStore.getState();
        const draftUnchanged = draftRevision(draftKey) === submittedRevision;
        if (fromDraft && pin && draftUnchanged) setPinned(previous => previous === pin ? undefined : previous);
        const hasSeparateDraft = !fromDraft && Boolean(drafts.drafts[draftKey]?.trim() || draftAttachments(draftKey).length);
        if (!scopedTask && !hasSeparateDraft && draftUnchanged) {
          if (draftRevision(workspaceDraftKey) === workspaceRevision) drafts.setDraft(workspaceDraftKey, "");
          if (draftRevision(assetDraftKey) === assetRevision) drafts.setDraft(assetDraftKey, "");
          if (fromDraft && draftRevision(modelDraftKey) === modelRevision) drafts.setDraft(modelDraftKey, "");
        }
      }
      return sessionId;
    } catch (error) {
      const failureLabel = fromDraft ? "发送失败" : "启动任务失败";
      const workspaceFailure = isTaskWorkspaceError(error);
      const detail = workspaceFailure || error instanceof Error ? String(error).replace(/^Error:\s*/, "") : friendlyError(error);
      const recovery = taskCwd ? "工作目录不可用，请重新选择。" : "默认任务目录无法分配，请选择一个现有文件夹后重试。";
      if (!fromDraft) {
        const message = `${failureLabel}：${workspaceFailure ? `${recovery} ` : ""}${detail}`;
        if (!mounted.current) onToast?.(`项目「${live.name}」${message}`);
        throw new Error(message);
      }
      if (!mounted.current) {
        onToast?.(`项目「${live.name}」${failureLabel}：${detail}`);
        return undefined;
      }
      if (workspaceFailure) {
        if (currentWorkspaceScope.current === workspaceScope) {
          setWorkspaceError({ scope: workspaceScope, cwd: taskCwd, message: `${recovery} ${detail}` });
        }
      } else {
        setSendError(`${failureLabel}：${detail}`);
      }
      return undefined;
    }
  };

  const openAsset = (id: string, shared: boolean) => {
    const asset = assets.find(item => shared ? item.remote?.id === id : item.local?.id === id);
    if (!asset) { onToast?.("资料已移除或当前不可访问。"); return; }
    openResource({ asset: shared ? asset : { ...asset, remote: undefined } }, !shared);
  };
  const schedule = (seed?: { name: string; prompt: string }) => { setScheduleSeed(seed); setAutomationsOpen(true); };
  const activity = sharedId ? () => pushPanel({ type: "activity" }) : undefined;
  const taskProps: Omit<ComponentProps<typeof ProjectTasks>, "mode"> = {
    project: live, account: sharingAccount, sharedId, workspace, rows, models, defaultModelId: projectModelId,
    runDisabled: projectPermissionMode === undefined, selectedTaskId, outputs,
    executionGrant: row => sharedId && onStartTeamWork && workspace.snapshot?.executionLeases &&
      workspace.snapshot.reviewDocuments && canEditTeamProject(workspace.snapshot.role) && row.remote?.executor === "echo" &&
      row.remote.assigneeId === actorId && row.remote.status === "pending" && !row.remote.executionBusy
      ? <ProjectExecutionGrant key={row.remote.id + row.remote.revision} projectId={sharedId} localId={live.id} task={row.remote}
          canStart={projectPermissionMode === "ask"} model={projectModelId} refresh={workspace.refresh} /> : null,
    onSelectedTaskChange: id => id ? openTask(id) : popPanel(),
    onPreviewOutput: output => openResource({ output }),
    onOpenSourceMessage: openChatSource, onPublishOutput: publishConversationOutput, beforeReview, onOpenAsset: openAsset,
    onScheduleTask: row => schedule({ name: row.title.slice(0, 100), prompt: row.local?.description || row.title }),
    onReplan: !sharedId || canEditTeamProject(workspace.snapshot?.role) ? row => {
      if (sharedId && row.private && !row.local?.originShared) return;
      setPinned(undefined);
      preparePrivateDraft(row.title);
    } : undefined,
    onDecision: row => { setLibrarySharedId(row.private && !row.local?.originShared ? undefined : sharedId); setLibraryTab("memory"); setDecisionTask(row); setDecisionsOpen(true); },
    sharedConversationEnabled: !!capability?.supported,
    taskChatFilesEnabled,
    taskReplyFilesEnabled: taskChatFilesEnabled && capability?.replyFiles && workspace.snapshot?.projectTaskReplyFiles,
    discussionShared: !!chatSharedId, chatExperts: conversation.experts, sourceMessages: conversation.messages,
    executionCwd: taskCwd, teamWorkspaceOverlap, onSelectExecutionWorkspace: async () => {
      const path = await filesystemPickDirectory();
      if (path && currentScope.current === scopeKey) selectWorkspace(path);
    },
    onRun: onStartConversation ? (message, modelId, row) => runProjectConversation(message, modelId, [], false, row) : undefined,
    onStartTeamWork: onStartTeamWork ? async (snapshot, task, modelId, capability) => {
      const local = useProjectsStore.getState().projects.find(item => item.id === live.id);
      const currentRow = rowIndex.get(task.id);
      const row = currentRow?.remote?.revision === task.revision ? currentRow : local && projectTaskRows(local, snapshot, sharingAccount,
        projectPublicationLinks(live.id, sharingAccount, sharedId).tasks, actorId, sharedId, summaries).find(item => item.remote?.id === task.id);
      if (!row?.remote || row.remote.id !== task.id || !projectPermissionMode) throw new Error("任务或权限已变化，请刷新后重试");
      let executionInputs: TaskItem["executionInputs"];
      const sessionId = await onStartTeamWork(snapshot, task, modelId, { ...capability, localProjectId: live.id, options: {
        cwd: capability?.executionDirectory !== undefined ? capability.executionDirectory : teamWorkspaceOverlap ? null : taskCwd ?? null,
        expectedPermissionMode: projectPermissionMode, prepareAttachments: () => taskAttachments(row, files => { executionInputs = files; }),
      } });
      if (sessionId && executionInputs && row.local?.originShared && organizationBoundary === useOrgSessionStore.getState().boundaryRevision) {
        useProjectsStore.getState().updateTask(live.id, row.local.id, { executionInputs });
      }
      return sessionId;
    } : undefined,
    onOpenTeamExecution, onOpenSession: onOpenProjectWorkItemSession || onOpenSession ? openProjectSession : undefined,
    onRenameSession: onRenameSession && ((id, title) => onRenameSession(id, title, sessions.get(id)?.cwd ?? live.cwd)),
    onArchiveSession: onArchiveSession && ((id, archived) => onArchiveSession(id, archived, sessions.get(id)?.cwd ?? live.cwd)),
  };
  const openSettings = () => { setFocusDirectory(false); setSettingsOpen(true); };
  const openWorkspaceDialog = () => setWorkspaceDialog(workspaceScope);
  const openDefaultWorkspaceSettings = () => {
    setWorkspaceDialog(undefined);
    setFocusDirectory(true);
    setSettingsOpen(true);
  };
  const settingsDisabled = !!settingsProjectId && !workspace.snapshot;
  const menuItems = [
    ...(sharedId && canEditTeamProject(workspace.snapshot?.role) ? [{ label: "我的提醒", action: () => setRemindersOpen(true) }] : []),
    { label: "项目设置", action: openSettings, disabled: settingsDisabled },
    { label: "本机讨论", action: () => openGroup(true) },
    ...(sharedId ? [
      { label: "项目进展", action: () => setPanels([{ type: "progress" }]) },
      { label: "问项目", action: () => setQuestionsOpen(true), disabled: !workspace.snapshot },
    ] : []),
    ...(sharedId && onStartTeamWork ? [{ label: "发起团队任务", action: startTeamDraft, disabled: !canEditTeamProject(workspace.snapshot?.role) }] : []),
    { label: "定时工作", action: () => schedule() },
    ...(activity ? [{ label: "活动记录", action: activity }] : []),
    { label: "备份项目", action: () => openWorkBackup({ mode: "export", projectId: live.id }) },
  ];
  const menu = typeof actions === "function" ? actions(menuItems) : <>{actions}<ActionMenu label="项目更多操作"
    menuLabel="项目操作菜单" trigger={<Settings2 size={17} />} triggerClassName="pd-btn pd-btn--ghost">
    {({ close }) => menuItems.map(item => <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" key={item.label}
      disabled={item.disabled} onClick={() => { close(true); item.action(); }}>{item.label}</ActionMenuItem>)}
  </ActionMenu></>;
  // Linking a personal project changes its shared ID, but the invitation should stay open.
  const inviteScope = JSON.stringify([live.id, sharingAccount, organizationBoundary, deletedSharedId]);
  useEffect(() => { setInviting(previous => previous === inviteScope ? previous : undefined); }, [inviteScope]);
  const homeFiles = panel?.type === "materials";
  const fileScope = homeFiles ? sharedId : librarySharedId;
  const closeFiles = homeFiles ? () => setPanels([]) : closeChatLibrary;
  const centered = groupOpen && (panel?.type === "task" || panel?.type === "resource");
  const inlinePanel = !centered && !narrow && (!onCloseEmbeddedGroup || groupExpanded) && Boolean(resource && resourceExpanded);
  const useOverlay = homeFiles || centered || (!inlinePanel && (narrow || !!onCloseEmbeddedGroup || panel?.type === "progress"));
  const groupInDrawer = onCloseEmbeddedGroup ? !!embeddedDrawer : narrow;
  const groupVisible = groupOpen && (!panel || useOverlay || (inlinePanel && !resourceExpanded));
  const expandedGroup = groupVisible && (groupExpanded || onCloseEmbeddedGroup) && (!panel || useOverlay);
  const visibleGroupId = groupVisible ? chatSharedId : undefined;
  useEffect(() => {
    onViewChange?.({ projectId: project.id, tab, ...(selectedTaskId && { taskId: selectedTaskId }),
      ...(visibleGroupId && { visibleGroupId }) });
  }, [onViewChange, project.id, tab, selectedTaskId, visibleGroupId]);
  useEffect(() => () => onViewChange?.(null), [onViewChange]);
  const panelTitle = panel?.type === "progress" ? "项目进展" : panel?.type === "materials" ? "项目文件"
    : panel?.type === "task" ? "任务详情" : panel?.type === "activity" ? "活动记录"
    : panel?.type === "person" ? panel.id === "echo" ? "Echo 项目助手" : conversation.experts.some(e => e.id === panel.id) ? "专家详情" : "成员详情"
    : "项目详情";
  const catalog = useSharedProjectCatalog();
  const unread = sharedId ? catalog.projects.find(item => item.id === sharedId)?.unreadCount ?? workspace.snapshot?.unreadCount ?? 0 : 0;
  const openGroup = (local = !sharedId) => {
    setLocalDiscussion(local);
    setPanels([]);
    setGroupOpen(true);
    setGroupExpanded(false);
  };
  const closeGroup = () => {
    if (onCloseEmbeddedGroup) onCloseEmbeddedGroup();
    else { setGroupOpen(false); setGroupExpanded(false); }
  };
  const tasksHere = useChatTab ? chatRows : rows;
  const activeMembers = workspace.snapshot?.members.filter(member => member.status === "active") ?? [];
  const entryRead = useRef<{ scope: string; through?: number }>({ scope: chatScope });
  if (entryRead.current.scope !== chatScope) entryRead.current = { scope: chatScope };
  if (conversationEnabled && chatSharedId) entryRead.current.through ??= conversation.lastReadSequence;
  const missed = chatMessages.filter(message => entryRead.current.through !== undefined && message.sequence > entryRead.current.through
    && !message.retracted && message.author.id !== actorId);
  const chatRowSet = useMemo(() => new Set(chatRows), [chatRows]);
  const cardOutputs = useMemo(() => {
    const files = new Map<string, TaskArtifact[]>();
    for (const output of outputs) {
      const list = files.get(output.sessionId);
      if (list) list.push(output);
      else files.set(output.sessionId, [output]);
    }
    const index = new Map<string, TaskArtifact>();
    for (const row of chatRows) {
      const candidates = row.sessionId && files.get(row.sessionId);
      if (!candidates) continue;
      const [latest] = projectReviewOutputs(row, candidates, workspace.snapshot, actorId);
      if (latest) index.set(row.id, latest);
    }
    return index;
  }, [chatRows, outputs, workspace.snapshot, actorId]);
  const renderCard = (id: string, messageId:string) => {
    const row = rowIndex.get(id);
    if (!row || !chatRowSet.has(row)) return null;
    const state = status(row);
    const name = chatSharedId ? row.title : row.local!.title;
    const output = cardOutputs.get(row.id);
    const task = row.remote;
    if (task && workspace.snapshot && chatSharedId) {
      const origin = task.sourceMessageId ?? task.sourceMessageIds?.[0] ?? row.local?.sourceMessageId;
      if (origin && origin!==messageId || !origin && !task.assignmentId) return null;
      if (origin) return <ProjectExecutionCard key={task.id} task={task} state={state} snapshot={workspace.snapshot}
        actor={actorId} output={output} onOpen={()=>openTask(id)} onExecution={onOpenTeamExecution}
        onOrigin={()=>void openChatSource(origin,true)} onPreview={file=>openResource({output:file})}/>;
    }
    return <InlineButton className="project-linked-task" aria-label={`任务 · ${name}`} onClick={() => openTask(id)}>
      <SquareCheck size={16} /><strong>{name}</strong><ProjectStatus status={state} />
      <small>{[row.remote?.assigneeName, row.local?.dueAt, row.local?.delivery?.title,
        output && output.path.split(/[\\/]/).pop(), row.dependencyStatus?.issue].filter(Boolean).join(" · ")}</small>
    </InlineButton>;
  };
  const previewSession = resource?.value.output?.sessionId ?? resource?.value.asset?.local?.sourceSessionId;
  const previewFile = resource?.value.asset;
  const previewDocument = previewFile?.remote ? { id: previewFile.remote.id, title: previewFile.name, version: previewFile.remote.version }
    : previewFile?.local ? { id: previewFile.local.id, title: previewFile.local.name } : undefined;
  const deliveryRows = previewDocument ? rows.filter(row => row.private === !previewFile?.remote &&
    row.local?.delivery?.id === previewDocument.id && row.local.delivery.version === previewDocument.version) : [];
  const previewTask = (previewSession && rows.find(row => row.sessionId === previewSession))
    || (deliveryRows.length === 1 ? deliveryRows[0] : undefined);
  const previewSource = previewTask && taskDiscussionSource(previewTask, sharingAccount, sharedId);
  const previewDoc = previewFile && chatDocuments.find(doc => doc.id === (chatSharedId ? previewFile.remote?.id : previewFile.local?.id));
  const localReviewOutput = !sharedId && previewTask?.private ? resource?.value.output : undefined;
  const executeChatMessage = async (message: ProjectChatMessage) => {
    if (!models.length) {
      onToast?.("请先在「设置 → 模型」配置可用模型，再交给 Echo 执行。");
      return;
    }
    if (projectPermissionMode === undefined) {
      onToast?.("任务权限正在更新，请稍后重试。");
      return;
    }
    if (message.author.kind==="echo" && message.replyTo && capability?.replyFiles &&
        !conversation.messages.some(m => m.id===message.replyTo)) {
      try { await conversation.findMessage(message.replyTo); }
      catch { onToast?.("原消息不可访问，本次只能使用摘要。"); }
      if (!mounted.current || scopeAtRender.current !== chatScope) return;
    }
    setTaskSource({ message, shared: true, execute: true });
  };
  const quotePreview = async () => {
    if (chatAttachments.length >= 10 && !chatAttachments.some(item => item.id === previewDoc?.id))
      throw new Error("一条消息最多添加 10 份资料，请先移除其他附件");
    if (previewDoc) return addChatAttachment(previewDoc);
    if (!localReviewOutput) throw new Error("当前讨论不可引用这份文件");
    const copy = await importProjectOutput(live.id, localReviewOutput);
    if (!copy || !isPersonalProjectDocument(copy) || !mounted.current || currentScope.current !== scopeKey)
      throw new Error("项目或文件授权已变化，请重新选择");
    if ((useSessionsStore.getState().drafts[chatAttachmentsKey] ?? "[]") !== chatAttachmentsRaw) throw new Error("讨论附件已修改，请重新核对");
    addChatAttachment({ id: copy.id, title: copy.name });
  };
  const chatCovered = groupDialog || settingsOpen || sharedSettingsOpen === sharedChatScope || inviting === inviteScope;
  const groupContent = <>
    {sharingDeleted && <ProjectConnectionNotice error={PROJECT_DELETED_MESSAGE} localRecord />}
    {chatSharedId && workspace.error && <ProjectConnectionNotice error={workspace.error} loading={workspace.loading} localRecord openingProject onRetry={() => void workspace.refresh()} onOpenOrganization={onOpenOrganization} />}
    {chatSharedId && capability?.error && <p className="project-inline-error" role="alert">{capability.error}<InlineButton className="pd-btn" type="button" onClick={() => setSupportAttempt(attempt => attempt + 1)}>重试</InlineButton></p>}
    {chatSharedId && !workspace.error && !capability?.error && capability?.supported === undefined && <p className="project-workspace-hint" role="status">正在连接共享项目…</p>}
    {chatSharedId && capability?.supported === false && <p className="project-workspace-hint">组织服务尚未启用项目群。
      <Button variant="ghost" size="compact" onClick={() => setSupportAttempt(attempt => attempt + 1)}>重新检查</Button>
    </p>}
    {conversationEnabled && !!missed.length && <InlineButton className="pd-btn pd-btn--ghost project-unread-jump" onClick={() => openChatSource(missed[0].id)}>
      从上次已读位置继续 · 已加载 {missed.length} 条新消息</InlineButton>}
    {conversationEnabled && <ProjectConversation key={chatScope} scopeKey={chatScope} sharedProjectId={chatSharedId} chatFilesEnabled={capability?.files} messages={chatMessages} members={chatMembers} memberDetails={memberDetails} currentUserId={chatSharedId ? actorId : "self"}
      echoCapabilities={chatSharedId ? capability?.echo : undefined}
      taskChatFilesEnabled={taskChatFilesEnabled}
      publicSearch={chatSharedId ? conversation.publicSearch : undefined}
      expertAnalysisReview={!!chatSharedId && conversation.expertAnalysisReview}
      localDocumentModel={chatSharedId ? undefined : projectModelId}
      localVision={!chatSharedId && projectModelId && conversation.modelConfigRevision
        ? { modelId:projectModelId, revision:conversation.modelConfigRevision } : undefined}
      onRefreshEchoCapabilities={chatSharedId ? () => setSupportAttempt(attempt => attempt + 1) : undefined}
      visibilityLabel={chatSharedId ? "消息对项目成员可见" : "消息仅自己可见"} canSend={canSendChat} draft={chatDraft}
      composition={readProjectChatComposition(composition, chatDraft)}
      onCompositionChange={value => useSessionsStore.getState().setDraft(compositionKey, value.text || value.replyTo || value.taskIds?.length ? JSON.stringify(value) : "")}
      onDraftChange={value => { touchDraft(chatDraftKey); useSessionsStore.getState().setDraft(chatDraftKey, value); }} onSend={async draft => { await sendChat(draft); }}
      decisionSuggestion={decisionSuggestion}
      onPlanTasks={canSendChat ? planTasks : undefined} assignmentCard={assignment.card} assignmentSourceId={assignment.sourceId}
      taskOptions={taskOptions} renderTaskCard={renderCard} mentionRequest={mention} onMentionHandled={() => setMention(undefined)}
      selectedAttachments={chatAttachments} onRemoveAttachment={id => setChatAttachments(chatAttachments.filter(item => item.id !== id))}
      onAddFiles={canSendChat ? () => openChatLibrary("documents", true) : undefined} onOpenAttachment={openChatDocument}
      onSchedule={canSendChat ? message => schedule({ name: message.text.trim().slice(0, 48), prompt: message.text }) : undefined}
      onCreateTask={canSendChat ? message => setTaskSource({ message, shared: Boolean(chatSharedId) }) : undefined}
      onExecuteMessage={chatSharedId && canSendChat && onStartTeamWork ? message => {
        const source = conversation.messages.find(item => item.id === message.id);
        if (source) void executeChatMessage(source);
      } : undefined}
      onProposeDecision={canSendChat ? message => openChatLibrary("memory", false, undefined, message) : undefined}
      onEditMessage={canSendChat ? editChatMessage : undefined} onRetractMessage={canSendChat ? retractChatMessage : undefined} canModerate={!!chatSharedId && workspace.snapshot?.role === "admin"}
      focusMessageId={focusMessage} onOpenTask={openTask} onOpenMessage={conversation.findMessage} onOpenReference={openChatReference}
      onAddExpert={!chatSharedId ? toggleContext : workspace.snapshot?.role === "admin" ? () => pushPanel({ type: "group", view: "experts" }) : undefined}
      hasOlder={conversation.hasOlder} onLoadOlder={conversation.loadOlder} pendingReplies={conversation.pendingReplies}
      collaborationEnabled={!chatSharedId && conversation.experts.filter(expert => expert.mode !== "paused").length >= 2}
      collaborationFailures={conversation.replyFailures} onRetryCollaboration={retryChatReply}
      onReadLatest={groupVisible && (!panel || inlinePanel) && !chatCovered && chatSharedId && capability?.unread ? conversation.markRead : undefined}
      loading={conversation.loading} error={conversation.error} onRetry={() => void conversation.refresh()}
    />}
    {conversationEnabled && canSendChat && conversation.replyFailures?.filter(failure => !conversation.messages.some(message => message.id === failure.messageId && message.collaboration)).map(failure => <p key={failure.messageId} className="project-inline-error" role="status">
      {failure.error ?? "有专家回复未完成。"}<InlineButton type="button" className="pd-btn pd-btn--small" onClick={() => {
        if (failure.uncertain) requestConfirmation({ title: "重新生成这条回复？", description: "请先核对原讨论。Echo 或专家将以只读方式回复。", confirmLabel: "重新生成", action: () => retryChatReply(failure.messageId) });
        else void retryChatReply(failure.messageId).catch(error => onToast?.(friendlyError(error)));
      }}>{failure.uncertain ? "核对后重试回复" : "重试回复"}</InlineButton>
    </p>)}
  </>;
  const personId = groupDialog?.personId ?? (panel?.type === "person" ? panel.id : undefined);
  const conversationDetails = (groupDialog && groupDialog.view !== "settings" || panel?.type === "overview" || panel?.type === "person") &&
    <ProjectConversationDetails scope={chatScope} shared={!!chatSharedId} members={[...chatHumans, echoProjectMember]}
    experts={conversation.experts} choices={picker.options.experts.map(option => option.reference)}
    canManage={conversationEnabled && (!chatSharedId || workspace.snapshot?.role === "admin")}
    modelName={projectModelId ? findModelDisplayName(models, projectModelId) : "跟随应用默认"}
    documents={chatDocuments.slice(-3).reverse()}
    personId={personId} onPerson={id => pushPanel(groupDialog ? { ...groupDialog, personId: id } : { type: "person", id })}
    groupView={groupDialog?.view === "settings" ? undefined : groupDialog?.view} currentUserId={actorId} memberDetails={memberDetails}
    roles={Object.fromEntries(activeMembers.map(m => [m.userId, m.userId === workspace.snapshot?.ownerId ? "项目负责人" : ({ admin: "管理员", collaborator: "协作者", viewer: "仅查看" })[m.role]]))}
    rows={tasksHere} status={status} onTask={openTask} onMention={canSendChat ? mentionMember : undefined}
    onSchedule={() => schedule()} onActivity={activity} messages={chatMessages} onMessage={id => openChatSource(id)}
    onPlan={canSendChat && chatMessages.length ? () => { if (groupDialog) closeGroupDialogs(); else changeView("conversation"); void planTasks(chatMessages.filter(m => m.author.kind !== "system" && !m.retracted).slice(-12)); } : undefined}
    onAssign={!onCloseEmbeddedGroup && canSendChat && chatSharedId ? id => setMemberRequest({ id }) : undefined}
    onAddFiles={() => openChatLibrary("documents", true)} onFiles={() => showFiles()} folder={live.cwd && displayPath(live.cwd)} instructions={live.instructions}
    onSettings={openSettings} onDocuments={() => openChatLibrary("documents")} onDocument={openChatDocument}
    invite={groupDialog
      ? workspace.snapshot?.role === "admin" && <Button variant="primary" onClick={() => setInviting(inviteScope)}><UserPlus size={16} aria-hidden="true" />邀请同事</Button>
      : <MaiaButton variant="secondary" type="button" className="capability-button project-participants-trigger" onClick={() => setInviting(inviteScope)}><Users size={16} aria-hidden="true" />邀请同事</MaiaButton>}
    onSaveExpert={conversation.saveExpert} onRemoveExpert={conversation.removeExpert} onClearMemory={conversation.clearExpertMemory} />;
  const projectNotices = <>
    {sessionStatusError && (
      <p className="project-inline-error" role="alert">部分项目任务状态读取失败：{sessionStatusError}
        <InlineButton type="button" className="pd-btn" onClick={() => setSessionStatusAttempt(attempt => attempt + 1)}>重试读取状态</InlineButton>
      </p>
    )}
    <ProjectCatalogNotice />
    {sharingDeleted && <ProjectConnectionNotice error={PROJECT_DELETED_MESSAGE} localRecord />}
    {live.needsWorkspaceLink && <WorkFolderNotice project={live} />}
    {sharedId && workspace.error && <ProjectConnectionNotice error={workspace.error} loading={workspace.loading} localRecord openingProject onRetry={() => void workspace.refresh()} onOpenOrganization={onOpenOrganization} />}
    {sharedId && capability?.supported === false && <p className="project-workspace-hint">
      组织服务尚未启用项目对话。 <InlineButton type="button" className="pd-btn pd-btn--small" onClick={() => setSupportAttempt(attempt => attempt + 1)}>重新检查</InlineButton>
    </p>}
    {workspace.snapshot?.syncChecking && !workspace.snapshot.syncWarning && <p className="project-workspace-hint" role="status">执行记录尚未核对完毕，下次刷新会继续核对。</p>}
    {workspace.snapshot?.syncWarning && <p className="project-inline-error" role="alert">{workspace.snapshot.syncWarning}</p>}
    {workspace.snapshot && !canEditTeamProject(workspace.snapshot.role) && workspace.snapshot.role !== "viewer" && <p className="project-inline-error" role="status">{projectRoleUnavailable}</p>}
  </>;
  return (
    <div className={`pd-page project-workspace project-hub${onCloseEmbeddedGroup ? " project-hub--embedded" : ""}`}
      data-expanded={onCloseEmbeddedGroup && groupExpanded ? true : undefined} ref={root}>
      {!onCloseEmbeddedGroup && <header className="project-surface-heading">
        <div className="project-surface-heading__title">
          <Button variant="ghost" size="compact" className="project-surface-heading__back" aria-label="返回项目列表" onClick={onBack}><ChevronLeftIcon size="md" aria-hidden="true" /><span className="sr-only">项目</span></Button>
          <FolderIcon size={21} aria-hidden="true" />
          <h1 title={workspace.snapshot?.name ?? live.name}>{workspace.snapshot?.name ?? live.name}</h1>
          {persisting && <small role="status">正在保存…</small>}
        </div>
        <div className="project-detail-members">
          <IconButton className="project-details-trigger" label="项目文件" title="项目文件"
            aria-expanded={panels.some(item => item.type === "materials")}
            onClick={() => panels.some(item => item.type === "materials") ? setPanels([]) : showFiles()}>
            <FolderIcon size={16} aria-hidden="true" />
          </IconButton>
          {sharedId ? <IconButton className="project-details-trigger" label="项目群" title="项目群"
            aria-expanded={groupVisible && !!chatSharedId} aria-description={unread > 0 ? `${unread} 条未读消息` : undefined}
            onClick={() => groupVisible && chatSharedId ? closeGroup() : openGroup(false)}>
            <MessagesSquare size={16} aria-hidden="true" />
            {unread > 0 && <b className="project-group-unread" aria-hidden="true">{unread > 99 ? "99+" : unread}</b>}
          </IconButton> : !sharingDeleted && <IconButton className="project-details-trigger" label="邀请同事" title="邀请同事"
            onClick={() => setInviting(inviteScope)}>
            <Users size={16} aria-hidden="true" />
          </IconButton>}
          {menu}
        </div>
      </header>}
      <ProjectGroupSplit enabled={groupVisible && !expandedGroup && !groupInDrawer}
        className={`pd-body project-unified-body project-workspace-body${(!panel || useOverlay || inlinePanel) && (!groupVisible || expandedGroup || narrow) ? " project-workspace-body--wide" : ""}`}
        data-panel={panel?.type} data-group={groupVisible && !expandedGroup ? "open" : undefined}>
        {!onCloseEmbeddedGroup && <div className="pd-main project-workspace-main" hidden={inlinePanel || expandedGroup}>
          <div className="project-home-content">
            <div className="project-home-notices">{projectNotices}</div>
            <div className="task-composer-footer project-home-composer">
              <ProjectTaskHome
                beforeComposer={<>{pin ? <div className="project-composer-visibility" role="status">
                  {pinnedDecision ? `引用决定 · ${parseProjectMemory(pinnedDecision.content).content.slice(0, 65)}` : "所选决定已更新或不可用，请移除后重新选择。"}
                  <InlineButton type="button" className="pd-btn pd-btn--ghost" onClick={() => setPinned(undefined)}>移除引用</InlineButton>
                </div> : teamDraft ? <div className="project-composer-visibility" role="status"><Users size={14} />
                  任务描述和执行报告对项目成员可见{selectedAssets.length > 0 && "，可能包含所选资料的内容"}
                  <InlineButton type="button" className="pd-btn pd-btn--ghost" onClick={startDraft}>返回个人任务</InlineButton></div> : sharedId ? <div className="project-draft-visibility">
                  {workspace.snapshot?.role === "viewer" ? "查看权限 · 可浏览项目资料和群消息" : "本次任务仅自己可见"}
                </div> : undefined}
                  {(workspaceMessage || sendError || unavailableModelMessage) && (
                    <div className="pd-composer-warning" role="alert">
                      <span>{workspaceMessage ?? sendError ?? unavailableModelMessage}</span>
                      {workspaceMessage ? <InlineButton type="button" onClick={openWorkspaceDialog}>重新选择工作目录</InlineButton>
                        : models.length === 0 && onOpenModelSettings && (
                          <InlineButton type="button" onClick={onOpenModelSettings}>前往设置模型</InlineButton>
                        )}
                    </div>
                  )}
                </>}
                draftKey={draftKey}
                draft={projectDraft}
                focusRequest={(draftFocusRequest ?? 0) + localFocus}
                onDraftChange={(value) => useSessionsStore.getState().setDraft(draftKey, value)}
                projectAssets={{ ids: selectedAssetIds, selected: selectedAssets, invalid: hasInvalidAssetSelection, onChange: selectAssets }}
                streaming={false}
                onSend={async (text, attachments) => Boolean(draftModelId && await runProjectConversation(text, draftModelId, attachments ?? [], true))}
                sendDisabled={!!pin && !pinnedDecision || projectPermissionMode === undefined || !!sharedId && !canEditTeamProject(workspace.snapshot?.role)}
                onCancel={() => { /* 项目页 composer 不流式,onCancel 为 Composer prop 必传的占位。 */ }}
                apiReady={!!draftModelId}
                setupHint={
                  models.length === 0
                    ? "请先在「设置 → 模型」配置模型"
                    : unavailableModelMessage
                }
                onOpenSettings={onOpenModelSettings}
                onToast={onToast}
                modelId={draftModelId}
                modelLoading={false}
                models={models}
                onModelChange={selectDraftModel}
                cwd={taskCwd}
                automaticWorkspace={!taskCwd}
                onSelectExpert={addComposerExpert}
                activeExpertName={composerExpert?.name}
                onDismissExpert={() => setComposerExpert(null)}
                onOpenKnowledgeBase={onOpenKnowledgeBase}
                onOpenMeetingMinutes={() => onOpenMeetingMinutes?.(draftModelId)}
                onOpenOrganization={onOpenOrganization}
                onClientSlashCommand={onClientSlashCommand}
                filePaths={mentionCandidates.filePaths}
                filePathsLoading={mentionCandidates.loading}
                filePathsNotice={mentionCandidates.notice}
              />
            </div>
          </div>
        </div>}
        {panel && !homeFiles && <ProjectSidePanel centered={centered} key={`${scopeKey}:${panel.type}:${panelDepth}`} title={resource ? "文件预览" : panelTitle}
          className={inlinePanel ? "project-side-panel--main" : undefined} drawer={useOverlay} autoFocus onClose={() => setPanels([])}
          onBack={panelDepth > 1 ? popPanel : undefined}
          headerActions={resource && !narrow && !centered ? <Button variant="ghost" size="compact" aria-label={resourceExpanded ? "还原文件预览" : "展开文件预览"}
            onClick={() => setResourceExpanded(!resourceExpanded)}>
            {resourceExpanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </Button> : undefined}>

          {panel.type === "progress" && <ProjectProgress project={live} sharedId={sharedId} workspace={workspace} rows={rows}
            sessions={sessions} actorId={actorId} onOpenTask={openTask} onCreate={sharedId ? startTeamDraft : startDraft}
            onReport={preparePrivateDraft} onCoordinate={canSendChat && !!chatSharedId === !!sharedId ? row => {
              const person = chatHumans.find(m => m.id === row.remote?.assigneeId);
              mentionMember(person ?? echoProjectMember, `请协助核对「${row.title}」的阻塞原因和下一步安排。`);
            } : undefined} />}

          {panel.type === "task" && (rowIndex.has(panel.id) ? <ProjectTasks key={panel.id} {...taskProps} mode="detail" /> : <p role="status">任务已移除或当前不可访问。</p>)}
          {panel.type === "activity" && <ProjectActivity draftScope={projectScope} project={{ ...live, tasks: visibleTasks }} sharedId={sharedId} workspace={workspace} onOpenTask={openTask} />}
          {(panel.type === "overview" || panel.type === "person") && conversationDetails}
          {resource && <ProjectResourcePreview project={live} resource={resource.value} organization={resource.organization}
            verifyForReview={!!previewTask?.remote && !!resource.value.output && !!workspace.snapshot?.reviewDocuments &&
              previewTask.remote.assigneeId===actorId && (!previewTask.remote.deliveryStatus || previewTask.remote.deliveryStatus==="returned")}
            reviewActions={verified=>previewTask && <ProjectTasks verifiedOutput={verified} {...taskProps} mode="review" selectedTaskId={previewTask.id}
              reviewOutput={resource.value.output} reviewDocument={previewDocument} />}
            onUseForTeam={!resource.value.output && !onCloseEmbeddedGroup && sharedId && onStartTeamWork && !resource.localDiscussion && canEditTeamProject(workspace.snapshot?.role)
              ? chosen => useResource(chosen, true) : undefined}
            onClose={popPanel} onUse={resource.localDiscussion && sharedId || resource.value.output && previewTask?.remote ? undefined : useResource} onOpenSession={openProjectSession}
            onTask={previewTask ? () => { popPanel(); if (!panels.some(p => p.type === "task" && p.id === previewTask.id)) openTask(previewTask.id); } : undefined}
            onDiscussion={previewSource ? () => openChatSource(previewSource.id, previewSource.shared) : undefined}
            inputs={previewTask?.local?.executionInputs ?? previewTask?.local?.inputResources} onInput={id => openAsset(id, !!previewTask?.remote && !previewTask.local?.executionInputs?.find(input => input.id === id)?.localOnly)}
            onQuote={canSendChat && (previewDoc || localReviewOutput) ? () => {
              void quotePreview().then(() => changeView("conversation")).catch(error => onToast?.(friendlyError(error)));
            } : undefined}
            onReview={canSendChat && (previewDoc || localReviewOutput) && conversation.experts.some(e => e.mode !== "paused") ? () => requestInput({
              title: "请专家评审", description: "文件和专家会加入讨论草稿，发送前可继续编辑。",
              fields: [{ name: "expert", label: "项目专家", required: true, options: conversation.experts.filter(e => e.mode !== "paused").map(e => ({ value: e.id, label: e.name })) }],
              action: async values => {
                const member = chatMembers.find(m => m.kind === "expert" && m.id === values.expert);
                if (!member) throw new Error("专家不可用");
                await quotePreview();
                mentionMember(member, "请评审所附资料，指出需要修改的地方。");
              },
            }) : undefined} />}
        </ProjectSidePanel>}
        {groupOpen && <ProjectSidePanel key={`group:${chatScope}`} title={chatSharedId ? "项目群" : "本机讨论"}
          titleSuffix={chatSharedId && workspace.snapshot && <small>{activeMembers.length} 人</small>}
          hidden={!groupVisible} drawer={groupInDrawer}
          className={`project-group-panel${expandedGroup ? " project-side-panel--main" : ""}`}
          autoFocus={groupVisible && !(draftFocusRequest && initialTab === "conversation")} onClose={closeGroup}
          headerActions={<>
            {sharedId && capability?.supported !== false && !chatSharedId && <Button variant="ghost" size="compact" onClick={() => openGroup(false)}>切换到项目群</Button>}
            {chatSharedId && <>
              <IconButton label="打开项目文件" title="项目文件" aria-haspopup="dialog" disabled={!workspace.snapshot}
                onClick={() => openChatLibrary("documents")}><FolderOpen size={17} aria-hidden="true" /></IconButton>
              <IconButton label="项目成员" title="项目成员" aria-haspopup="dialog" disabled={!workspace.snapshot}
                onClick={() => pushPanel({ type: "group", view: "members" })}><Users size={17} aria-hidden="true" /></IconButton>
              <IconButton label="群设置" title="群设置" aria-haspopup="dialog" disabled={!workspace.snapshot}
                onClick={() => pushPanel({ type: "group", view: "settings" })}><Settings size={17} aria-hidden="true" /></IconButton>
            </>}
            {!chatSharedId && <Button variant="ghost" size="compact" aria-label="讨论详情" onClick={toggleContext}>
              <Settings2 size={16} aria-hidden="true" />
            </Button>}
            {(onCloseEmbeddedGroup ? !embeddedDrawer : !narrow) && <IconButton label={groupExpanded ? "还原项目群" : "展开项目群"} title={groupExpanded ? "还原项目群" : "展开项目群"}
              onClick={() => { setPanels([]); setGroupExpanded(!groupExpanded); }}>
              {groupExpanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </IconButton>}
          </>}>
          {groupContent}
        </ProjectSidePanel>}
      </ProjectGroupSplit>
      {groupDialog && chatSharedId && workspace.snapshot && createPortal(groupDialog.view === "settings"
        ? <ProjectConversationSettingsDialog key={chatScope} scope={chatScope} projectId={chatSharedId} onClose={popPanel}
          group={{ enabled: sharedSettingsEnabled, isAdmin: workspace.snapshot.role === "admin", memberCount: activeMembers.length, expertCount: conversation.experts.length,
            onOpen: (view, dirty) => {
              const navigate = () => pushPanel({ type: "group", view });
              if (dirty) requestConfirmation({ title: "舍弃未保存的修改？", description: "离开群设置后将丢失本次修改。",
                confirmLabel: "舍弃", cancelLabel: "继续编辑", danger: true, action: navigate });
              else navigate();
            } }} />
        : <ProjectGroupDirectoryDialog view={groupDialog.view} memberCount={activeMembers.length}
          personId={personId}
          onBack={panels.length - panelDepth > 1 ? popPanel : undefined} onClose={closeGroupDialogs}>
          {conversationDetails}
        </ProjectGroupDirectoryDialog>, document.body)}
      {inviting === inviteScope && <ProjectParticipantsButton project={live} sharedId={sharedId}
        onLinked={onTeamPublished} onOpenOrganization={onOpenOrganization} onChanged={() => void workspace.refresh()}
        dialogOnly={{ onClose: () => setInviting(undefined) }} />}
      {remindersOpen && sharedId && canEditTeamProject(workspace.snapshot?.role) && <ProjectReminderDialog key={scopeKey}
        projectId={sharedId} name={workspace.snapshot?.name ?? live.name} account={sharingAccount} onClose={() => setRemindersOpen(false)} />}
      {workspaceDialog === workspaceScope && createPortal(<ProjectWorkspaceDialog key={workspaceScope}
        cwd={taskCwd} defaultCwd={live.cwd} onSelectWorkspace={selectWorkspace}
        onOpenSettings={settingsDisabled ? undefined : openDefaultWorkspaceSettings} onClose={() => setWorkspaceDialog(undefined)} />, document.body)}
      {settingsOpen && createPortal(<ProjectSettingsDialog focusDirectory={focusDirectory} key={`${live.id}:${sharingAccount}`} project={live} sharedId={settingsProjectId} workspace={workspace} picker={picker} onClose={() => setSettingsOpen(false)}
        onManageDecisions={() => { setSettingsOpen(false); openChatLibrary("memory"); setLibrarySharedId(sharedId); }} onOpenSharedConversationSettings={settingsProjectId ? openSharedSettings : undefined} />, document.body)}
      {sharedId && sharedSettingsEnabled && sharedSettingsOpen === sharedChatScope && createPortal(<ProjectConversationSettingsDialog key={sharedChatScope} scope={sharedChatScope} projectId={sharedId} onClose={() => setSharedSettingsOpen(undefined)} />, document.body)}
      {(homeFiles || decisionsOpen && libraryTab === "documents") &&
        <ProjectFileDialog title="项目文件" project={live.name} onClose={closeFiles} className="project-files-dialog">
          <ProjectMaterials key={JSON.stringify([scopeKey,fileScope,organizationBoundary])} project={live} account={sharingAccount}
            sharedId={fileScope} workspace={workspace} selectedAssetIds={selectedAssetIds} mainOnly={capability?.echo?.projectEchoMainOnly}
            actorId={actorId} outputs={fileScope === sharedId ? outputs : []} initialFilter={homeFiles ? assetFilter : "all"}
            onWorkspaceSettings={homeFiles && !settingsDisabled ? ()=>{closeFiles();openSettings();} : undefined}
            onUseAsset={!fileScope && sharedId ? undefined : asset => { selectAsset(asset.id); closeFiles(); startDraft(); }}
            onTask={id=>{closeFiles();openTask(id);}} onLocate={id=>{closeFiles();openChatSource(id,true);}}
            onPreview={value=>{if(!homeFiles) closeFiles(); openResource(value,!fileScope);}} onUseOutput={homeFiles ? useOutput : undefined}
            onAttach={!homeFiles && libraryAttach && canSendChat ? addChatAttachment : undefined}
            searchContent={fileScope ? !!capability?.supported : true} localDocumentIds={!fileScope && !chatSharedId ? conversation.localDocumentIds : undefined}
            outputNotice={outputError && <p role="alert">部分成果读取失败：{outputError}<InlineButton onClick={refreshOutputs}>重试读取成果</InlineButton></p>}/>
        </ProjectFileDialog>}
      {decisionsOpen && libraryTab === "memory" && <ProjectDecisionsDialog key={`${chatScope}:${libraryTab}:${selectedDecision ?? ""}`} project={live} sharedId={librarySharedId} workspace={workspace} onClose={closeChatLibrary} sourceTask={decisionTask} onOpenTask={openTask} sourceMessage={decisionSource} selectedDecision={selectedDecision} onOpenSource={id => openChatSource(id, Boolean(librarySharedId))}
        onUseDecision={librarySharedId === sharedId && (!sharedId || canEditTeamProject(workspace.snapshot?.role)) ? entry => {
          setPinned({ scope: scopeKey, id: entry.id, revision: decisionRevision(entry) }); startDraft();
        } : undefined}
        />}
      {automationsOpen && <ProjectAutomationsDialog project={live} seed={scheduleSeed} data={automation} models={models} defaultModelId={projectModelId} onClose={() => setAutomationsOpen(false)} onOpenSession={openProjectSession} />}
      {sharedId && <ProjectQuestionsDialog open={questionsOpen} projectId={sharedId} draftKey={`project-question:${sharingAccount}:${sharedId}`} workspace={workspace} onClose={() => setQuestionsOpen(false)} />}
      <ProjectTasks key={`from-group:${chatScope}`} {...taskProps} mode="create" selectedTaskId={undefined}
        createForMember={memberRequest} onCreateForMemberHandled={() => setMemberRequest(undefined)}
        createFromMessage={taskSource} onCreateFromMessageHandled={() => setTaskSource(undefined)}
        onSelectedTaskChange={id => { if (id) pushPanel({ type: "task", id }); }} />
      {dialog}
    </div>
  );
}

export function ProjectTaskGroup(props: Omit<ComponentProps<typeof ProjectDetailView>, "picker" | "initialTab">) {
  const picker = useProjectPickerOptions(props.project.cwd);
  return <ProjectDetailView {...props} picker={picker} initialTab="conversation" />;
}
