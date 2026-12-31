import { invoke } from "@tauri-apps/api/core";
import type { ProjectConversationOptions } from "./project-context";
import type { AgentEntry } from "./types";
import type { TeamTemplate } from "@/features/groups/group-client";
import type { QueueRecipient } from "./queue-recipient";
import { useOrgSessionStore } from "@/stores/org-session-store";

export interface TeamProjectOperation {
  expectedGeneration: number | undefined;
  assertCurrent: () => void;
}
export function captureTeamProjectOperation(): TeamProjectOperation {
  const initial = useOrgSessionStore.getState();
  const boundary = initial.boundaryRevision;
  return {
    expectedGeneration: initial.session?.accountGeneration,
    assertCurrent: () => {
      const current = useOrgSessionStore.getState();
      if (!current.session?.loggedIn || current.boundaryRevision !== boundary) {
        throw new Error("组织身份或权限已变化，请重新打开项目后操作");
      }
    },
  };
}

export type ProjectRole = "admin" | "collaborator" | "viewer";
export const canEditTeamProject = (role: unknown) => role === "admin" || role === "collaborator";
export const projectRoleUnavailable = "组织服务未返回可识别的项目角色。请刷新项目，若仍无法确认请联系组织管理员。";
export type TeamTaskStatus = "pending" | "in_progress" | "blocked" | "review" | "accepted";
export const TEAM_TASK_LABELS: Record<TeamTaskStatus, string> = { pending: "待开始", in_progress: "进行中", blocked: "阻塞", review: "待验收", accepted: "已验收" };
export interface ProjectReadState { unreadCount: number; lastReadSequence: number; latestSequence: number }
export interface TeamProject extends Partial<ProjectReadState> { syncWarning?: string; syncChecking?: boolean; id: string; name: string; goal: string; scopeId: string; ownerId: string; revision: number; updatedAt: number; role: ProjectRole }
export interface ProjectConversationSettings {
  projectEchoMainOnly?: boolean;
  documentCapabilities?: {
    revision:string; model:string | null; host?:string; checkedAt?:number;
    status:"unknown" | "verified" | "temporary" | "unsupported"; mainImages:number; scopedPdf:boolean;
  };
  inputServices?: { chat?: string; analysis: boolean; documents: boolean };
  publicSearch?: { host: string; revision: string };
  modelId: string | null;
  activeModelId: string | null;
  modelOptions: { id: string; label: string }[];
  scopeIds: string[];
  scopeOptions: { id: string; name: string }[];
  revision: number;
  canManage: boolean;
}
export interface ProjectMember { userId: string; username: string; displayName: string; role: ProjectRole; status: string }
export interface ProjectMemberCandidate { userId: string; username: string; displayName: string }
export interface ProjectWorkflowFeatures {
  projectChatFileList?: boolean;
  projectChatFilePromotion?: boolean;
  projectTaskReplyFiles?: boolean;
  projectTaskChatFiles?: boolean;
  assignmentBatches?: boolean;
  taskDependencies?: boolean;
  reviewDocuments?: boolean;
  executionLeases?: boolean;
  deliveryEvents?: boolean;
}
export interface ProjectEchoCapabilities {
  documentPlanVersion?: 1;
  documentSettings?: ProjectConversationSettings;
  projectEchoAnalysis?: boolean;
  projectEchoRevision?: number;
  projectEchoDocuments?: boolean;
  projectEchoMainOnly?: boolean;
  projectDocumentStates?: boolean;
}
export interface ProjectCollaborationCapabilities extends ProjectWorkflowFeatures, ProjectEchoCapabilities { automaticProjectMemory?: boolean; taskIdentity?: boolean; projectComments?: boolean; decisionRevisions?: boolean; projectDeletion?: boolean; projectConversation?: boolean; projectChatFiles?: boolean; projectConversationSettings?: boolean; projectUnread?: boolean; version: number; memberSearch: boolean; memberRoles: boolean; idempotentCreate: boolean }
export const PROJECT_DELETED_MESSAGE = "共享项目已删除";
type ProjectFailureKind = "unknown" | "connection" | "rejected" | "access" | "deleted" | "forbidden" | "sign-in";
export class ProjectRequestFailure extends Error {
  constructor(readonly kind: ProjectFailureKind, message: string) {
    super(projectCollaborationError(message));
  }
}

