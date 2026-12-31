import { invoke } from "@tauri-apps/api/core";
import { flushProjectPersistence } from "@/stores/projects-store";
import { canReadTaskDocuments, taskDocumentFormats } from "./task-document-reading";
import { canEditTeamProject, projectConnectionIssue, teamProjectRequest, type TeamProjectOperation, type TeamProjectSnapshot } from "./team-project-client";

export async function preflightProjectWorkspace(projectId: string, cwd: string | null): Promise<void> {
  await flushProjectPersistence();
  await invoke<void>("projects_preflight_workspace", { projectId, cwd })
    .catch(error => { throw new Error(String(error).replace(/^Error:\s*/, "")); });
}

// A manual click and an automatic grant can converge even across view remounts.
const starting = new Set<string>();
export async function startTeamExecutionOnce(account: string, projectId: string, taskId: string, start: () => Promise<string>) {
  const key = JSON.stringify([account, projectId, taskId]);
  if (starting.has(key)) throw new Error("任务正在启动，请稍候。");
  starting.add(key);
  try { return await start(); } finally { starting.delete(key); }
}

/** Never replay a turn on a lost receipt. Only leased sessions can be recovered. */
export class UnconfirmedExecution extends Error {}

export async function claimTeamExecution(
  projectId: string, taskId: string, actor: string | undefined,
  input: { expectedRevision: number; sessionId?: string; grantId?: string; deviceId?: string;
    chatFileInputs?: { messageId: string; fileId: string; revision: number }[] },
  identity: TeamProjectOperation,
  documents?: { sessionId: string; local: string[]; chat: string[]; full?: boolean },
  verifyRecipient?: () => Promise<void>,
) {
  if ((input.chatFileInputs?.length ?? 0) !== (documents?.chat.length ?? 0)
    || (documents && input.sessionId && input.sessionId !== documents.sessionId)) {
    throw new Error("任务群附件清单或会话不匹配。");
  }
  if (documents?.full && (input.grantId || !documents.chat.length ||
    !canReadTaskDocuments([...documents.local, ...documents.chat]))) {
    throw new Error(input.grantId ? "自动执行不能启用全文核对" : taskDocumentFormats);
  }
  // Local capability checks cannot create a remote lease. Keep errors out of
  // the ambiguous-claim recovery branch, including timeouts and account changes.
  if (documents && (documents.local.length || documents.chat.length)) {
    identity.assertCurrent();
    const names = [...documents.local.map(path => path.split(/[\\/]/).pop() ?? ""), ...documents.chat];
    await invoke<void>("org_preflight_task_documents", {
      sessionId: documents.sessionId, expectedGeneration: identity.expectedGeneration, names, full: documents.full === true,
    }).catch(error => { throw new Error(String(error)); });
    identity.assertCurrent();
  }
  if (verifyRecipient) {
    await verifyRecipient();
    identity.assertCurrent();
  }
  try {
    return await teamProjectRequest<TeamProjectSnapshot>("claimTask", projectId, input, taskId, identity);
  } catch (error) {
    const message = String(error);
    const unresolved = new UnconfirmedExecution(input.sessionId
      ? "接手结果未确认，已保留本机执行。请刷新项目核对后再继续。"
      : "接手结果未确认，请刷新项目核对负责人后重试。");
    try { identity.assertCurrent(); } catch { throw unresolved; }
    if (projectConnectionIssue(message) !== "connection" && !/网络|超时|断开|响应无效|连接(?:失败|中断)/.test(message)) throw error;
    if (!input.sessionId || !actor) throw unresolved;
    let snapshot: TeamProjectSnapshot;
    try {
      snapshot = await teamProjectRequest<TeamProjectSnapshot>("snapshot", projectId, undefined, undefined, identity);
      identity.assertCurrent();
    } catch { throw unresolved; }

    if (snapshot.id !== projectId || !canEditTeamProject(snapshot.role)) throw unresolved;
    const task = snapshot.tasks.find(row => row.id === taskId);
    const lease = task?.activeExecution;
    if (snapshot.runs?.some(run => run.taskId === taskId && run.sessionId === input.sessionId && run.actorId === actor)
      || lease?.sessionId === input.sessionId && lease.runId) {
      throw new UnconfirmedExecution("已有执行记录，请打开原会话核对进度。");
    }
    if (!task || !task.executionBusy || lease && (lease.sessionId !== input.sessionId || lease.actorId !== actor)) {
      throw new Error("未取得当前任务执行权，请刷新任务后重试。");
    }
    if (!lease || lease.expiresAt <= Date.now() || task.status !== "in_progress" || task.assigneeId !== actor
      || task.revision !== input.expectedRevision + 1 || task.dependencyIssue) throw unresolved;
    return snapshot;
  }
}
