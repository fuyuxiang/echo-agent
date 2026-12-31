import { unifyProjectTasks, type SharedTaskLink, type SharedAssetLink } from "@/lib/project-tasks";
import type { ProjectMemorySelection } from "@/lib/project-memory";
import { isRemovedModelId } from "@/lib/retired-models";
import { PROJECT_DELETED_MESSAGE } from "@/lib/team-project-client";
import { create } from "zustand";
import { projectsLoad, projectsSave, type PermissionMode } from "@/lib/agent-client";
import { finishProjectCatalogRestore, hasEarlierDeferredUiArchive, isProjectCatalogRestoreDeferred, RESTORED_PROJECT_CATALOG_KEY } from "@/lib/backup-client";
import type { SessionSummary } from "@/lib/types";
import { useSessionsStore } from "@/stores/sessions-store";

/**
 * 本地「项目」实体存储。Rust 后端私有数据目录是权威副本，
 * localStorage 只作冷启动缓存与旧版数据迁移来源。每次变更都会原子写回后端。
 */

export interface RefItem {
  id: string;
  name: string;
  iconUrl?: string;
  scope?: string;
}

/** 项目下的真实对话（EchoAgent 会话）。 */
export interface ProjectConversation {
  sessionId: string;
  title: string;
  createdAt: string;
  /** No taskId for a personal session inside a team project. */
  originShared?: ProjectOrganizationOrigin & { taskId?: string };
  executionMemory?: ProjectMemorySelection;
  /** Concrete local catalog model bound to this conversation. */
  modelId?: string;
  /** Source for excluding generated reports from future report evidence. */
  projectWeeklyReport?: boolean;
  /** Mirrors the session sidecar flag so project links never open a hidden row. */
  archived?: boolean;
  /** An existing task moved into this project receives its project contract on its next turn. */
  pendingProjectContext?: boolean;
}

export type ProjectTab = "conversation" | "overview" | "activity" | "task" | "asset" | "settings" | "schedule";
export type ProjectPanelRequest = { kind: "create" }
  | { kind: "task"; projectId: string; taskId: string }
  | { kind: "shared-task"; sharedProjectId: string; taskId: string; boundary: number }
  | { kind: "rename" | "remove"; projectId: string }
  | { kind: "delete-shared"; sharedProjectId: string; boundary: number; returnFocus: HTMLButtonElement | null };
export const canonicalProjectTab = (tab?: ProjectTab): ProjectTab => tab ?? "overview";

export interface LocalProjectDecision {
  sourceTaskId?: string;
  id: string;
  content: string;
  rationale: string;
  status: "active" | "retired";
  createdAt: string;
  updatedAt: string;
  sourceMessageId?: string;
  history?: { content: string; rationale: string; updatedAt: string }[];
}

/** updatedAt is also the local revision. Never reuse a timestamp after edits
 * in one millisecond or a backwards adjustment of the local clock. */
function nextDecisionRevision(previous?: string) {
  const last = previous ? Date.parse(previous) : NaN;
  return new Date(Number.isFinite(last) ? Math.max(last + 1, Date.now()) : Date.now()).toISOString();
}
export interface LocalProjectActivity {
  id: string;
  content: string;
  createdAt: string;
  kind: "comment" | "decision" | "task" | "file" | "settings";
  resourceId?: string;
}

interface ProjectDraftPermissionSelection {
  mode: PermissionMode;
}

export type PlanStatus = "pending" | "in_progress" | "paused" | "completed";

export interface PlanCard {
  id: string;
  title: string;
  status: PlanStatus;
  source?: string;
  /** Explicit model override. Missing means the project default is inherited until execution. */
  modelId?: string;
  /** Agent conversation created to execute this plan item. */
  sessionId?: string;
  sessionArchived?: boolean;
}

export interface TaskItem {
  assignmentSources?: { id: string; revision: number }[];
  collaboratorIds?: string[];
  inputRevisions?: Record<string, string>;
  sourceMessageIds?: string[];
  sourceAuthorId?: string;
  sourceAuthorName?: string;
  sourceReferenceIds?: { kind: "message" | "decision" | "task" | "document"; id: string; title: string }[];
  dependencyIds?: string[];
  inputResources?: { id: string; title: string; version?: number }[];
  /** Temporary group file references for retrying a confirmed task. Never persist file contents or local paths here. */
  chatFileInputs?: { messageId: string; revision: number; fileId: string }[];
  /** Exact project copies passed when the last bound session acknowledged its first turn. */
  executionInputs?: { id: string; title: string; version?: number; fileRevision?: string; familyId?: string; localOnly?: boolean }[];
  expertIds?: string[];
  dueAt?: string;
  reviewerId?: string;
  creatorId?: string;
  executor?: "human" | "echo";
  expectedOutputs?: string;
  assignmentId?: string;
  /** Plain task text before the legacy server's human-readable assignment notes. */
  assignmentDescription?: string;
  assignmentItemId?: string;
  delivery?: { id: string; title: string; version?: number };
  /** The shared task revision that confirmed this file. Private deliveries have no remote receipt. */
  deliveryReceipt?: { taskId: string; revision: number; status: "review" | "accepted" };
  submittedAt?: string;
  reviewHistory?: {
    at: string;
    action: "submitted" | "accepted" | "returned";
    note?: string;
    assetIds: string[];
  }[];
  acceptedAt?: string;
  createdAt?: string;
  description?: string;
  acceptance?: string;
  sourceMessageId?: string;
  assigneeId?: string;
  reviewNote?: string;
  returnedAt?: string;
  sharedTasks?: Record<string, SharedTaskLink>;
  originShared?: ProjectOrganizationOrigin;
  localTaskSource?: boolean;
  id: string;
  title: string;
  scope: "personal" | "shared";
  source: string;
  status: PlanStatus;
  /** Explicit model override. Missing means the project default is inherited until execution. */
  modelId?: string;
  /** Agent conversation created to execute this task. */
  sessionId?: string;
  sessionArchived?: boolean;
}

export interface ProjectOrganizationOrigin { account: string; projectId: string }

export interface AssetItem {
  fileRevision?: string;
  purpose?: "reference" | "output";
  sourceSessionId?: string;
  sourcePath?: string;
  sourceUpdatedAt?: number;
  sourceToolCallId?: string;
  sharedAssets?: Record<string, SharedAssetLink>;
  originShared?: ProjectOrganizationOrigin & { documentId?: string };
  localDocumentSource?: boolean;
  id: string;
  name: string;
  kind: "folder" | "file";
  ext?: string;
  sizeLabel?: string;
  updater?: string;
  updatedAt?: string;
  /** Canonical file copied into the project's private backend asset dir. */
  path?: string;
  sizeBytes?: number;
}

