import { ProjectParticipantsButton } from "./ProjectParticipantsButton";
import { ProjectTasks } from "./ProjectTasks";
import { ProjectMaterials } from "./ProjectMaterials";
import { ProjectSettingsDialog } from "./ProjectSettingsDialog";
import { ProjectConversationSettingsDialog, projectConversationModelLabel } from "./ProjectConversationSettingsDialog";
import { ProjectOverview, ProjectContextSidebar, ProjectActivity, ProjectDecisionsDialog } from "./ProjectWorkspaceSections";
import { ProjectResourcePreview, type ProjectResource } from "./ProjectResourcePreview";
import { ProjectAutomationsDialog, useProjectAutomations } from "./ProjectAutomationsDialog";
import { ProjectQuestionsDialog } from "./ProjectQuestionsDialog";
import { useProjectArtifacts } from "@/lib/use-project-artifacts";
import { isProjectOriginVisible, projectAssetRows, projectTaskRows, taskDiscussionSource, type UnifiedTask } from "@/lib/project-tasks";
import { projectPublicationLinks } from "@/lib/project-sharing";
import { importProjectOutput, isPersonalProjectDocument } from "@/lib/project-files";
import type { TaskArtifact } from "@/lib/artifact-catalog";
import { orgDownloadDocument } from "@/lib/org-client";
import { PanelRight, Settings2, Users, LockKeyhole, Check, LayoutDashboard, SquareCheck, Activity } from "lucide-react";
import { useProjectWorkspace, type CheckedProjectSnapshot } from "@/lib/use-project-workspace";
import { useSharedProjectId, projectSharingAccount } from "@/lib/project-sharing";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { isPrivateMemoryLookup, privateMemoryInSharedProject } from "@/lib/private-memory-lookup";
import { canEditTeamProject, captureTeamProjectOperation, projectRoleUnavailable, projectCollaborationCapabilities, PROJECT_DELETED_MESSAGE, teamProjectRequest, teamProjectUpload, type TeamProjectSnapshot, type TeamProjectOperation, type StartTeamWork, type OpenTeamExecution, type ProjectConversationSettings } from "@/lib/team-project-client";
import { findModelDisplayName } from "@/lib/model-presentation";
import { isConfiguredModelId, resolveConfiguredModelId } from "@/lib/model-selection";
import { Button } from "./Button";
import { useSessionsStore } from "@/stores/sessions-store";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ProjectConnectionNotice } from "./ProjectConnectionNotice";
import {
  useProjectsStore,
  type ProjectMeta,
  type ProjectTab,
  canonicalProjectTab,
  type RefItem,
} from "@/stores/projects-store";
import {
  type ProjectPickerOptions,
} from "./project-picker";
import { Composer } from "./Composer";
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
import { hasRelativeWorkspaceMention } from "@/lib/at-commands";
import type { StartProjectConversation } from "@/lib/project-context";
import type { ProjectViewSelection } from "@/lib/project-view";
import { selectProjectPermissionMode, usePermissionModeStore } from "@/stores/permission-mode-store";
import { flushProjectPersistence } from "@/stores/projects-store";
import { ProjectConversation } from "./ProjectConversation";
import { WorkFolderNotice } from "./WorkFolderNotice";
import { ProjectConversationDetails } from "./ProjectConversationDetails";
import { echoProjectMember, readProjectChatComposition, sendLocalProjectConversation, useProjectConversation, type ProjectChatAttachment, type ProjectChatAuthor, type ProjectChatDraft, type ProjectChatMessage, type ProjectChatReference } from "@/lib/project-conversation";
import { withProjectAssetSharing } from "@/lib/project-asset-sharing";
import { isQuotaBlocking, loadQuotaConfig, loadUsage } from "@/lib/usage-quota";
import "@/styles/project-context.css";
import "@/styles/project-workspace.css";