function projectRequestFailure(error: unknown): Error {
  const failure = error as Partial<ProjectRequestFailure> | null;
  if (typeof failure?.message === "string" && failure.kind
    && ["unknown","connection","rejected","access","deleted","forbidden","sign-in"].includes(failure.kind)) {
    return new ProjectRequestFailure(failure.kind, failure.message);
  }
  return new Error(projectCollaborationError(error));
}

export function projectCollaborationError(error: unknown): string {
  const text = String(error).replace(/^Error:\s*/, "");
  return /接口不存在|Route .*not found|Cannot (GET|POST).*projects/i.test(text)
    ? "当前组织服务尚未提供项目协作，请联系管理员升级服务。个人项目仍可正常使用。" : text;
}
export function projectConnectionIssue(cause: unknown) {
  if (cause instanceof ProjectRequestFailure) {
    if (cause.kind === "forbidden" || cause.kind === "rejected") return undefined;
    if (cause.kind !== "unknown") return cause.kind;
  }
  const error = projectCollaborationError(cause);
  if (error === PROJECT_DELETED_MESSAGE) return "deleted";
  if (/\bHTTP 5\d\d\b|read organization response|decode server response|organization response exceeds/i.test(error)) return "connection";
  if (/\b401\b|unauthorized|token.*expired|session expired|not signed in|登录.*(失效|过期)|请.*登录/i.test(error)) return "sign-in";
  if (/\b(403|404)\b|forbidden|permission denied|project not found|项目不存在|失去(?:项目)?成员权限|无权访问|无访问权限/i.test(error)) return "access";
  if (/error sending request|fetch|network|connect|unreachable|offline|timed?\s*out|timeout|dns|certificate|tls|ssl|服务不可用|\bHTTP 5\d\d\b/i.test(error)) return "connection";
  return undefined;
}
export interface ProjectDelivery {
  messageId?: string;
  id: string; title: string; version: number; status: "submitted" | "accepted" | "returned" | "published";
  submitterId: string; reviewerId?: string | null; reviewedBy?: string | null; submittedAt: number; reviewedAt?: number;
  reviewNote?: string; note?: string; documentId?: string; byteSize: number; publishedAt?: number;
}
export interface TaskDocument { id: string; title: string; version?: number }
export interface TeamTask {
  sourceText?: string;
  activeExecution?: {actorId: string; sessionId: string; expiresAt: number; runId?: string};
  chatFileInputs?: {messageId:string; revision:number; fileId:string; name:string; size:number; mime:string}[];
  assignmentSources?: { id: string; revision: number }[];
  assignmentId?: string; assignmentItemId?: string; creatorId?: string; reviewerId?: string;
  executor?: "human" | "echo"; collaboratorIds?: string[]; expertIds?: string[]; dueAt?: string;
  expectedOutputs?: string; dependencyIds?: string[]; sourceMessageIds?: string[]; inputResources?: TaskDocument[];
  delivery?: ProjectDelivery; deliveries?: ProjectDelivery[]; deliveryStatus?: ProjectDelivery["status"];
  publishedDocument?: TaskDocument; dependencyIssue?: string; executionBusy?: boolean;
  executionGrant?: { id: string; deviceId: string; expiresAt: number; revision: number };
  id: string; title: string; description: string; acceptance: string; assigneeId: string | null; assigneeName: string | null; status: TeamTaskStatus; revision: number; updatedAt: number; sourceMessageId?: string | null; reviewNote?: string }
export interface ProjectDecision { id: string; content: string; rationale: string; status: "proposed" | "active" | "superseded" | "retired"; sourceTaskId: string | null; sourceDocumentId: string | null; supersedesId: string | null; revision: number; sourceMessageId?: string | null; history?: {content: string; rationale: string; updatedAt: number; revision: number; status: string}[] }
export interface SharedAsset {
  ownerName?: string; canReindex?: boolean;
  storageStatus?: "saved"; indexStatus?: "pending" | "indexing" | "ready" | "partial" | "unavailable" | "failed";
  visualStatus?: "not_required" | "unavailable" | "unverified";
  chatSource?: {messageId:string;fileId:string;revision:number};
  id: string; familyId: string; title: string; version: number; status: string; failReason?: string; ftsStatus: string; byteSize: number; currentDocumentId: string | null; updatedAt: number }