export interface ProjectMeta {
  id: string;
  name: string;
  needsWorkspaceLink?: boolean;
  description?: string;
  decisions?: LocalProjectDecision[];
  activity?: LocalProjectActivity[];
  automationIds?: string[];
  cwd?: string;
  instructions?: string;
  /** Preferred model for new project conversations, plans and tasks. */
  defaultModelId?: string;
  createdAt: string;
  // 详情
  connectors: RefItem[];
  experts: RefItem[];
  skills: RefItem[];
  /** Read-only migration source; new writes use tasks. */
  plans: PlanCard[];
  legacyPlans?: PlanCard[];
  schemaVersion?: 2 | 3;
  tasks: TaskItem[];
  assets: AssetItem[];
  /** Legacy local participant notes, preserved when saving existing projects. */
  members: string[];
  /** 项目下的真实对话（EchoAgent 会话列表），按创建时间倒序。 */
  conversations: ProjectConversation[];
  /** Shared workspace IDs partitioned by organization account; local data stays intact. */
  sharedProjects?: Record<string, string>;
  originShared?: ProjectOrganizationOrigin;
  /** Confirmed deletions override legacy publication recovery for the same account. */
  deletedSharedProjects?: Record<string, string>;
}

export function projectOwnsSession(project: ProjectMeta, sessionId: string): boolean {
  return project.conversations.some(item => item.sessionId === sessionId)
    || project.tasks.some(item => item.sessionId === sessionId)
    || project.plans.some(item => item.sessionId === sessionId);
}

const STORAGE_KEY = "echoagent.projects";
const DIRTY_KEY = "echoagent.projects.pending-backend-sync";
const DELETIONS_KEY = "echoagent.projects.pending-deletions";
const HYDRATION_BASE_KEY = "echoagent.projects.hydration-base";
let persistChain: Promise<void> = Promise.resolve();
let lastSaved: { revision: number; projects: ProjectMeta[] } | undefined;
let catalogSnapshot: { revision:string; projects:ProjectMeta[] } | undefined;
type ConflictChoice = "local" | "disk";
const conflictChoices = new Map<string, ConflictChoice>();
class ProjectMergeConflict extends Error {
  constructor(readonly key:string, readonly project:ProjectMeta, readonly label:string,
    readonly local:string, readonly disk:string, readonly accounts:string[], readonly deletedSide?:ConflictChoice) {
    super("项目目录有并发修改，请核对后选择保留的版本。");
  }
}
let persistRevision = 0;
let catalogRead: { base?: ProjectMeta[]; ready: Promise<void> } | undefined;
let catalogReadFailure: { base?: ProjectMeta[]; pending: boolean; error: unknown } | undefined;
let hydration: Promise<void> | undefined;
let pendingProjectDeletions = new Set<string>();

/** Await the current native catalogue before granting newly imported assets. */
export function flushProjectPersistence(): Promise<void> { return persistChain; }

export async function resolveProjectMerge(conflict: ProjectMergeConflict, choice:ConflictChoice) {
  if (useProjectsStore.getState().mergeConflict !== conflict) return;
  conflictChoices.set(conflict.key, choice);
  await hydrateProjectsFromBackend();
}

/** Deterministic, lossless migration: identical ids in the two old lists stay distinct. */
export function migrateProjectWorkItems(project: Pick<ProjectMeta, "tasks" | "plans">): TaskItem[] {
  const tasks = (Array.isArray(project.tasks) ? project.tasks : []).map((item) => ({ ...item, status: item.status ?? "pending" }));
  for (const plan of Array.isArray(project.plans) ? project.plans : []) {
    let id = `legacy-plan:${plan.id}`;
    while (tasks.some((task) => task.id === id)) id = `legacy-plan:${id}`;
    tasks.push({ ...plan, id, status: plan.status ?? "pending", scope: "personal", source: plan.source ?? "legacy-plan" });
  }
  return tasks;
}

function clearRemovedModelBinding<T extends { modelId?: string }>(item: T): T {
  return typeof item.modelId === "string" && isRemovedModelId(item.modelId) ? { ...item, modelId: undefined } : item;
}

function projectIdsByAccount(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function rebaseProjectIdsByAccount(base?: Record<string, string>, local?: Record<string, string>, saved?: Record<string, string>) {
  if (!base && !local && !saved) return undefined;
  const merged = { ...saved };
  for (const account of new Set([...Object.keys(base ?? {}), ...Object.keys(local ?? {})])) {
    const previous = base?.[account];
    const updated = local?.[account];
    if (previous === updated) continue;
    if (updated !== undefined) merged[account] = updated;
    else if (merged[account] === previous) delete merged[account];
  }
  return merged;
}

// A legacy record without a timestamp must compare identically when the
// catalogue is re-read to validate the user's conflict decision.
const legacyCreatedAt = new Date().toISOString();
/** 旧数据/外部数据补齐缺省详情字段，保证组件可直接读数组。 */
function normalize(x: unknown): ProjectMeta | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Partial<ProjectMeta> & { id?: unknown; name?: unknown };
  if (typeof o.id !== "string" || typeof o.name !== "string") return null;
  return {
    id: o.id,
    name: o.name,
    description: typeof o.description === "string" ? o.description : undefined,
    decisions: Array.isArray(o.decisions) ? o.decisions : [],
    activity: Array.isArray(o.activity) ? o.activity : [],
    automationIds: Array.isArray(o.automationIds) ? o.automationIds.filter(id => typeof id === "string") : [],
    cwd: o.cwd,
    needsWorkspaceLink: o.needsWorkspaceLink === true || undefined,
    instructions: o.instructions,
    defaultModelId: typeof o.defaultModelId === "string" && !isRemovedModelId(o.defaultModelId) ? o.defaultModelId : undefined,
    createdAt: o.createdAt ?? legacyCreatedAt,
    connectors: Array.isArray(o.connectors) ? o.connectors : [],
    experts: Array.isArray(o.experts) ? o.experts : [],
    skills: Array.isArray(o.skills) ? o.skills : [],
    plans: [],
    legacyPlans: o.legacyPlans ?? (Array.isArray(o.plans) && o.plans.length ? o.plans : undefined),
    schemaVersion: 3,
    tasks: unifyProjectTasks(migrateProjectWorkItems({ tasks: o.tasks ?? [], plans: o.plans ?? [] }), Array.isArray(o.conversations) ? o.conversations : []).map(clearRemovedModelBinding),
    assets: Array.isArray(o.assets) ? o.assets : [],
    members: Array.isArray(o.members) ? o.members : [],
    conversations: Array.isArray(o.conversations) ? o.conversations.map(clearRemovedModelBinding) : [],
    sharedProjects: projectIdsByAccount(o.sharedProjects),
    originShared: o.originShared,
    deletedSharedProjects: projectIdsByAccount(o.deletedSharedProjects),
  };
}

function loadLocalSnapshot(key: string): ProjectMeta[] | undefined {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return;
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(normalize).filter(Boolean) as ProjectMeta[] : undefined;
  } catch { return undefined; }
}

function hasRestoredCatalog(): boolean {
  if (isProjectCatalogRestoreDeferred()) return true;
  try { return window.localStorage.getItem(RESTORED_PROJECT_CATALOG_KEY) === "1"; }
  catch { return false; }
}

function load(): ProjectMeta[] {
  if (hasRestoredCatalog() && !loadLocalSnapshot(HYDRATION_BASE_KEY)) return [];
  if (hasEarlierDeferredUiArchive() && readProjectSyncFlag() !== "1") return [];
  return loadLocalSnapshot(STORAGE_KEY) ?? [];
}

function readProjectSyncFlag(): string | null {
  try { return window.localStorage.getItem(DIRTY_KEY); }
  catch { return null; }
}

function saveLocal(list: ProjectMeta[]): boolean {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    return true;
  } catch {
    return false; // quota / 隐私模式 — 静默降级为仅内存
  }
}