export function ProjectDetailView({
  onTeamPublished,
  onStartTeamWork,
  onOpenTeamExecution,
  project,
  actions,
  checkedSnapshot,
  initialTab = "overview",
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
  actions?: ReactNode;
  checkedSnapshot?: CheckedProjectSnapshot;
  onTeamPublished?: (id: string) => void;
  onStartTeamWork?: StartTeamWork;
  onOpenTeamExecution?: OpenTeamExecution;
  initialTab?: ProjectTab;
  navigationRequest?: number;
  draftFocusRequest?: number;
  onBack: () => void;
  /** Report the visible surface for navigation highlighting only. */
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
  const visibleAssets = live.assets.filter(asset => isProjectOriginVisible(asset.originShared, sharingAccount, sharedId));

  const draftKey = `project:${project.id}`;
  const workspaceDraftKey = `project-workspace:${project.id}`;
  const assetDraftKey = `project-assets:${project.id}`;
  const modelDraftKey = `project-model:${project.id}`;
  const projectDraft = useSessionsStore((state) => state.drafts[draftKey] ?? "");
  const workspaceOverride = useSessionsStore((state) => state.drafts[workspaceDraftKey]);
  const taskCwd = workspaceOverride || live.cwd;
  const selectedAssetDraft = useSessionsStore(state => state.drafts[assetDraftKey] ?? "[]");
  let selectedAssetIds: string[] = [];
  try { const parsed: unknown = JSON.parse(selectedAssetDraft); if (Array.isArray(parsed)) selectedAssetIds = parsed.filter((id): id is string => typeof id === "string"); } catch { /* An invalid optional selection never changes the text draft. */ }
  const selectedAssets = visibleAssets.filter(asset => selectedAssetIds.includes(asset.id) && asset.kind === "file" && asset.path);
  const hasInvalidAssetSelection = selectedAssetIds.some(id => !selectedAssets.some(asset => asset.id === id));
  const selectAssets = (ids: string[]) => {
    touchDraft(assetDraftKey);
    useSessionsStore.getState().setDraft(assetDraftKey, ids.length ? JSON.stringify(ids) : "");
  };
  const selectAsset = (id: string) => selectAssets([...new Set([...selectedAssetIds, id])]);
  const prepareProjectAttachments = async (attachments: string[] = []) => {
    if (hasInvalidAssetSelection) throw new Error("部分已选项目资料已删除或没有文件，请移除失效选择后重试");
    await flushProjectPersistence();
    const granted = selectedAssets.length ? await projectAssetsUse(live.id, selectedAssets.map(asset => asset.path!)) : [];
    const all = [...new Set([...attachments, ...granted])];
    if (all.length > 20) throw new Error("本次附件与项目资料合计不能超过20个文件");
    if (granted.length) {
      const stats = await filesystemAttachmentStats(all);
      if (stats.rejected.length) throw new Error(stats.rejected.map(file => file.reason).join("；"));
      if (stats.files.length !== all.length || stats.files.reduce((bytes, file) => bytes + file.sizeBytes, 0) > 64 * 1024 * 1024) throw new Error("本次附件与项目资料总大小不能超过64MB");
    }
    return all;
  };
  const [tab, setTab] = useState<ProjectTab>(canonicalProjectTab(initialTab));
  useEffect(() => {
    onViewChange?.({ projectId: project.id, tab });
  }, [onViewChange, project.id, tab]);
  useEffect(() => () => onViewChange?.(null), [onViewChange]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(() => { if (initialTab === "conversation") return false; try { const saved = localStorage.getItem("echoagent.project-context-hidden"); return saved === null ? window.innerWidth >= 900 : saved !== "1"; } catch { return true; } });
  const [selectedTaskId, setSelectedTaskId] = useState<string>();
  const appliedNavigation = useRef(navigationRequest);
  useEffect(() => {
    if (appliedNavigation.current === navigationRequest) return;
    appliedNavigation.current = navigationRequest;
    setTab(canonicalProjectTab(initialTab));
    setSelectedTaskId(undefined);
  }, [initialTab, navigationRequest]);
  const [assetFilter, setAssetFilter] = useState<"all" | "reference" | "output">("all");
  const [addFilesRequested, setAddFilesRequested] = useState(false);
  const [resourceSelection, setResource] = useState<{
    value: ProjectResource; scope: string; localDiscussion?: boolean; organization?: { boundary: number; operation: TeamProjectOperation };
  }>();
  const [decisionsOpen, setDecisionsOpen] = useState(false);
  const [decisionSource, setDecisionSource] = useState<ProjectChatMessage>();
  const [selectedDecision, setSelectedDecision] = useState<string>();
  const [libraryTab, setLibraryTab] = useState<"memory" | "documents">("memory");
  const [libraryAttach, setLibraryAttach] = useState(false);
  const [librarySharedId, setLibrarySharedId] = useState<string>();
  const [taskSource, setTaskSource] = useState<{ message: ProjectChatMessage; shared: boolean }>();
  const [localDiscussion, setLocalDiscussion] = useState(false);
  const [focusMessage, setFocusMessage] = useState<string>();
  const [sourceRequest, setSourceRequest] = useState<{ id: string; scope: string }>();
  const [automationsOpen, setAutomationsOpen] = useState(false);
  const [questionsOpen, setQuestionsOpen] = useState(false);
  const [localFocus, setLocalFocus] = useState(0);
  const organizationBoundary = useOrgSessionStore(state => state.boundaryRevision);
  const deletedSharedId = live.deletedSharedProjects?.[sharingAccount];
  const sharingDeleted = !sharedId && Boolean(deletedSharedId);
  const scopeKey = `${live.id}:${sharingAccount}:${sharedId ?? ""}`;
  const currentScope = useRef(scopeKey); currentScope.current = scopeKey;
  const resource = resourceSelection?.scope === scopeKey
    && (!resourceSelection.organization || resourceSelection.organization.boundary === organizationBoundary)
    ? resourceSelection : undefined;
  const openResource = (value: ProjectResource, fromLocalDiscussion = false) => {
    const remote = Boolean(value.asset?.remote);
    if (remote && organizationBoundary !== useOrgSessionStore.getState().boundaryRevision) return;
    setResource({ value, scope: scopeKey, localDiscussion: fromLocalDiscussion, organization: remote
      ? { boundary: organizationBoundary, operation: captureTeamProjectOperation() } : undefined });
  };
  useEffect(() => { setResource(undefined); setSettingsOpen(false); setDecisionsOpen(false); setAutomationsOpen(false); setQuestionsOpen(false); setSelectedTaskId(undefined); setTaskSource(undefined); setFocusMessage(undefined); }, [scopeKey, organizationBoundary]);
  useEffect(() => {
    // Upgrade the old localStorage association without modifying any source data.
    if (sharedId && live.sharedProjects?.[sharingAccount] !== sharedId) {
      void useProjectsStore.getState().linkSharedProject(live.id, sharingAccount, sharedId).catch(error => onToast?.(`协作关联待保存：${String(error)}`));
    }
  }, [sharedId, live.id, sharingAccount, live.sharedProjects, onToast]);
  const workspace = useProjectWorkspace(sharedId, checkedSnapshot);
  const members = workspace.snapshot?.members ?? (sharedId ? undefined : [{ userId: "self", displayName: "我" }]);
  const { artifacts, error: outputError, refresh: refreshOutputs } = useProjectArtifacts(live);
  const visibleTasks = live.tasks.filter(task => isProjectOriginVisible(task.originShared, sharingAccount, sharedId));
  const foreignSessions = new Set([...live.conversations, ...live.tasks]
    .filter(item => !isProjectOriginVisible(item.originShared, sharingAccount, sharedId))
    .map(item => item.sessionId));
  const outputs = artifacts.filter(output => !foreignSessions.has(output.sessionId));
  const automation = useProjectAutomations(live);
  const openProjectSession = (id: string, cwd?: string) => {
    const actualCwd = useSessionsStore.getState().independent.find(s => s.sessionId === id)?.cwd ?? cwd ?? live.cwd;
    if (onOpenProjectWorkItemSession) onOpenProjectWorkItemSession(live.id, id, actualCwd);
    else onOpenSession?.(id, actualCwd);
  };
  const actorId = useOrgSessionStore(state => state.session?.user?.id);
  const rows = projectTaskRows(live, workspace.snapshot, sharingAccount, projectPublicationLinks(live.id, sharingAccount, sharedId).tasks, actorId, sharedId);
  const projectSessionIds = JSON.stringify([...new Set([
    ...live.conversations.map(item => item.sessionId),
    ...live.plans.map(item => item.sessionId),
    ...rows.map(item => item.sessionId),
  ].filter((id): id is string => !!id && !foreignSessions.has(id)))].sort());
  const [sessionStatusAttempt, setSessionStatusAttempt] = useState(0);
  const [sessionStatusRequest, setSessionStatusRequest] = useState<{ loading: boolean; error?: string }>();
  useEffect(() => {
    let active = true;
    const store = useSessionsStore.getState();
    const present = new Set(store.independent.filter(entry => entry.status).map(entry => entry.sessionId));
    const ids = (JSON.parse(projectSessionIds) as string[])
      .filter(id => !present.has(id) && !store.deletedSessionIds.includes(id));
    if (!ids.length) {
      setSessionStatusRequest(undefined);
      return;
    }
    setSessionStatusRequest({ loading: true });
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
      if (active) setSessionStatusRequest(undefined);
    };
    void load().catch(error => {
      if (active) setSessionStatusRequest({ loading: false, error: friendlyError(error) });
    });
    return () => { active = false; };
  }, [projectSessionIds, scopeKey, sessionStatusAttempt]);
  const persisting = useProjectsStore(state => state.persisting);
  const persistError = useProjectsStore(state => state.persistError);
  const toggleContext = () => setContextOpen(value => { try { localStorage.setItem("echoagent.project-context-hidden", value ? "1" : "0"); } catch {} return !value; });
  const openTask = (id: string) => { setSelectedTaskId(rows.find(r => r.id === id || r.remoteId === id.replace(/^shared:/, ""))?.id ?? id); setTab("task"); };
  const showFiles = (filter: "all" | "reference" | "output" = "all") => { setAssetFilter(filter); setTab("asset"); };
  const addFiles = () => { showFiles(); setAddFilesRequested(true); };
  const useOutput = async (output: TaskArtifact) => {
    const scope = scopeKey;
    const fromSharedRun = workspace.snapshot?.runs?.some(run => run.sessionId === output.sessionId);
    const asset = await importProjectOutput(live.id, output, sharedId && fromSharedRun ? { account: sharingAccount, projectId: sharedId } : undefined);
    if (currentScope.current !== scope) return;
    if (asset) { selectAsset(asset.id); setResource(undefined); setTab("overview"); setLocalFocus(n => n + 1); }
  };
  const useResource = async (chosen: ProjectResource) => {
    const scope = scopeKey;
    if (chosen.output) return useOutput(chosen.output);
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
    selectAsset(asset.id); setResource(undefined); setTab("overview"); setLocalFocus(n => n + 1);
  };
  // Composer 失败原因。Composer 内部不持有"失败 alert",必须由调用方展示,
  // 否则用户看到"按了发送但什么都没发生"。
  const [sendError, setSendError] = useState<string | null>(null);
  const [workspaceError, setWorkspaceError] = useState<{ cwd?: string; message: string }>();
  const [composerExpert, setComposerExpert] = useState<AgentEntry | null>(null);
  const { requestConfirmation, requestInput, dialog } = useAppDialog(scopeKey);
  const sharedDraft = useRef<{ text: string; taskId: string; sharedId: string; account: string }>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const permissionDraft = useProjectsStore(state => state.draftPermissions[live.id]);
  const projectPermissionMode = usePermissionModeStore(state => selectProjectPermissionMode(state, permissionDraft?.mode));
  const workItemPermissionMode = usePermissionModeStore(selectProjectPermissionMode);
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
  const sharedChatScope = `${scopeKey}:${organizationBoundary}`;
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
  const useChatTab = tab === "conversation";
  const settingsProjectId = useChatTab ? chatSharedId : sharedId;
  const [conversationSupport, setConversationSupport] = useState<{ scope: string; supported?: boolean; settings?: boolean; unread?: boolean; error?: string }>();
  const [sharedConversationSettings, setSharedConversationSettings] = useState<{ scope: string; value: ProjectConversationSettings }>();
  const [sharedSettingsOpen, setSharedSettingsOpen] = useState<string>();
  const [supportAttempt, setSupportAttempt] = useState(0);
  const sharedSnapshotAvailable = Boolean(workspace.snapshot);
  useEffect(() => {
    if (!sharedId || !sharedSnapshotAvailable) return;
    let current = true;
    const identity = captureTeamProjectOperation();
    setConversationSupport({ scope: sharedChatScope });
    void projectCollaborationCapabilities(identity).then(caps => {
      if (!current) return;
      identity.assertCurrent();
      setConversationSupport({ scope: sharedChatScope, supported: caps.projectConversation === true, settings: caps.projectConversationSettings === true, unread: caps.projectUnread === true });
    }).catch(error => {
      if (current) setConversationSupport({ scope: sharedChatScope, error: String(error).replace(/^Error:\s*/, "") });
    });
    return () => { current = false; };
  }, [sharedId, sharedChatScope, sharedSnapshotAvailable, supportAttempt]);
  const capability = conversationSupport?.scope === sharedChatScope ? conversationSupport : undefined;
  useEffect(() => {
    if (chatSharedId && capability?.supported === false && tab === "conversation") setTab("overview");
  }, [capability?.supported, chatSharedId, tab]);
  const sharedSettingsEnabled = Boolean(sharedId && sharedSnapshotAvailable && capability?.settings);
  useEffect(() => {
    if (!sharedId || !sharedSettingsEnabled) return;
    let current = true;
    const identity = captureTeamProjectOperation();
    void (async () => {
      const value = await teamProjectRequest<ProjectConversationSettings>("conversationSettings", sharedId, undefined, undefined, identity);
      identity.assertCurrent();
      if (current) setSharedConversationSettings(previous => previous?.scope === sharedChatScope && previous.value.revision > value.revision ? previous : { scope: sharedChatScope, value });
    })().catch(() => { if (current) setSharedConversationSettings(previous => previous?.scope === sharedChatScope ? undefined : previous); });
    return () => { current = false; };
  }, [sharedChatScope, sharedId, sharedSettingsEnabled]);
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
  const documentRows = useChatTab || decisionsOpen
    ? projectAssetRows(live, chatSharedId ? workspace.snapshot : null, sharingAccount, projectPublicationLinks(live.id, sharingAccount, chatSharedId).assets) : [];
  const canUseLocalDocument = (asset: typeof live.assets[number]) => isPersonalProjectDocument(asset)
    && (!conversation.localDocumentIds || conversation.localDocumentIds.includes(asset.id));
  const chatDocuments = documentRows.flatMap<ProjectChatAttachment>(row => chatSharedId
    ? row.remote ? [{ id: row.remote.id, title: row.name, version: row.remote.version }] : []
    : row.local?.kind === "file" && canUseLocalDocument(row.local) ? [{ id: row.local.id, title: row.name }] : []);
  const chatDecisions = chatSharedId ? workspace.snapshot?.decisions ?? [] : live.decisions ?? [];
  const scopeAtRender = useRef(chatScope);
  scopeAtRender.current = chatScope;
  const setChatAttachments = (attachments: ProjectChatAttachment[]) => {
    touchDraft(chatAttachmentsKey);
    useSessionsStore.getState().setDraft(chatAttachmentsKey, attachments.length ? JSON.stringify(attachments) : "");
  };
  const openChatLibrary = (mode: "memory" | "documents", attach = false, decision?: string, source?: ProjectChatMessage) => {
    setLibrarySharedId(useChatTab ? chatSharedId : sharedId);
    setLibraryTab(mode); setLibraryAttach(attach); setSelectedDecision(decision); setDecisionSource(source); setDecisionsOpen(true);
  };
  const closeChatLibrary = () => { setDecisionsOpen(false); setDecisionSource(undefined); setSelectedDecision(undefined); };
  const addChatAttachment = (item: ProjectChatAttachment) => {
    if (chatAttachments.some(attachment => attachment.id === item.id)) { closeChatLibrary(); return; }
    if (chatAttachments.length >= 10) { onToast?.("一条消息最多添加 10 份资料。"); return; }
    setChatAttachments([...chatAttachments, item]);
    closeChatLibrary();
  };
  const openChatDocument = (id: string) => {
    const row = documentRows.find(item => chatSharedId ? item.remote?.id === id : item.local?.id === id && canUseLocalDocument(item.local));
    if (row) { openResource({ asset: row }, !chatSharedId); return; }
    const item = conversation.messages.flatMap(message => [...(message.attachments ?? []), ...(message.references ?? []).filter(ref => ref.kind === "document")]).find(document => document.id === id);
    if (chatSharedId && item && workspace.snapshot) {
      openResource({ asset: { id, name: item.title, remote: { id, title: item.title, familyId: id, version: "version" in item ? item.version ?? 0 : 0, status: "ready", ftsStatus: "", byteSize: 0, currentDocumentId: null, updatedAt: 0 } } });
    } else onToast?.("此资料已移除或当前无权访问。");
  };
  const sendChat = async (draft: ProjectChatDraft) => {
    const store = useSessionsStore.getState();
    const key = `${chatDraftKey}:request`;
    const textRevision = draftRevision(chatDraftKey);
    const attachmentRevision = draftRevision(chatAttachmentsKey);
    let previous: { fingerprint?: string; id?: string; draft?: ProjectChatDraft; composition?: string } = {};
    try { previous = JSON.parse(store.drafts[key] ?? "{}"); } catch { /* Replace invalid cached request data. */ }
    if (previous.draft && previous.draft.text === draft.text && previous.draft.collaborate === draft.collaborate
      && JSON.stringify(previous.draft.mentionIds) === JSON.stringify(draft.mentionIds) && previous.draft.replyTo === draft.replyTo
      && JSON.stringify(previous.draft.attachmentIds) === JSON.stringify(draft.attachmentIds) && previous.composition === composition) {
      draft = previous.draft;
    }
    const fingerprint = JSON.stringify(draft);
    const allowReplies = Boolean(chatSharedId) || !isQuotaBlocking(loadUsage(), loadQuotaConfig());
    if (!allowReplies && draft.mentionIds.length && previous.fingerprint !== fingerprint) {
      throw new Error("已达到本机 Token 限额。请在「用量统计」调整限额，或取消提及后发送消息。");
    }
    const id = previous.fingerprint === fingerprint && previous.id ? previous.id : crypto.randomUUID();
    const receipt = JSON.stringify({ fingerprint, id, draft, composition });
    if (!chatSharedId) await flushProjectPersistence();
    store.setDraft(key, receipt);
    await conversation.send({ ...draft, clientRequestId: id }, allowReplies);
    const latest = useSessionsStore.getState();
    if (draftRevision(chatDraftKey) === textRevision && (latest.drafts[chatDraftKey] ?? "").trim() === draft.text) latest.setDraft(chatDraftKey, "");
    if (draftRevision(chatAttachmentsKey) === attachmentRevision) setChatAttachments(chatAttachments.filter(item => !draft.attachmentIds?.includes(item.id)));
    if (latest.drafts[key] === receipt) latest.setDraft(key, "");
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
    setTab("conversation");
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
      description: "讨论中会保留撤回标记。由此消息产生的回答将停止作为项目依据。",
      danger: true,
      confirmLabel: "撤回消息",
      action: () => conversation.rewriteMessage(message.id, message.revision!),
    });
  };
  const privateLinks = chatSharedId ? [] : [
    ...rows.flatMap(row => {
      const source = taskDiscussionSource({ ...row, remote: undefined }, sharingAccount, sharedId);
      return source && !source.shared ? [{ source: source.id, reference: { kind: "task" as const, id: row.id, title: row.local?.title ?? row.title } }] : [];
    }),
    ...chatDecisions.flatMap(decision => decision.sourceMessageId ? [{ source: decision.sourceMessageId, reference: { kind: "decision" as const, id: decision.id, title: decision.content.slice(0, 60) } }] : []),
  ];
  const chatMessages = privateLinks.length ? conversation.messages.map(message => ({ ...message, references: [...(message.references ?? []), ...privateLinks.filter(link => link.source === message.id).map(link => link.reference)] })) : conversation.messages;

  const publishConversationOutput = (output: TaskArtifact, row: UnifiedTask) => {
    const source = taskDiscussionSource(row, sharingAccount, sharedId);
    if (!source || (source.shared ? !sharedId || !row.remote : !row.private)) return;
    const sourceMessageId = source.id;
    const targetId = source.shared ? sharedId : undefined;
    requestConfirmation({
      title: "将成果发布到项目讨论？",
      description: targetId ? "文件将上传到组织项目文档，并在原讨论中发布。项目成员可以打开该版本。" : "文件副本将保存在本机项目，并在原讨论中发布。",
      confirmLabel: "发布成果",
      action: async () => {
        const identity = targetId ? captureTeamProjectOperation() : undefined;
        const asset = await importProjectOutput(live.id, output, targetId ? { account: sharingAccount, projectId: targetId } : undefined);
        if (!asset?.path) return;
        if (scopeAtRender.current !== chatScope) throw new Error("项目已切换，请回到原项目继续发布");
        if (targetId && identity) {
          await withProjectAssetSharing(live.id, sharingAccount, targetId, asset.id, async () => {
            identity.assertCurrent();
            const link = useProjectsStore.getState().projects.find(project => project.id === live.id)?.assets.find(item => item.id === asset.id)?.sharedAssets?.[sharingAccount];
            if (link?.projectId === targetId && link.discussionSourceId === sourceMessageId) return;
            if (link?.projectId === targetId && link.documentId) {
              const store = useProjectsStore.getState();
              const request = link.discussionRequest?.sourceMessageId === sourceMessageId ? link.discussionRequest : { sourceMessageId, id: crypto.randomUUID() };
              await store.linkSharedAsset(live.id, asset.id, sharingAccount, { ...link, discussionRequest: request });
              identity.assertCurrent();
              await teamProjectRequest("sendConversationMessage", targetId, { clientRequestId: request.id, text: "已发布交付成果。", mentionIds: [], replyTo: sourceMessageId, attachmentIds: [link.documentId], references: row.remoteId ? [{ kind: "task", id: row.remoteId, title: asset.name }] : [] }, undefined, identity);
              identity.assertCurrent();
              await store.linkSharedAsset(live.id, asset.id, sharingAccount, { ...link, discussionSourceId: sourceMessageId, discussionRequest: undefined });
              return;
            }
            const [path] = await projectAssetsUse(live.id, [asset.path!], "share");
            identity.assertCurrent();
            const result = await teamProjectUpload(targetId, path, undefined, identity, { sourceMessageId, clientRequestId: `output:${asset.id}:${sourceMessageId}` });
            identity.assertCurrent();
            await useProjectsStore.getState().linkSharedAsset(live.id, asset.id, sharingAccount, { projectId: targetId, documentId: result.docId, familyId: result.familyId, discussionSourceId: sourceMessageId });
          });
          await workspace.refresh();
        } else {
          await sendLocalProjectConversation(live.id, { clientRequestId: `output-${asset.id}-${sourceMessageId}`, text: "已发布交付成果。", mentionIds: [], replyTo: sourceMessageId, attachmentIds: [asset.id], references: [{ kind: "task", id: row.id, title: asset.name }] }, projectModelId);
        }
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
    if (!mounted.current) return;
    const next = cwd || live.cwd;
    const apply = () => {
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
      description: <>从「{taskCwd ? displayPath(taskCwd) : "默认任务目录"}」切换至「{next ? displayPath(next) : "默认任务目录"}」。草稿中的相对 @ 引用会按新目录解释，请在发送前核对这些引用。</>,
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
  ): Promise<string | undefined> => {
    if (!onStartConversation && !(fromDraft && sharedId && onStartTeamWork)) {
      if (!fromDraft) throw new Error("当前项目无法启动会话");
      onToast?.("当前项目无法启动会话");
      return;
    }
    const expectedPermissionMode = fromDraft ? projectPermissionMode : workItemPermissionMode;
    if (expectedPermissionMode === undefined) {
      if (!fromDraft) throw new Error("任务权限正在更新，请稍后重试。");
      return;
    }
    setSendError(null);
    setWorkspaceError(undefined);
    const submittedRevision = draftRevision(draftKey);
    const workspaceRevision = draftRevision(workspaceDraftKey);
    const assetRevision = draftRevision(assetDraftKey);
    const modelRevision = draftRevision(modelDraftKey);
    try {
      const options = {
        cwd: taskCwd ?? null,
        requestedPermissionMode: fromDraft ? permissionDraft?.mode : undefined,
        expectedPermissionMode,
        prepareAttachments: () => prepareProjectAttachments(attachments),
        sourceTab: "task" as const,
      };
      let sessionId: string | undefined;
      if (fromDraft && sharedId) {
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
        if (!local || !link) throw new Error("本机任务关联不可用，请从任务列表继续");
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
        if (fromDraft && permissionDraft) {
          useProjectsStore.getState().consumeDraftPermission(live.id, permissionDraft);
        }
        const drafts = useSessionsStore.getState();
        const draftUnchanged = draftRevision(draftKey) === submittedRevision;
        const hasSeparateDraft = !fromDraft && Boolean(drafts.drafts[draftKey]?.trim() || draftAttachments(draftKey).length);
        if (!hasSeparateDraft && draftUnchanged) {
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
        setWorkspaceError({ cwd: taskCwd, message: `${recovery} ${detail}` });
      } else {
        setSendError(`${failureLabel}：${detail}`);
      }
      return undefined;
    }
  };

  return (
    <div className="pd-page project-workspace">
      <header className="project-surface-heading">
        <Button variant="ghost" size="compact" className="project-surface-heading__back" aria-label="返回项目列表" onClick={onBack}>
          <ChevronLeftIcon size="md" aria-hidden="true" />项目
        </Button>
        <div className="project-surface-heading__title"><h1>{workspace.snapshot?.name ?? live.name}</h1>
          <p>{sharedId ? "已共享" : "仅自己可见"}{useChatTab && ` · ${chatSharedId ? "组织讨论" : "本机讨论"}`}</p>
        </div>
        <div className="project-detail-members">
          {actions}
          {useChatTab && sharedId && capability?.supported !== false && <button type="button" className="pd-btn pd-btn--ghost" onClick={() => {
            closeChatLibrary(); setFocusMessage(undefined); setSourceRequest(undefined); setLocalDiscussion(!localDiscussion);
          }}>{chatSharedId ? "本机讨论" : "组织讨论"}</button>}
          {!useChatTab && <>
            {members && <span className="project-members-avatars" aria-label={`${members.length} 位参与者`}>{members.slice(0, 3).map(m => <span key={m.userId}>{m.displayName.slice(-1)}</span>)}</span>}
            <ProjectParticipantsButton key={deletedSharedId} project={live} sharedId={sharedId} onLinked={onTeamPublished} onOpenOrganization={onOpenOrganization} label="邀请" />
          </>}
          <button type="button" className="pd-btn project-details-trigger" onClick={toggleContext} aria-label={useChatTab ? undefined : contextOpen ? "收起项目上下文" : "展开项目上下文"} aria-pressed={contextOpen}><PanelRight size={16} />项目详情</button>
          <button type="button" className="pd-btn pd-btn--ghost" aria-label="项目设置" disabled={!!settingsProjectId && !workspace.snapshot} onClick={() => setSettingsOpen(true)}><Settings2 size={17} /></button>
        </div>
      </header>
      <div className={`pd-body project-unified-body project-workspace-body${contextOpen ? "" : " project-workspace-body--wide"}${useChatTab ? " project-conversation-shell" : ""}`}>
        <nav className="project-view-tabs" aria-label="项目视图">
          <button type="button" className={useChatTab ? "project-view-tabs__item project-view-tabs__item--active" : "project-view-tabs__item"} aria-current={useChatTab ? "page" : undefined} onClick={() => {
            if (sharedId && capability?.supported === false) setLocalDiscussion(true);
            setTab("conversation"); setSelectedTaskId(undefined);
          }}>讨论会话</button>
          <button type="button" className={!useChatTab ? "project-view-tabs__item project-view-tabs__item--active" : "project-view-tabs__item"} aria-current={!useChatTab ? "page" : undefined} onClick={() => { setTab("overview"); setSelectedTaskId(undefined); }}>工作台</button>
          {sharedId && <button type="button" className="pd-btn pd-btn--ghost project-view-tabs__question" disabled={!workspace.snapshot} onClick={() => setQuestionsOpen(true)}>问项目</button>}
        </nav>
        <div className="pd-main">
          {useChatTab ? <>
            {sharingDeleted && <ProjectConnectionNotice error={PROJECT_DELETED_MESSAGE} localRecord />}
            {chatSharedId && workspace.error && <ProjectConnectionNotice error={workspace.error} loading={workspace.loading} localRecord openingProject onRetry={() => void workspace.refresh()} onOpenOrganization={onOpenOrganization} />}
            {chatSharedId && capability?.error && <p className="project-inline-error" role="alert">{capability.error}<button className="pd-btn" type="button" onClick={() => setSupportAttempt(attempt => attempt + 1)}>重试</button></p>}
            {chatSharedId && !workspace.error && !capability?.error && capability?.supported === undefined && <p className="project-workspace-hint" role="status">正在连接共享项目…</p>}
            {!chatSharedId && live.needsWorkspaceLink && <WorkFolderNotice project={live} />}
            {conversationEnabled && <ProjectConversation key={chatScope} scopeKey={chatScope} messages={chatMessages} members={chatMembers} memberDetails={memberDetails} currentUserId={chatSharedId ? actorId : "self"}
              visibilityLabel={chatSharedId ? "消息对项目成员可见" : "消息仅自己可见"} canSend={canSendChat} draft={chatDraft}
              composition={readProjectChatComposition(composition, chatDraft)}
              onCompositionChange={value => useSessionsStore.getState().setDraft(compositionKey, value.text || value.replyTo ? JSON.stringify(value) : "")}
              onDraftChange={value => { touchDraft(chatDraftKey); useSessionsStore.getState().setDraft(chatDraftKey, value); }} onSend={sendChat}
              selectedAttachments={chatAttachments} onRemoveAttachment={id => setChatAttachments(chatAttachments.filter(item => item.id !== id))}
              onAddFiles={canSendChat ? () => openChatLibrary("documents", true) : undefined} onOpenAttachment={openChatDocument}
              onCreateTask={canSendChat ? message => { setTaskSource({ message, shared: Boolean(chatSharedId) }); setSelectedTaskId(undefined); setTab("task"); } : undefined}
              onProposeDecision={canSendChat ? message => openChatLibrary("memory", false, undefined, message) : undefined}
              onEditMessage={canSendChat ? editChatMessage : undefined} onRetractMessage={canSendChat ? retractChatMessage : undefined} canModerate={!!chatSharedId && workspace.snapshot?.role === "admin"}
              focusMessageId={focusMessage} onOpenTask={openTask} onOpenMessage={conversation.findMessage} onOpenReference={openChatReference}
              onAddExpert={!chatSharedId || workspace.snapshot?.role === "admin" ? () => setContextOpen(true) : undefined}
              hasOlder={conversation.hasOlder} onLoadOlder={conversation.loadOlder} pendingReplies={conversation.pendingReplies}
              collaborationEnabled={!chatSharedId && conversation.experts.filter(expert => expert.mode !== "paused").length >= 2}
              collaborationFailures={conversation.replyFailures} onRetryCollaboration={retryChatReply}
              onReadLatest={chatSharedId && capability?.unread ? conversation.markRead : undefined}
              loading={conversation.loading} error={conversation.error} onRetry={() => void conversation.refresh()}
            />}
            {conversationEnabled && canSendChat && conversation.replyFailures?.filter(failure => !conversation.messages.some(message => message.id === failure.messageId && message.collaboration)).map(failure => <p key={failure.messageId} className="project-inline-error" role="status">
              {failure.error ?? "有专家回复未完成。"}<button type="button" className="pd-btn pd-btn--small" onClick={() => {
                if (failure.uncertain) requestConfirmation({ title: "重新生成这条回复？", description: "请先查看原讨论。确认后 Echo 或专家将重新生成只读回复。", confirmLabel: "重新生成", action: () => retryChatReply(failure.messageId) });
                else void retryChatReply(failure.messageId).catch(error => onToast?.(friendlyError(error)));
              }}>{failure.uncertain ? "核对后重试回复" : "重试回复"}</button>
            </p>)}

          </> : <>
          <div className="project-workspace-title"><p>{workspace.snapshot?.goal || live.description || "集中管理相关任务、背景资料与交付成果。"}</p><div><span>{sharedId ? <Users size={14} /> : <LockKeyhole size={14} />}{sharedId ? "共享项目" : "仅自己可见"}</span>{members && <span>{members.length} 位参与者</span>}<span><Check size={13} />{persistError ? "本机保存失败" : persisting ? "正在保存…" : "本机更改已保存"}</span></div></div>
          <div className="pd-tabs-row">
            <nav className="pd-tabs" aria-label="项目内容" role="tablist">
              {([['overview','概览',LayoutDashboard],['task','任务',SquareCheck],['asset','资料与成果',FolderIcon],['activity','动态',Activity]] as const).map(([id,label,Icon]) => <button key={id} type="button" role="tab" id={`project-tab-${id}`} aria-label={label} aria-selected={tab === id} aria-controls="project-content-panel" className={`pd-tab-btn${tab === id ? " pd-tab-btn--on" : ""}`} onClick={() => { setTab(id); setSelectedTaskId(undefined); }}><Icon size={16} aria-hidden="true" />{label}{id === "task" && <span>{rows.length}</span>}{id === "asset" && <span>{visibleAssets.length + outputs.length}</span>}</button>)}
            </nav>
            {sharedId && <div className="project-sync-state"><span>{workspace.loading ? "同步中…" : workspace.error ? "共享暂不可用" : workspace.snapshot ? "已同步" : "待连接"}</span>{!workspace.error && <button className="pd-btn pd-btn--small" disabled={workspace.loading} onClick={() => void workspace.refresh()}>刷新</button>}</div>}
          </div>
          {sharingDeleted && <ProjectConnectionNotice error={PROJECT_DELETED_MESSAGE} localRecord />}
          {sharedId && workspace.error && <ProjectConnectionNotice error={workspace.error} loading={workspace.loading} localRecord openingProject onRetry={() => void workspace.refresh()} onOpenOrganization={onOpenOrganization} />}
          {sharedId && capability?.supported === false && <p className="project-workspace-hint">
            组织服务尚未启用项目对话。 <button type="button" className="pd-btn pd-btn--small" onClick={() => setSupportAttempt(attempt => attempt + 1)}>重新检查</button>
          </p>}
          {workspace.snapshot?.syncWarning && <p className="project-inline-error" role="alert">{workspace.snapshot.syncWarning}</p>}
          {workspace.snapshot && !canEditTeamProject(workspace.snapshot.role) && workspace.snapshot.role !== "viewer" && <p className="project-inline-error" role="status">{projectRoleUnavailable}</p>}
          {persistError && <p className="project-inline-error" role="alert">保存失败：{persistError}<button className="pd-btn" disabled={persisting} onClick={() => void useProjectsStore.getState().retryPersist().catch(() => {})}>重试保存</button></p>}
          <div className="pd-tab-content" id="project-content-panel" role="tabpanel" aria-labelledby={`project-tab-${tab}`}>
            {(tab === "overview" || tab === "task") && sessionStatusRequest?.loading && (
              <p className="project-workspace-hint" role="status">正在读取项目任务状态…</p>
            )}
            {(tab === "overview" || tab === "task") && sessionStatusRequest?.error && (
              <p className="project-inline-error" role="alert">部分项目任务状态读取失败：{sessionStatusRequest.error}
                <button type="button" className="pd-btn" onClick={() => setSessionStatusAttempt(attempt => attempt + 1)}>重试读取状态</button>
              </p>
            )}
            {tab === "overview" && <ProjectOverview project={live} rows={rows} outputs={outputs} onOpenTask={openTask} onOpenOutput={output => openResource({ output })} onTasks={() => setTab("task")} onFiles={() => showFiles("output")} onAddFiles={addFiles} />}
            {tab === "activity" && <ProjectActivity key={scopeKey} draftScope={scopeKey} project={{ ...live, tasks: visibleTasks }} sharedId={sharedId} workspace={workspace} onOpenTask={openTask} />}
            {tab === "task" && <ProjectTasks key={scopeKey} inlineDetails project={live} account={sharingAccount} sharedId={sharedId} workspace={workspace} models={models} defaultModelId={projectModelId} runDisabled={workItemPermissionMode === undefined} selectedTaskId={selectedTaskId} onSelectedTaskChange={setSelectedTaskId} outputs={outputs} onPreviewOutput={output => openResource({ output })}
              createFromMessage={taskSource} onCreateFromMessageHandled={() => setTaskSource(undefined)} onOpenSourceMessage={(id, shared) => openChatSource(id, shared)} onPublishOutput={publishConversationOutput} sharedConversationEnabled={!!capability?.supported}
              executionCwd={taskCwd} onSelectExecutionWorkspace={async () => { const path = await filesystemPickDirectory(); if (path) selectWorkspace(path); }}
              onRun={onStartConversation ? (message, modelId) => runProjectConversation(message, modelId, [], false) : undefined}
              onStartTeamWork={onStartTeamWork ? (snapshot, task, modelId) => onStartTeamWork(snapshot, task, modelId, { localProjectId: live.id, options: { cwd: taskCwd ?? null, expectedPermissionMode: workItemPermissionMode!, prepareAttachments: () => prepareProjectAttachments([]) } }) : undefined} onOpenTeamExecution={onOpenTeamExecution}
              onOpenSession={onOpenProjectWorkItemSession || onOpenSession ? openProjectSession : undefined}
              onRenameSession={onRenameSession && ((sessionId, title) => onRenameSession(sessionId, title, useSessionsStore.getState().independent.find(s => s.sessionId === sessionId)?.cwd ?? live.cwd))}
              onArchiveSession={onArchiveSession && ((sessionId, archived) => onArchiveSession(sessionId, archived, useSessionsStore.getState().independent.find(s => s.sessionId === sessionId)?.cwd ?? live.cwd))} />}
            {tab === "asset" && <><ProjectMaterials key={scopeKey} project={live} account={sharingAccount} sharedId={sharedId} workspace={workspace} selectedAssetIds={selectedAssetIds} onUseAsset={asset => { selectAsset(asset.id); setTab("overview"); setLocalFocus(n => n + 1); }} outputs={outputs} onPreview={openResource} onUseOutput={useOutput} initialFilter={assetFilter} addRequested={addFilesRequested} onAddHandled={() => setAddFilesRequested(false)} />{outputError && <p className="project-inline-error" role="alert">部分成果读取失败：{outputError}<button className="pd-btn" onClick={refreshOutputs}>重试读取成果</button></p>}</>}
          </div>

          {(tab === "overview" || tab === "task" && !selectedTaskId) && <div className="pd-composer-shell">
            {sharedId && <p className="project-composer-visibility"><Users size={14} aria-hidden="true" />执行报告对项目成员可见</p>}
            <Composer
              draftKey={draftKey}
              draft={projectDraft}
              focusRequest={(draftFocusRequest ?? 0) + localFocus}
              onDraftChange={(value) => useSessionsStore.getState().setDraft(draftKey, value)}
              draftAttachmentControls={selectedAssetIds.length > 0 ? (
                <div
                  className="composer-blocks project-draft-assets"
                  role="group"
                  aria-label="本次项目资料"
                  onClick={event => event.stopPropagation()}
                >
                  {selectedAssets.map(asset => (
                    <span className="composer-blocks__chip" key={asset.id}>
                      <span className="project-draft-assets__name" title={asset.name}>{asset.name}</span>
                      <button
                        type="button"
                        className="composer-blocks__chip-remove"
                        onClick={() => selectAssets(selectedAssetIds.filter(id => id !== asset.id))}
                        aria-label={`移除本次资料 ${asset.name}`}
                      >
                        <span aria-hidden="true">×</span>
                      </button>
                    </span>
                  ))}
                  {hasInvalidAssetSelection && (
                    <>
                      <span role="alert">部分项目资料已失效</span>
                      <button type="button" className="pd-btn pd-btn--small" onClick={() => selectAssets(selectedAssets.map(asset => asset.id))}>
                        移除失效选择
                      </button>
                    </>
                  )}
                  {selectedAssets.length > 1 && (
                    <button type="button" className="pd-btn pd-btn--small" onClick={() => selectAssets([])}>
                      清除本次资料选择
                    </button>
                  )}
                </div>
              ) : null}
              streaming={false}
              onSend={async (text, attachments) => Boolean(draftModelId && await runProjectConversation(text, draftModelId, attachments ?? [], true))}
              sendDisabled={projectPermissionMode === undefined || !!sharedId && !canEditTeamProject(workspace.snapshot?.role)}
              onCancel={() => { /* 项目页 composer 不流式,onCancel 为 Composer prop 必传的占位。 */ }}
              placeholder="描述下一项工作"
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
              onSelectWorkspace={selectWorkspace}
              projectWorkspaceDefault={{ cwd: live.cwd }}
              workspaceError={workspaceError?.cwd === taskCwd ? workspaceError?.message : undefined}
              automaticWorkspace={!taskCwd}
              showMeta
              compact
              projectDraftPermission={{ mode: permissionDraft?.mode, onChange: mode => useProjectsStore.getState().setDraftPermission(live.id, mode) }}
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
            {(sendError || unavailableModelMessage) && (
              <div className="pd-composer-warning" role="alert">
                <span>{sendError ?? unavailableModelMessage}</span>
                {models.length === 0 && onOpenModelSettings && (
                  <button type="button" onClick={onOpenModelSettings}>
                    前往设置模型
                  </button>
                )}
              </div>
            )}
          </div>}
          </>}
        </div>
            {contextOpen && useChatTab && <ProjectConversationDetails scope={chatScope} shared={!!chatSharedId} members={[...chatHumans, echoProjectMember]} experts={conversation.experts} choices={picker.options.experts.map(option => option.reference)}
          canManage={conversationEnabled && (!chatSharedId || workspace.snapshot?.role === "admin")} modelName={chatSharedId ? projectConversationModelLabel(sharedConversationSettings?.scope === sharedChatScope ? sharedConversationSettings.value : undefined) : projectModelId ? findModelDisplayName(models, projectModelId) : "跟随应用默认"}
          memories={chatDecisions.filter(decision => decision.status === "active").slice(0, 3)} documents={chatDocuments.slice(0, 3)}
          onClose={toggleContext} onSettings={() => setSettingsOpen(true)} onSharedSettings={chatSharedId ? openSharedSettings : undefined} onMemory={id => openChatLibrary("memory", false, id)} onDocuments={() => openChatLibrary("documents")} onDocument={openChatDocument}
          invite={<ProjectParticipantsButton key={deletedSharedId} project={live} sharedId={sharedId} onLinked={onTeamPublished} onOpenOrganization={onOpenOrganization} label={sharedId ? "邀请" : "共享项目"} />}
          onSaveExpert={conversation.saveExpert} onRemoveExpert={conversation.removeExpert} onClearMemory={conversation.clearExpertMemory} />}
        {contextOpen && !useChatTab && <ProjectContextSidebar project={live} workspace={workspace} onClose={toggleContext} onSettings={() => setSettingsOpen(true)} onFiles={() => showFiles("reference")} onAddFiles={addFiles} onDecisions={() => openChatLibrary("memory")} onAutomations={() => setAutomationsOpen(true)} automationCount={automation.automations.length} />}
      </div>
      {settingsOpen && createPortal(<ProjectSettingsDialog key={`${live.id}:${sharingAccount}`} project={live} sharedId={settingsProjectId} workspace={workspace} picker={picker} onClose={() => setSettingsOpen(false)} onOpenSharedConversationSettings={settingsProjectId ? openSharedSettings : undefined} />, document.body)}
      {sharedId && sharedSettingsEnabled && sharedSettingsOpen === sharedChatScope && createPortal(<ProjectConversationSettingsDialog key={sharedChatScope} scope={sharedChatScope} projectId={sharedId} onSettings={value => setSharedConversationSettings({ scope: sharedChatScope, value })} onClose={() => setSharedSettingsOpen(undefined)} />, document.body)}
      {decisionsOpen && <ProjectDecisionsDialog key={`${chatScope}:${libraryTab}:${selectedDecision ?? ""}`} project={live} sharedId={librarySharedId} workspace={workspace} onClose={closeChatLibrary} sourceMessage={decisionSource} selectedDecision={selectedDecision} onOpenSource={id => openChatSource(id, Boolean(librarySharedId))} initialTab={libraryTab}
        documents={<ProjectMaterials project={live} account={sharingAccount} sharedId={librarySharedId} workspace={workspace} selectedAssetIds={selectedAssetIds}
          onUseAsset={!librarySharedId && sharedId ? undefined : asset => { selectAsset(asset.id); closeChatLibrary(); setTab("overview"); setLocalFocus(n => n + 1); }}
          onPreview={value => openResource(value, !librarySharedId)} onAttach={libraryAttach && canSendChat ? addChatAttachment : undefined}
          searchContent={librarySharedId ? !!capability?.supported : true} localDocumentIds={!librarySharedId && !chatSharedId ? conversation.localDocumentIds : undefined} />} />}
      {automationsOpen && <ProjectAutomationsDialog project={live} data={automation} models={models} defaultModelId={projectModelId} onClose={() => setAutomationsOpen(false)} onOpenSession={openProjectSession} />}
      {sharedId && <ProjectQuestionsDialog open={questionsOpen} projectId={sharedId} draftKey={`project-question:${sharingAccount}:${sharedId}`} workspace={workspace} onClose={() => setQuestionsOpen(false)} />}
      {resource && <ProjectResourcePreview key={`${sharingAccount}:${resource.value.output?.id ?? resource.value.asset?.id}`} project={live} resource={resource.value} organization={resource.organization?.operation} onClose={() => setResource(undefined)} onUse={resource.localDiscussion && sharedId ? undefined : useResource} onOpenSession={openProjectSession} />}
      {dialog}
    </div>
  );
}