export interface ProjectRun { executionExpired?: boolean; id: string; taskId: string; actorId: string; sessionId: string; status: "running" | "completed" | "failed" | "cancelled"; modelId: string | null; expertName: string | null; expertVersion: string | null; summary: string; updatedAt: number }
/** Returned only by the authorized project snapshot. Native execution pins
 * IDs and revisions, never a rendering-side copy in the personal project. */
export interface AutomaticProjectMemory {
  id: string; revision: number; status: "active"; sourceMessageId: string;
  kind: "constraint" | "experience"; topic: string; module: string | null; content: string;
}
export interface TeamProjectSnapshot extends TeamProject, ProjectWorkflowFeatures { automaticMemories?: AutomaticProjectMemory[]; comments?: {id: string; content: string; createdAt: number; actorName: string}[]; runs?: ProjectRun[]; members: ProjectMember[]; tasks: TeamTask[]; decisions: ProjectDecision[]; assets: SharedAsset[]; events: { id: string; kind: string; resourceId: string; createdAt: number; actorName: string }[] }
export interface ProjectCitation { id: string; title: string; quote: string; resourceId: string; kind: string; openUrl: string }
export interface ProjectAnswer { answer: string; verification: string; insufficient: boolean; projectRevision: number; updatedAt: number; gaps: string[]; citations: ProjectCitation[] }
export interface AutoExecutionGrant {
  id: string;
  deviceId: string;
  assertCurrent: () => void;
  recipient: QueueRecipient;
  verifyRecipient: () => Promise<void>;
}
export type StartTeamWork = (project: TeamProjectSnapshot, task: TeamTask, modelId: string, capability?: { background?: boolean; fullTaskDocuments?: boolean; executionDirectory?: string | null; autoGrant?: AutoExecutionGrant; expert?: AgentEntry; team?: TeamTemplate; modelOverride?: string; localProjectId?: string; options?: ProjectConversationOptions }) => Promise<string>;
export type OpenTeamExecution = (project: TeamProjectSnapshot, run: ProjectRun) => Promise<void>;
export type ProjectAction = "listChatFiles" | "promoteChatFile" | "reindexProjectAsset" | "planAssignments" | "createAssignments" | "updateTaskDependencies"
  | "grantExecution" | "revokeExecution" | "projectEvents"
  | "submitDelivery" | "reviewDelivery" | "publishDelivery" | "createComment" | "capabilities" | "memberCandidates" | "updateMember" | "list" | "create" | "snapshot" | "update" | "delete" | "addMember" | "removeMember" | "createTask" | "updateTask" | "claimTask" | "createDecision" | "updateDecision" | "ask" | "conversation" | "sendConversationMessage" | "searchConversationDocuments" | "setConversationExpert" | "removeConversationExpert" | "clearConversationExpertMemory" | "retryConversationReply" | "editConversationMessage" | "retractConversationMessage" | "conversationSettings" | "updateConversationSettings" | "readConversation";