function clearProjectRecoveryKeys(savedLocal: boolean) {
  try {
    window.localStorage.removeItem(DIRTY_KEY);
    window.localStorage.removeItem(HYDRATION_BASE_KEY);
    if (savedLocal) {
      window.localStorage.removeItem(RESTORED_PROJECT_CATALOG_KEY);
      finishProjectCatalogRestore();
    }
  } catch { /* cache unavailable */ }
}

function rememberedProjectDeletions(): Set<string> {
  const ids = new Set(pendingProjectDeletions);
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(DELETIONS_KEY) ?? "[]");
    if (Array.isArray(value)) {
      for (const id of value) {
        if (typeof id === "string") ids.add(id);
      }
    }
  } catch { /* Proceed with the in-process deletion request. */ }
  return ids;
}

function saveProjectDeletions(ids: Set<string>) {
  pendingProjectDeletions = ids;
  try {
    if (ids.size) window.localStorage.setItem(DELETIONS_KEY, JSON.stringify([...ids]));
    else window.localStorage.removeItem(DELETIONS_KEY);
  } catch { /* The host still journals authorized cleanup before changing the catalogue. */ }
}

function persist(list: ProjectMeta[], detachedSessionId?: string, removedProjectId?: string): Promise<void> {
  const read = catalogRead;
  const readFailure = catalogReadFailure;
  const rebaseSource = (read ?? readFailure)?.base ?? catalogSnapshot?.projects;
  if (readFailure) readFailure.pending = true;
  if (removedProjectId) {
    const deletions = rememberedProjectDeletions();
    deletions.add(removedProjectId);
    saveProjectDeletions(deletions);
  }
  let removals: string[] = [];
  try {
    if (rebaseSource && !window.localStorage.getItem(HYDRATION_BASE_KEY)) {
      window.localStorage.setItem(HYDRATION_BASE_KEY, JSON.stringify(rebaseSource));
    }
    window.localStorage.setItem(DIRTY_KEY, "1");
  } catch { /* cache unavailable */ }
  saveLocal(list);
  const revision = ++persistRevision;
  useProjectsStore.setState({ persisting: true });
  // Serialize snapshots so a slower old write can never overwrite a newer one.
  persistChain = persistChain
    .catch(() => {})
    .then(async () => {
      if (read) await read.ready;
      else if (readFailure) throw readFailure.error;
      const snapshot = read ? useProjectsStore.getState().projects : list;
      // Writes waiting for hydration can include later edits. Use the deletion
      // intents that go with that snapshot so its first write journals cleanup.
      removals = [...rememberedProjectDeletions()].filter(id => !snapshot.some(project => project.id === id));
      const saved = catalogSnapshot;
      try {
        if (saved) {
          const version = await projectsSave(snapshot, detachedSessionId, removals, saved.revision);
          if (!version) throw new Error("未收到项目目录版本，请重试保存。");
          catalogSnapshot = { revision:version, projects:snapshot };
        } else {
          const version = removals.length ? await projectsSave(snapshot, detachedSessionId, removals)
            : detachedSessionId ? await projectsSave(snapshot, detachedSessionId) : await projectsSave(snapshot);
          if (version) catalogSnapshot = { revision:version, projects:snapshot };
        }
      } catch (error) {
        if (String(error).includes("PROJECT_CATALOG_CHANGED:")) {
          const detail = new Error(String(error).split("PROJECT_CATALOG_CHANGED:").pop());
          catalogReadFailure = {base:saved?.projects ?? rebaseSource, pending:true, error:detail};
          throw detail;
        }
        throw error;
      }
      lastSaved = { revision, projects: snapshot };
    });
  void persistChain.then(() => {
    if (removals.length) {
      const outstanding = rememberedProjectDeletions();
      const { clearDraft } = useSessionsStore.getState();
      for (const id of removals) {
        const chatKey = `project-chat:${id}`;
        for (const key of [chatKey, `${chatKey}:composition`, `${chatKey}:attachments`, `${chatKey}:request`,
          `project:${id}`, `project-workspace:${id}`, `project-assets:${id}`, `project-model:${id}`]) {
          clearDraft(key);
        }
        for (const key of Object.keys(useSessionsStore.getState().drafts)) {
          if (["project", "project-workspace", "project-assets", "project-model"].some(prefix => key.startsWith(`${prefix}:${id}:team:`))) clearDraft(key);
        }
        outstanding.delete(id);
      }
      saveProjectDeletions(outstanding);
    }
    if (revision !== persistRevision) return;
    clearProjectRecoveryKeys(saveLocal(useProjectsStore.getState().projects));
    useProjectsStore.setState({ persisting: false, persistError: null });
  }).catch((error) => {
    if (revision !== persistRevision) return;
    useProjectsStore.setState({
      persisting: false,
      persistError: String(error).replace(/^Error:\s*/, ""),
    });
  });
  return persistChain;
}

const uid = (p: string) => `${p}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

interface ProjectsState {
  projects: ProjectMeta[];
  persisting: boolean;
  persistError: string | null;
  mergeConflict?: ProjectMergeConflict;
  retryPersist: () => Promise<void>;
  /** Sidebar → ProjectsPanel communication: when set, the panel auto-opens this project. */
  activeProjectId: string | null;
  focusProjectDraft: boolean;
  activeProjectTab: ProjectTab;
  setActiveProjectId: (id: string | null, focusDraft?: boolean, tab?: ProjectTab) => void;
  panelRequest: ProjectPanelRequest | null;
  setPanelRequest: (request: ProjectPanelRequest | null) => void;
  /** One-shot composer selections, kept in memory across project navigation. */
  draftPermissions: Partial<Record<string, ProjectDraftPermissionSelection>>;
  setDraftPermission: (id: string, mode: PermissionMode) => void;
  consumeDraftPermission: (id: string, selection: ProjectDraftPermissionSelection) => void;
  add: (p: {
    id?: string;
    name: string;
    description?: string;
    cwd?: string;
    instructions?: string;
    defaultModelId?: string;
    connectors?: RefItem[];
    experts?: RefItem[];
    skills?: RefItem[];
    sharedProjects?: ProjectMeta["sharedProjects"];
    originShared?: ProjectOrganizationOrigin;
  }) => ProjectMeta;
  rename: (id: string, name: string) => void;
  linkSharedProject: (id: string, account: string, sharedId: string) => Promise<void>;
  detachDeletedSharedProject: (localIds: ReadonlySet<string>, account: string, sharedId: string) => void;
  remove: (id: string, confirmed?: ProjectMeta) => Promise<void>;
  updateConfig: (
    id: string,
    patch: Partial<Pick<ProjectMeta, "name" | "description" | "cwd" | "instructions" | "defaultModelId" | "connectors" | "experts" | "skills" | "automationIds">>,
  ) => void;
  recordActivity: (id: string, entry: Omit<LocalProjectActivity, "id" | "createdAt"> & { id?: string }) => void;
  saveDecision: (id: string, decision: Pick<LocalProjectDecision, "content" | "rationale" | "sourceMessageId" | "sourceTaskId">, decisionId?: string) => void;
  setDecisionRetired: (id: string, decisionId: string, retired: boolean) => void;
  addTask: (id: string, title: string, modelId?: string, details?: Partial<Pick<TaskItem,
    "description" | "acceptance" | "sourceMessageId" | "sourceMessageIds" | "sourceAuthorId" | "sourceAuthorName" | "sourceReferenceIds"
    | "assignmentSources" | "assigneeId" | "source" | "originShared" | "sharedTasks" | "inputResources" | "chatFileInputs" | "inputRevisions" | "collaboratorIds" | "expertIds" | "dependencyIds"
    | "dueAt" | "reviewerId" | "creatorId" | "executor" | "expectedOutputs">>) => string;
  addAssignment: (id: string, items: TaskItem[]) => Promise<void>;
  updateTask: (id: string, taskId: string, patch: Partial<TaskItem>) => void;
  linkSharedTask: (id: string, taskId: string, account: string, link: SharedTaskLink) => Promise<void>;
  linkSharedAsset: (id: string, assetId: string, account: string, link: SharedAssetLink) => Promise<void>;
  moveTask: (id: string, taskId: string, status: PlanStatus) => void;
  setTaskModel: (id: string, taskId: string, modelId: string) => void;
  linkTaskSession: (id: string, taskId: string, sessionId: string, modelId: string) => void;
  removeTask: (id: string, taskId: string) => void;
  addAsset: (id: string, a: Pick<AssetItem, "name" | "kind"> & Partial<AssetItem>) => void;
  addAssets: (id: string, assets: Array<Pick<AssetItem, "name" | "kind"> & Partial<AssetItem>>) => void;
  markAssetOrganizationOrigin: (id: string, assetId: string, originShared: ProjectOrganizationOrigin) => void;
  removeAsset: (id: string, assetId: string) => void;
  addConversation: (id: string, conv: ProjectConversation) => void;
  removeConversation: (id: string, sessionId: string) => void;
  /** Move a catalog task into one project without changing the runtime session. */
  moveSessionToProject: (id: string, session: SessionSummary) => Promise<void>;
  moveSessionsToProject: (id: string, sessions: SessionSummary[]) => Promise<void>;
  /** Link a copied session to its source project without cloning work items. */
  associateForkWithSourceProject: (sourceSessionId: string, fork: SessionSummary) => Promise<string | null>;
  /** Remove a session from one project without deleting the underlying history. */
  detachSessionFromProject: (id: string, sessionId: string) => Promise<void>;
  setProjectContextPending: (id: string, sessionId: string, pending: boolean) => void;
  updateConversationTitle: (id: string, sessionId: string, title: string) => void;
  /** Mirror archive state into every project reference to this session. */
  setSessionArchived: (sessionId: string, archived: boolean) => void;
  /** Repair duplicated project link flags from authoritative session rows. */
  reconcileSessionArchiveStates: (
    sessions: Array<Pick<SessionSummary, "sessionId" | "archived">>,
  ) => void;
  /** Remove deleted session links from conversations, plans and tasks. */
  removeSessionReferences: (sessionId: string) => void;
}

export const useProjectsStore = create<ProjectsState>((set, get) => {
  const patch = (id: string, fn: (p: ProjectMeta) => ProjectMeta) => {
    const next = get().projects.map((p) => { if (p.id !== id) return p; const changed = fn(p); return { ...changed, schemaVersion: 3 as const, tasks: unifyProjectTasks(changed.tasks, changed.conversations) }; });
    set({ projects: next });
    persist(next);
  };
  const commitMembership = async (next: ProjectMeta[], detachedSessionId?: string, removedProjectId?: string): Promise<void> => {
    next = next.map(project => ({ ...project, schemaVersion: 3, tasks: unifyProjectTasks(project.tasks, project.conversations) }));
    const previous = get().projects;
    set({ projects: next });
    try {
      await persist(next, detachedSessionId, removedProjectId);
    } catch (error) {
      // A later edit may already contain this move. Only roll back the exact
      // snapshot we submitted; otherwise keep the dirty cache for retry.
      if (get().projects === next && !(removedProjectId && error instanceof ProjectMergeConflict)) {
        set({ projects: previous });
        saveLocal(previous);
        if (removedProjectId) {
          const deletions = rememberedProjectDeletions();
          deletions.delete(removedProjectId);
          saveProjectDeletions(deletions);
        }
      }
      throw error;
    }
  };
  return {
    projects: load(),
    persisting: false,
    persistError: null,
    retryPersist: () => catalogReadFailure ? hydrateProjectsFromBackend() : persist(get().projects),
    activeProjectId: null,
    focusProjectDraft: false,
    activeProjectTab: "overview",
    setActiveProjectId: (id, focusDraft = false, tab = "overview") =>
      set(state => ({ activeProjectId: id, focusProjectDraft: focusDraft, activeProjectTab: tab, panelRequest: id ? null : state.panelRequest })),
    panelRequest: null,
    setPanelRequest: request => set(state => ({ panelRequest: request, activeProjectId: request ? null : state.activeProjectId })),
    draftPermissions: {},
    setDraftPermission: (id, mode) =>
      set(state => ({ draftPermissions: { ...state.draftPermissions, [id]: { mode } } })),
    consumeDraftPermission: (id, selection) => set(state => {
      if (state.draftPermissions[id] !== selection) return state;
      const draftPermissions = { ...state.draftPermissions };
      delete draftPermissions[id];
      return { draftPermissions };
    }),
    add: (p) => {
      const item: ProjectMeta = {
        id: p.id ?? uid("proj"),
        name: p.name,
        description: p.description,
        cwd: p.cwd || undefined,
        instructions: p.instructions || undefined,
        defaultModelId: p.defaultModelId || undefined,
        createdAt: new Date().toISOString(),
        connectors: p.connectors ?? [],
        experts: p.experts ?? [],
        skills: p.skills ?? [],
        plans: [],
        tasks: [],
        assets: [],
        members: [],
        conversations: [],
        ...(p.sharedProjects && { sharedProjects: p.sharedProjects }),
        ...(p.originShared && { originShared: p.originShared }),
      };
      const next = [item, ...get().projects];
      set({ projects: next });
      persist(next);
      return item;
    },
    rename: (id, name) => patch(id, (p) => ({ ...p, name })),
    linkSharedProject: async (id, account, sharedId) => {
      const previous = get().projects.find(project => project.id === id);
      if (!previous) throw new Error("本机项目已删除，无法保存协作关联");
      if (previous.deletedSharedProjects?.[account] === sharedId) throw new Error(PROJECT_DELETED_MESSAGE);
      if (previous.sharedProjects?.[account] === sharedId) {
        // A failed write leaves the link in the renderer's recovery cache.
        // Retry that same link instead of treating the cache as a disk receipt.
        await flushProjectPersistence().catch(() => persist(get().projects));
      } else {
        patch(id, project => ({ ...project, sharedProjects: { ...project.sharedProjects, [account]: sharedId } }));
        await flushProjectPersistence();
      }
      if (get().projects.find(project => project.id === id)?.sharedProjects?.[account] !== sharedId) {
        throw new Error("本机项目的协作关联已变化，请刷新项目后重试");
      }
    },
    detachDeletedSharedProject: (localIds, account, sharedId) => {
      if (!localIds.size) return;
      const next = get().projects.map(project => {
        if (!localIds.has(project.id)) return project;
        const sharedProjects = { ...project.sharedProjects };
        delete sharedProjects[account];
        return {
          ...project,
          sharedProjects,
          deletedSharedProjects: { ...project.deletedSharedProjects, [account]: sharedId },
        };
      });
      set({ projects: next });
      void persist(next);
    },
    remove: async (id, confirmed) => {
      if (confirmed && rowValue(confirmed) !== rowValue(get().projects.find(project => project.id === id))) {
        throw new Error("确认期间项目已更新，请核对最新资料后重新确认删除。");
      }
      await commitMembership(get().projects.filter(project => project.id !== id), undefined, id);
      set(state => {
        const draftPermissions = { ...state.draftPermissions };
        delete draftPermissions[id];
        return { draftPermissions };
      });
    },
    updateConfig: (id, cfg) => patch(id, (p) => ({
      ...p, ...cfg,
      needsWorkspaceLink: cfg.cwd && cfg.cwd !== p.cwd ? undefined : p.needsWorkspaceLink,
    })),
    recordActivity: (id, entry) => patch(id, p => entry.id && p.activity?.some(e => e.id === entry.id) ? p : ({ ...p, activity: [{ ...entry, id: entry.id ?? uid("event"), createdAt: new Date().toISOString() }, ...(p.activity ?? [])].slice(0, 500) })),
    saveDecision: (id, input, decisionId) => patch(id, p => {
      const old = p.decisions?.find(d => d.id === decisionId);
      const now = nextDecisionRevision(old?.updatedAt);
      const decision: LocalProjectDecision = old
        ? { ...old, ...input, updatedAt: now, history: [...(old.history ?? []), { content: old.content, rationale: old.rationale, updatedAt: old.updatedAt }] }
        : { ...input, id: uid("decision"), status: "active", createdAt: now, updatedAt: now };
      return { ...p, decisions: [decision, ...(p.decisions ?? []).filter(d => d.id !== decision.id)] };
    }),
    setDecisionRetired: (id, decisionId, retired) => patch(id, p => ({ ...p, decisions: p.decisions?.map(d => d.id === decisionId ? { ...d, status: retired ? "retired" : "active", updatedAt: nextDecisionRevision(d.updatedAt) } : d) })),
    addAssignment: async (id, items) => {
      const project = get().projects.find(p => p.id === id);
      const key = items[0]?.assignmentId;
      if (!project || !key || items.some(item => item.assignmentId !== key)) throw new Error("项目或分工已变化，请重新提取。");
      // Commit requests and their local dependency IDs together, before any remote write.
      if (!project.tasks.some(task => task.assignmentId === key)) {
        patch(id, p => ({ ...p, tasks: [...p.tasks, ...items] }));
      } else if (get().persistError) {
        await get().retryPersist();
      }
      await flushProjectPersistence();
    },
    addTask: (id, title, modelId, details) => {
      const taskId = uid("task");
      patch(id, p => ({ ...p, tasks: [...p.tasks, {
        scope: "personal", source: "manual", status: "pending", ...details, id: taskId, title, modelId,
        createdAt: new Date().toISOString(), localTaskSource: !details?.originShared,
      }] }));
      return taskId;
    },
    updateTask: (id, taskId, value) => patch(id, p => ({ ...p, tasks: p.tasks.map(task => task.id === taskId ? { ...task, ...value, id: task.id } : task) })),
    linkSharedTask: async (id, taskId, account, link) => {
      patch(id, project => {
        if (project.deletedSharedProjects?.[account] === link.projectId) throw new Error(PROJECT_DELETED_MESSAGE);
        return { ...project, tasks: project.tasks.map(task => task.id === taskId ? { ...task, sharedTasks: { ...task.sharedTasks, [account]: link } } : task) };
      });
      await flushProjectPersistence();
    },
    linkSharedAsset: async (id, assetId, account, link) => {
      patch(id, project => {
        if (project.deletedSharedProjects?.[account] === link.projectId) throw new Error(PROJECT_DELETED_MESSAGE);
        return { ...project, assets: project.assets.map(asset => asset.id === assetId ? { ...asset, sharedAssets: { ...asset.sharedAssets, [account]: link } } : asset) };
      });
      await flushProjectPersistence();
    },
    moveTask: (id, taskId, status) =>
      patch(id, (p) => ({
        ...p,
        tasks: p.tasks.map((task) => task.id === taskId ? { ...task, status } : task),
      })),
    setTaskModel: (id, taskId, modelId) =>
      patch(id, (p) => ({
        ...p,
        tasks: p.tasks.map((task) => task.id === taskId ? { ...task, modelId } : task),
      })),
    linkTaskSession: (id, taskId, sessionId, modelId) =>
      patch(id, (p) => ({
        ...p,
        tasks: p.tasks.filter(task => task.id === taskId || task.sessionId !== sessionId || task.source !== "conversation").map((task) => task.id === taskId ? { ...task, sessionId, modelId } : task),
      })),
    removeTask: (id, taskId) =>
      patch(id, (p) => {
        const task = p.tasks.find(item => item.id === taskId);
        const tasks = p.tasks.filter(item => item.id !== taskId);
        return { ...p, tasks, conversations: task?.sessionId && !tasks.some(item => item.sessionId === task.sessionId) ? p.conversations.filter(item => item.sessionId !== task.sessionId) : p.conversations };
      }),
    addAsset: (id, a) =>
      patch(id, (p) => ({
        ...p,
        assets: [
          ...p.assets,
          {
            id: uid("asset"),
            name: a.name,
            kind: a.kind,
            ext: a.ext,
            sizeLabel: a.sizeLabel,
            updater: a.updater ?? "-",
            updatedAt: a.updatedAt ?? new Date().toISOString(),
            path: a.path,
            sizeBytes: a.sizeBytes,
            fileRevision: a.fileRevision,
            purpose: a.purpose, sourceSessionId: a.sourceSessionId, sourcePath: a.sourcePath,
            sourceUpdatedAt: a.sourceUpdatedAt, sourceToolCallId: a.sourceToolCallId,
            originShared: a.originShared, localDocumentSource: a.localDocumentSource,
          },
        ],
      })),
    addAssets: (id, assets) => {
      if (assets.length === 0) return;
      const now = new Date().toISOString();
      patch(id, (p) => ({
        ...p,
        assets: [
          ...p.assets,
          ...assets.map((asset) => ({
            id: uid("asset"),
            name: asset.name,
            kind: asset.kind,
            ext: asset.ext,
            sizeLabel: asset.sizeLabel,
            updater: asset.updater ?? "-",
            updatedAt: asset.updatedAt ?? now,
            path: asset.path,
            sizeBytes: asset.sizeBytes,
            fileRevision: asset.fileRevision,
            purpose: asset.purpose, sourceSessionId: asset.sourceSessionId, sourcePath: asset.sourcePath,
            sourceUpdatedAt: asset.sourceUpdatedAt, sourceToolCallId: asset.sourceToolCallId,
            originShared: asset.originShared, localDocumentSource: asset.localDocumentSource,
          })),
        ],
      }));
    },
    markAssetOrganizationOrigin: (id, assetId, originShared) => patch(id, project => ({
      ...project,
      assets: project.assets.map(asset => asset.id === assetId && !asset.originShared ? { ...asset, originShared } : asset),
    })),
    removeAsset: (id, assetId) =>
      patch(id, (p) => ({ ...p, assets: p.assets.filter((a) => a.id !== assetId) })),
    addConversation: (id, conv) =>
      patch(id, (p) => ({
        ...p,
        conversations: [conv, ...p.conversations.filter(item => item.sessionId !== conv.sessionId)],
      })),
    removeConversation: (id, sessionId) =>
      patch(id, (p) => ({
        ...p,
        conversations: p.conversations.filter((c) => c.sessionId !== sessionId),
        tasks: p.tasks.filter(task => !(task.source === "conversation" && task.sessionId === sessionId)),
      })),
    moveSessionToProject: (id, session) => get().moveSessionsToProject(id, [session]),
    moveSessionsToProject: async (id, sessions) => {
      if (sessions.length === 0 || sessions.some(session => !session.sessionId || session.hidden || session.sessionKind === "subagent")) {
        throw new Error("该会话不能移入项目");
      }
      const distinct = [...new Map(sessions.map(session => [session.sessionId, session])).values()];
      const projects = get().projects;
      const target = projects.find((project) => project.id === id);
      if (!target) throw new Error("目标项目不存在");
      if (distinct.some(session => session.projectAccount)) throw new Error("组织会话只能在原项目中使用");
      if (distinct.some(session => projects.some(project => projectOwnsSession(project, session.sessionId)))) {
        throw new Error("该会话已归属项目，请先移出原项目");
      }
      const now = new Date().toISOString();
      const next = projects.map((project) => project.id === id ? {
        ...project,
        conversations: [...distinct.map(session => ({
          sessionId: session.sessionId,
          title: session.title || "未命名会话",
          createdAt: now,
          modelId: session.currentModelId,
          archived: !!session.archived,
          pendingProjectContext: true,
        })), ...project.conversations],
      } : project);
      const revision = persistRevision;
      try {
        await commitMembership(next);
      } catch (error) {
        // A later edit can save the move even if the last queued write fails.
        // Check the last native receipt and the current ownership together.
        const moved = new Set(distinct.map(session => session.sessionId));
        const isMoved = (row: { sessionId?: string; createdAt?: string }) =>
          row.createdAt === now && !!row.sessionId && moved.has(row.sessionId);
        const hasMove = (snapshot: ProjectMeta[]) =>
          snapshot.find(project => project.id === id)?.conversations.filter(isMoved).length === moved.size;
        while (hasMove(get().projects)) {
          const pending = persistChain;
          await pending.catch(() => {});
          if (!hasMove(get().projects)) break;
          if (lastSaved && lastSaved.revision > revision && hasMove(lastSaved.projects)) return;
          if (pending !== persistChain) continue;
          // None of the queued writes confirmed these links. Undo just this
          // move, preserving the other edits and their pending-sync marker.
          const restored = get().projects.map(project => project.id !== id ? project : {
            ...project,
            conversations: project.conversations.filter(row => !isMoved(row)),
            tasks: project.tasks.filter(row => row.source !== "conversation" || !isMoved(row)),
          });
          set({ projects: restored });
          saveLocal(restored);
          break;
        }
        throw error;
      }
    },
    associateForkWithSourceProject: async (sourceSessionId, fork) => {
      if (!fork.sessionId || fork.sessionId === sourceSessionId || fork.hidden || fork.sessionKind === "subagent") {
        throw new Error("分叉会话标识无效");
      }
      const projects = get().projects;
      const sources = projects.filter(project => projectOwnsSession(project, sourceSessionId));
      if (sources.length === 0) return null;
      if (sources.length !== 1) throw new Error("源会话的项目归属冲突，请先检查项目关联");
      if (projects.some(project => projectOwnsSession(project, fork.sessionId))) {
        throw new Error("分叉会话已归属项目");
      }
      const source = sources[0];
      const conversation = source.conversations.find((item) => item.sessionId === sourceSessionId);
      const next = projects.map((project) => project.id === source.id ? {
        ...project,
        conversations: [{
          sessionId: fork.sessionId,
          title: fork.title || "未命名会话",
          createdAt: new Date().toISOString(),
          modelId: fork.currentModelId,
          archived: !!fork.archived,
          ...(conversation?.originShared && { originShared: conversation.originShared }),
          ...(conversation?.executionMemory && { executionMemory: conversation.executionMemory }),
          // Work-item-only legacy references have no context provenance;
          // their new conversation receives the current contract once.
          pendingProjectContext: conversation ? !!conversation.pendingProjectContext : true,
        }, ...project.conversations],
      } : project);
      await commitMembership(next);
      return source.id;
    },
    detachSessionFromProject: async (id, sessionId) => {
      const projects = get().projects;
      const project = projects.find((item) => item.id === id);
      if (!project || !projectOwnsSession(project, sessionId)) throw new Error("会话已不在该项目中");
      if (project.conversations.some(c => c.sessionId === sessionId && c.originShared)
        || project.tasks.some(t => t.sessionId === sessionId && t.originShared)) {
        throw new Error("组织会话只能在原项目中使用");
      }
      const next = projects.map((project) => {
        if (project.id !== id) return project;
        const plans = project.plans.map((plan) => {
          if (plan.sessionId !== sessionId) return plan;
          const nextPlan: PlanCard = { ...plan };
          delete nextPlan.sessionId;
          delete nextPlan.sessionArchived;
          return nextPlan;
        });
        const tasks = project.tasks.filter(task => !(task.source === "conversation" && task.sessionId === sessionId)).map((task) => {
          if (task.sessionId !== sessionId) return task;
          const nextTask: TaskItem = { ...task };
          delete nextTask.sessionId;
          delete nextTask.sessionArchived;
          return nextTask;
        });
        return {
          ...project,
          conversations: project.conversations.filter(
            (conversation) => conversation.sessionId !== sessionId,
          ),
          plans,
          tasks,
        };
      });
      await commitMembership(next, sessionId);
    },
    setProjectContextPending: (id, sessionId, pending) => {
      const project = get().projects.find((item) => item.id === id);
      if (!project?.conversations.some((item) => item.sessionId === sessionId && !!item.pendingProjectContext !== pending)) return;
      patch(id, (item) => ({
        ...item,
        conversations: item.conversations.map((conversation) => conversation.sessionId === sessionId
          ? { ...conversation, pendingProjectContext: pending }
          : conversation),
      }));
    },
    updateConversationTitle: (id, sessionId, title) =>
      patch(id, (p) => ({
        ...p,
        conversations: p.conversations.map((c) => c.sessionId === sessionId ? { ...c, title } : c),
        tasks: p.tasks.map(task => task.sessionId === sessionId && task.source === "conversation" ? { ...task, title } : task),
      })),
    setSessionArchived: (sessionId, archived) => {
      let changed = false;
      const next = get().projects.map((project) => {
        const needsUpdate = project.conversations.some(
          (item) => item.sessionId === sessionId && !!item.archived !== archived,
        ) || project.plans.some(
          (item) => item.sessionId === sessionId && !!item.sessionArchived !== archived,
        ) || project.tasks.some(
          (item) => item.sessionId === sessionId && !!item.sessionArchived !== archived,
        );
        if (!needsUpdate) return project;
        changed = true;
        return {
          ...project,
          conversations: project.conversations.map((conversation) =>
            conversation.sessionId === sessionId
              ? { ...conversation, archived }
              : conversation,
          ),
          plans: project.plans.map((plan) =>
            plan.sessionId === sessionId
              ? { ...plan, sessionArchived: archived }
              : plan,
          ),
          tasks: project.tasks.map((task) =>
            task.sessionId === sessionId
              ? { ...task, sessionArchived: archived }
              : task,
          ),
        };
      });
      if (!changed) return;
      set({ projects: next });
      persist(next);
    },
    reconcileSessionArchiveStates: (sessions) => {
      const archivedById = new Map(
        sessions
          .filter((session) => session.archived !== undefined)
          .map((session) => [session.sessionId, !!session.archived]),
      );
      if (archivedById.size === 0) return;
      let changed = false;
      const next = get().projects.map((project) => {
        let projectChanged = false;
        const conversations = project.conversations.map((conversation) => {
          const archived = archivedById.get(conversation.sessionId);
          if (archived === undefined || !!conversation.archived === archived) return conversation;
          changed = true;
          projectChanged = true;
          return { ...conversation, archived };
        });
        const plans = project.plans.map((plan) => {
          if (!plan.sessionId) return plan;
          const archived = archivedById.get(plan.sessionId);
          if (archived === undefined || !!plan.sessionArchived === archived) return plan;
          changed = true;
          projectChanged = true;
          return { ...plan, sessionArchived: archived };
        });
        const tasks = project.tasks.map((task) => {
          if (!task.sessionId) return task;
          const archived = archivedById.get(task.sessionId);
          if (archived === undefined || !!task.sessionArchived === archived) return task;
          changed = true;
          projectChanged = true;
          return { ...task, sessionArchived: archived };
        });
        return projectChanged ? { ...project, conversations, plans, tasks } : project;
      });
      if (!changed) return;
      set({ projects: next });
      persist(next);
    },
    removeSessionReferences: (sessionId) => {
      let changed = false;
      const next = get().projects.map((project) => {
        const hasConversation = project.conversations.some((item) => item.sessionId === sessionId);
        const hasPlan = project.plans.some((item) => item.sessionId === sessionId);
        const hasTask = project.tasks.some((item) => item.sessionId === sessionId);
        if (!hasConversation && !hasPlan && !hasTask) return project;
        changed = true;
        const conversations = project.conversations.filter((item) => item.sessionId !== sessionId);
        const plans = project.plans.map((plan) => {
          if (plan.sessionId !== sessionId) return plan;
          const nextPlan: PlanCard = { ...plan };
          delete nextPlan.sessionId;
          delete nextPlan.sessionArchived;
          return nextPlan;
        });
        const tasks = project.tasks.filter(task => !(task.source === "conversation" && task.sessionId === sessionId)).map((task) => {
          if (task.sessionId !== sessionId) return task;
          const nextTask: TaskItem = { ...task };
          delete nextTask.sessionId;
          delete nextTask.sessionArchived;
          return nextTask;
        });
        return { ...project, conversations, plans, tasks };
      });
      if (!changed) return;
      set({ projects: next });
      persist(next, sessionId);
    },
  };
});

// Native JSON maps may have different key order from the renderer cache.
function rowValue(row: unknown) {
  return JSON.stringify(row, (_key, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

/** Replay only the fields edited since the cache was read, keeping newer disk values. */
function rebaseFields<T extends object>(base: T, local: T, stored: T, skip: (keyof T)[] = []): T {
  const result = { ...stored };
  const keys = new Set([...Object.keys(base), ...Object.keys(local)] as (keyof T)[]);
  for (const key of keys) {
    if (skip.includes(key) || JSON.stringify(base[key]) === JSON.stringify(local[key])) continue;
    if (key in local) result[key] = local[key];
    else delete result[key];
  }
  return result;
}

function rebaseRows<T extends object>(
  project:ProjectMeta, label:string, base: T[], local: T[], stored: T[],
  key: (row: T) => string, insert: "start" | "end", mergeFields = false,
): T[] {
  if (base === local) return stored;
  const initial = new Map(base.map(row => [key(row), row]));
  const current = new Map(local.map(row => [key(row), row]));
  const saved = new Set(stored.map(key));
  const merge = (id:string, disk?:T): T[] => {
    const before = initial.get(id), after = current.get(id);
    if (before === after || rowValue(before) === rowValue(after)) return disk ? [disk] : [];
    if (rowValue(before) === rowValue(disk) || rowValue(after) === rowValue(disk)) return after ? [after] : [];
    if (mergeFields && before && after && disk) {
      const keys = new Set([...Object.keys(before), ...Object.keys(after)] as (keyof T)[]);
      const incompatible = [...keys].some(field => rowValue(before[field]) !== rowValue(after[field])
        && rowValue(before[field]) !== rowValue(disk[field]) && rowValue(after[field]) !== rowValue(disk[field]));
      if (!incompatible) return [rebaseFields(before, after, disk)];
    }
    // Keep both originals untouched until the user selects one. A decision
    // applies only to these exact versions, even when retrying several conflicts.
    const token = rowValue([project.id,label,id,before,after,disk]);
    const choice = conflictChoices.get(token);
    if (!choice) {
      const accounts = [before,after,disk].flatMap(row => {
        const owner = (row as {originShared?:ProjectOrganizationOrigin} | undefined)?.originShared;
        return owner ? [owner.account] : [];
      });
      const display = (row?:T) => row ? JSON.stringify(row,(name,value) =>
        ["sharedAssets","sharedTasks","originShared"].includes(name) ? undefined : value,2) : "已删除";
      throw new ProjectMergeConflict(token, project, label, display(after), display(disk), accounts,
        !after ? "local" : !disk ? "disk" : undefined);
    }
    const selected = choice === "local" ? after : disk;
    return selected ? [selected] : [];
  };
  const rows = stored.flatMap(row => merge(key(row),row));
  const added = local.flatMap(row => saved.has(key(row)) ? [] : merge(key(row)));
  return insert === "start" ? [...added, ...rows] : [...rows, ...added];
}

function rebaseIds(base: string[], local: string[], disk:string[]) {
  const before = new Set(base), after = new Set(local), stored = new Set(disk);
  return [...disk.filter(id => !before.has(id) || after.has(id)),
    ...local.filter(id => !before.has(id) && !stored.has(id))];
}

// A missing project is an edit too. A fresh catalogue revision authorizes
// comparing the two versions, never deleting a project the user hasn't seen.
function chooseProject(base:ProjectMeta | undefined, local:ProjectMeta | undefined, disk:ProjectMeta | undefined) {
  const project = local ?? disk!;
  const token = rowValue(["project", project.id, base, local, disk]);
  const choice = conflictChoices.get(token);
  if (choice) return choice === "local" ? local : disk;
  const accounts = new Set<string>();
  const display = (value?:ProjectMeta) => value ? JSON.stringify(value, (key, field) => {
    if (key === "originShared" && field?.account) accounts.add(field.account);
    if (["originShared","sharedAssets","sharedTasks","sharedProjects","deletedSharedProjects"].includes(key)) return;
    return field;
  }, 2) : "已删除";
  throw new ProjectMergeConflict(token, project, "项目记录", display(local), display(disk),
    [...accounts], !local ? "local" : !disk ? "disk" : undefined);
}

function rebaseProjects(
  baseProjects: ProjectMeta[], latest: ProjectMeta[], backend: ProjectMeta[], allowMigration: boolean,
): ProjectMeta[] {
  const baseById = new Map(baseProjects.map((project) => [project.id, project]));
  const localById = new Map(latest.map((project) => [project.id, project]));
  const backendById = new Map(backend.map((project) => [project.id, project]));
  const merged: ProjectMeta[] = [];
  for (const local of latest) {
    const base = baseById.get(local.id);
    const stored = backendById.get(local.id);
    if (!base) {
      const selected = stored && rowValue(normalize(local)) !== rowValue(stored)
        ? chooseProject(undefined,local,stored) : local;
      if (selected) merged.push(selected);
      continue;
    }
    if (!stored) {
      if (allowMigration || (rowValue(normalize(base)) !== rowValue(normalize(local))
        && chooseProject(base,local,undefined))) merged.push(local);
      continue;
    }
    const result = rebaseFields(base, local, stored, ["sharedProjects", "deletedSharedProjects", "tasks", "conversations",
      "assets", "decisions", "activity", "automationIds", "connectors", "experts", "skills", "members", "plans", "legacyPlans"]);
    result.conversations = rebaseRows(local,"会话",base.conversations,local.conversations,stored.conversations,row => row.sessionId,"start",true);
    result.tasks = rebaseRows(local,"任务",base.tasks,local.tasks,stored.tasks,row => row.id,"end",true);
    result.assets = rebaseRows(local,"资料",base.assets,local.assets,stored.assets,row => row.id,"end");
    result.decisions = rebaseRows(local,"决策",base.decisions ?? [],local.decisions ?? [],stored.decisions ?? [],row => row.id,"start");
    result.activity = rebaseRows(local,"活动",base.activity ?? [],local.activity ?? [],stored.activity ?? [],row => row.id,"start");
    const names = {connectors:"连接器",experts:"专家",skills:"技能"};
    for (const collection of ["connectors","experts","skills"] as const) {
      result[collection] = rebaseRows(local,names[collection],base[collection],local[collection],stored[collection],row => row.id,"end");
    }
    result.plans = rebaseRows(local,"计划",base.plans,local.plans,stored.plans,row => row.id,"end");
    if (local.legacyPlans || stored.legacyPlans) result.legacyPlans = rebaseRows(local,"历史计划",base.legacyPlans ?? [],
      local.legacyPlans ?? [],stored.legacyPlans ?? [],row => row.id,"end");
    result.automationIds = rebaseIds(base.automationIds ?? [],local.automationIds ?? [],stored.automationIds ?? []);
    result.members = rebaseIds(base.members,local.members,stored.members);
    const sharedProjects = rebaseProjectIdsByAccount(base.sharedProjects, local.sharedProjects, stored.sharedProjects);
    const deletedSharedProjects = rebaseProjectIdsByAccount(base.deletedSharedProjects, local.deletedSharedProjects, stored.deletedSharedProjects);
    for (const [account, deleted] of Object.entries(deletedSharedProjects ?? {})) {
      if (sharedProjects?.[account] === deleted) delete sharedProjects[account];
    }
    merged.push({ ...result, sharedProjects, deletedSharedProjects });
  }
  const deletions = rememberedProjectDeletions();
  for (const stored of backend) {
    if (localById.has(stored.id)) continue;
    const base = baseById.get(stored.id);
    if (!deletions.has(stored.id)) {
      merged.push(stored);
    } else if ((!base || rowValue(normalize(base)) !== rowValue(stored))
      && chooseProject(base,undefined,stored)) {
      merged.push(stored);
    }
  }
  return merged;
}

/** Reconcile the renderer cache with the authority before writing full snapshots. */
export function hydrateProjectsFromBackend(): Promise<void> {
  if (hydration) return hydration;
  const cached = useProjectsStore.getState().projects;
  const revision = persistRevision;
  const restored = hasRestoredCatalog();
  const failedRead = catalogReadFailure;
  let hasPendingSync = failedRead?.pending || readProjectSyncFlag() === "1";
  const recoveredBase = hasPendingSync ? (failedRead ? failedRead.base : loadLocalSnapshot(HYDRATION_BASE_KEY)) : undefined;
  if (restored && !recoveredBase) hasPendingSync = false;
  const base = recoveredBase ?? cached;
  const rebaseSource = hasPendingSync ? recoveredBase : base;
  let needsWrite = false;
  const ready = (async () => {
    const catalog = await projectsLoad<ProjectMeta>();
    const versioned = catalog !== null && !Array.isArray(catalog);
    const backend = versioned ? catalog.projects : catalog;
    if (versioned && !catalog.revision) throw new Error("本机项目目录缺少版本信息");
    if (backend !== null && !Array.isArray(backend)) throw new Error("本机项目目录返回的数据无效");
    const normalized = (backend ?? []).map(normalize).filter(Boolean) as ProjectMeta[];
    const latest = useProjectsStore.getState().projects;
    // Once a versioned catalogue existed, its disappearance is a concurrent
    // deletion. Do not repopulate it as if this were the first migration.
    const hadCatalog = !!catalogSnapshot && catalogSnapshot.revision !== "missing";
    const allowMigration = backend === null && !hadCatalog && !restored && !hasEarlierDeferredUiArchive();
    const changedWhileReading = latest !== cached || revision !== persistRevision;
    let projects = normalized;
    if (hasPendingSync && !recoveredBase) {
      // A legacy deletion marker lacks evidence of which version was approved.
      const baseline = normalized.filter(item => latest.some(local => local.id === item.id))
        .map(item => ({...item, assets:[],decisions:[],activity:[],automationIds:[],connectors:[],experts:[],
          skills:[],members:[],plans:[],legacyPlans:[],tasks:[],conversations:[]}));
      projects = rebaseProjects(baseline, latest, normalized, true);
      needsWrite = true;
    } else if (recoveredBase || changedWhileReading) {
      projects = rebaseProjects(base, latest, normalized, allowMigration);
      needsWrite = true;
    } else if (allowMigration && cached.length > 0) {
      projects = cached;
      needsWrite = true;
    }
    const pending = rememberedProjectDeletions();
    if (projects.some(project => pending.has(project.id))) {
      for (const project of projects) pending.delete(project.id);
      saveProjectDeletions(pending);
    }
    catalogSnapshot = versioned ? {revision:catalog.revision, projects:normalized} : undefined;
    conflictChoices.clear();
    useProjectsStore.setState({ projects, mergeConflict:undefined, persistError:null });
    if (!needsWrite && revision === persistRevision) clearProjectRecoveryKeys(saveLocal(projects));
  })();
  catalogRead = { base: rebaseSource, ready };
  hydration = ready.then(async () => {
    catalogRead = undefined;
    catalogReadFailure = undefined;
    if (revision !== persistRevision) await flushProjectPersistence();
    else if (needsWrite) await persist(useProjectsStore.getState().projects);
  }, (error: unknown) => {
    catalogRead = undefined;
    catalogReadFailure = { base: rebaseSource, pending: hasPendingSync || revision !== persistRevision, error };
    useProjectsStore.setState({ mergeConflict:error instanceof ProjectMergeConflict ? error : undefined,
      persistError:String(error).replace(/^Error:\s*/, ""), persisting:false });
    throw error;
  }).finally(() => {
    hydration = undefined;
  });
  return hydration;
}