export function teamProjectRequest<T>(action: ProjectAction, projectId?: string, body?: unknown, resourceId?: string, operation = captureTeamProjectOperation()): Promise<T> {
  operation.assertCurrent();
  return invoke<T>("org_project_request", { action, projectId: projectId ?? null, resourceId: resourceId ?? null, body: body ?? null, expectedGeneration: operation.expectedGeneration }).catch(error => { throw projectRequestFailure(error); });
}
/** Old services with the original project API remain usable, with fewer controls. */
export async function projectCollaborationCapabilities(operation = captureTeamProjectOperation()): Promise<ProjectCollaborationCapabilities> {
  try {
    const value = await teamProjectRequest<ProjectCollaborationCapabilities>("capabilities", undefined, undefined, undefined, operation);
    if (!value || !Number.isInteger(value.version) || value.version < 1) throw new Error("协作服务返回的功能版本不兼容，请联系管理员更新服务。");
    const capabilities = { version: value.version, memberSearch: value.memberSearch === true, memberRoles: value.memberRoles === true, idempotentCreate: value.idempotentCreate === true } as ProjectCollaborationCapabilities;
    for (const feature of ["automaticProjectMemory", "taskIdentity", "projectComments", "decisionRevisions", "projectDeletion", "projectConversation", "projectChatFiles", "projectTaskChatFiles", "projectChatFileList", "projectChatFilePromotion", "projectTaskReplyFiles", "projectEchoAnalysis", "projectEchoDocuments", "projectEchoMainOnly", "projectDocumentStates", "projectConversationSettings", "projectUnread", "assignmentBatches", "taskDependencies", "reviewDocuments", "executionLeases", "deliveryEvents"] as const) {
      if (value[feature] === true) capabilities[feature] = true;
    }
    if (value.documentPlanVersion === 1) capabilities.documentPlanVersion = 1;
    const revision = value.projectEchoRevision;
    if (revision !== undefined && Number.isSafeInteger(revision) && revision > 0) capabilities.projectEchoRevision = revision;
    return capabilities;
  }
  catch (error) {
    if (!/尚未提供项目协作|404|项目不存在|失去成员权限/.test(String(error))) throw error;
    const projects = await teamProjectRequest<TeamProject[]>("list", undefined, undefined, undefined, operation);
    if (!Array.isArray(projects)) throw new Error("共享项目列表格式不兼容，请更新组织服务。个人项目仍可正常使用。");
    return { version: 1, memberSearch: false, memberRoles: false, idempotentCreate: false };
  }
}
export const teamProjectUpload = (projectId: string, filePath: string, asset?: SharedAsset, operation = captureTeamProjectOperation(), discussion?: { sourceMessageId: string; clientRequestId: string }) => {
  operation.assertCurrent();
  return projectCollaborationCapabilities(operation).then(caps => {
    operation.assertCurrent();
    if (!caps.projectEchoMainOnly) throw new Error("请先升级组织服务，确认文件只由主模型处理后再上传。");
    const request = discussion
      ? { request: { projectId, filePath, ...discussion }, expectedGeneration: operation.expectedGeneration }
      : { projectId, filePath, familyId: asset?.familyId ?? null, expectedVersion: asset?.version ?? null, expectedGeneration: operation.expectedGeneration };
    return invoke<{ docId: string; familyId?: string; status: string }>(
      discussion ? "org_project_publish_discussion_output" : "org_project_upload", request);
  });
};
export const bindTeamProjectSession = (sessionId: string, projectId: string, taskId?: string, operation = captureTeamProjectOperation()) => {
  operation.assertCurrent();
  return invoke<void>("org_bind_project_session", { sessionId, projectId, taskId: taskId ?? null, expectedGeneration: operation.expectedGeneration });
};

export async function teamSubmitDelivery(projectId: string, taskId: string, filePath: string,
  body: { expectedRevision: number; clientRequestId: string; expectedFileRevision?: string; note?: string }, operation = captureTeamProjectOperation()) {
  operation.assertCurrent();
  const result = await invoke<{ delivery: ProjectDelivery; revision: number }>("org_project_submit_delivery", {
    request: { projectId, taskId, filePath, ...body }, expectedGeneration: operation.expectedGeneration,
  });
  operation.assertCurrent();
  return result;
}

export async function teamReadDelivery(projectId: string, taskId: string, deliveryId: string, operation = captureTeamProjectOperation()) {
  operation.assertCurrent();
  const data = await invoke<ArrayBuffer>("org_project_read_delivery", { projectId, taskId, deliveryId, expectedGeneration: operation.expectedGeneration });
  operation.assertCurrent();
  return new Uint8Array(data);
}

export async function teamSaveDelivery(projectId: string, taskId: string, deliveryId: string, title: string, operation = captureTeamProjectOperation()) {
  operation.assertCurrent();
  const path = await invoke<string | null>("org_project_save_delivery", { projectId, taskId, deliveryId, suggestedName: title, expectedGeneration: operation.expectedGeneration });
  operation.assertCurrent();
  return path;
}
