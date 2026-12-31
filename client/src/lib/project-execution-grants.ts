import { useEffect, useRef } from "react";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { useProjectsStore } from "@/stores/projects-store";
import { executionRecipientStatus } from "./agent-client";
import { projectSharingAccount, sharedProjectId } from "./project-sharing";
import { prepareTaskInputs, taskChatFileRefs } from "./project-task-inputs";
import { projectTaskRows, taskIsWaiting } from "./project-tasks";
import { captureTeamProjectOperation, canEditTeamProject, teamProjectRequest, type StartTeamWork, type TeamTask } from "./team-project-client";
import { loadTeamProjectSnapshot } from "./use-project-workspace";

// Only the local opt-in survives restart. A grant observed in a snapshot alone can
// never initiate a turn. The authenticated /claim transaction arbitrates devices.
type Grant = NonNullable<TeamTask["executionGrant"]>;
type Approval = Grant & { projectId: string; localId: string; taskId: string; model: string; account: string; user: string; failed?: boolean; recipientProof?: string; recipientChanged?: boolean; chatFileInputs?: ReturnType<typeof taskChatFileRefs> };
const changedRecipient = "模型连接已变化或无法核实，请取消原授权后重新核对接收方。";
const storage = "echo.project.execution.v1:";
const wake = "echo:execution-grants";
const running = new Set<string>();
function read(id: string): Approval | undefined {
  try {
    const item = JSON.parse(localStorage.getItem(storage + id) ?? "null");
    if (item?.id === id && item.expiresAt > Date.now()) return item;
    if (item) localStorage.removeItem(storage + id);
  } catch { /* An unreadable record is never authorization. */ }
}
export function localApproval(id: string) {
  const item = read(id);
  if (item?.account === projectSharingAccount(useOrgSessionStore.getState().session)) return item;
}
function update(id: string, value?: Approval) {
  if (value) localStorage.setItem(storage + id, JSON.stringify(value));
  else localStorage.removeItem(storage + id);
  window.dispatchEvent(new Event(wake));
}

export async function authorizeExecution(projectId: string, localId: string, task: TeamTask, model: string) {
  const identity = captureTeamProjectOperation();
  const session = useOrgSessionStore.getState().session;
  const account = projectSharingAccount(session);
  const user = session?.user?.id;
  if (!model || !user || user !== task.assigneeId || task.executor !== "echo" || task.status !== "pending")
    throw new Error("请核对任务负责人、状态和执行模型");
  const id = crypto.randomUUID(), deviceId = crypto.randomUUID();
  const chatFileInputs = taskChatFileRefs(task);
  const status = await executionRecipientStatus(id, model);
  identity.assertCurrent();
  if (!status.ready || !status.queueAuthority || !status.executionRecipient)
    throw new Error("无法核实模型连接，请刷新模型后重新授权");
  const grant = await teamProjectRequest<Grant>("grantExecution", projectId, {
    clientRequestId: id, deviceId, expectedRevision: task.revision,
    ...(chatFileInputs && {chatFileInputs}),
  }, task.id, identity);
  identity.assertCurrent();
  if (grant?.id !== id || grant.deviceId !== deviceId || grant.revision !== task.revision || !(grant.expiresAt > Date.now()))
    throw new Error("无法核对授权，请刷新后检查");
  try {
    update(id, { ...grant, projectId, localId, taskId: task.id, account, model, user,
      recipientProof: status.executionRecipient, chatFileInputs });
  } catch {
    await teamProjectRequest("revokeExecution", projectId, { grantId: id }, task.id, identity);
    throw new Error("本机无法保存执行授权，请改用手动启动");
  }
}
export async function revokeExecution(projectId: string, taskId: string, grantId: string) {
  if (localApproval(grantId)) update(grantId);
  await teamProjectRequest("revokeExecution", projectId, { grantId }, taskId);
}

export async function processExecutionGrant(id: string, start: StartTeamWork, active = () => true) {
  const approval = localApproval(id);
  if (!approval || approval.failed || running.has(id)) return;
  const { projectId, localId, account, taskId, deviceId, model, user } = approval;
  const identity = captureTeamProjectOperation();
  function current() {
    identity.assertCurrent();
    const project = useProjectsStore.getState().projects.find(p => p.id === localId);
    if (!active() || !project || sharedProjectId(project, account) !== projectId ||
      useOrgSessionStore.getState().session?.user?.id !== user ||
      JSON.stringify(localApproval(id)) !== JSON.stringify(approval))
      throw new Error("项目、账户或执行授权已变化");
    return project;
  }
  running.add(id);
  let attempted = false;
  let recipientChanged = false;
  try {
    current();
    const snapshot = await loadTeamProjectSnapshot(projectId, identity);
    const project = current();
    const task = snapshot.tasks.find(t => t.id === taskId);
    const grant = task?.executionGrant;
    if (!snapshot.executionLeases || !snapshot.reviewDocuments || !canEditTeamProject(snapshot.role) ||
      !task || task.assigneeId !== user || task.executor !== "echo" || task.status !== "pending" ||
      (approval.chatFileInputs && snapshot.projectTaskChatFiles !== true) ||
      JSON.stringify(approval.chatFileInputs) !== JSON.stringify(taskChatFileRefs(task)) ||
      grant?.id !== id || grant.deviceId !== deviceId || grant.expiresAt <= Date.now() ||
      grant.revision !== task.revision || grant.revision !== approval.revision) {
      update(id);
      return;
    }
    const row = projectTaskRows(project, snapshot, account, {}, user).find(r => r.remoteId === task.id);
    if (!row || task.executionBusy || taskIsWaiting(row)) return;
    // A renderer restart changes queueAuthority. Reacquire it only after
    // matching the approved connection and the exact account and task.
    const status = await executionRecipientStatus(id, model);
    current();
    if (!status.ready) return;
    if (!approval.recipientProof || approval.recipientProof !== status.executionRecipient || !status.queueAuthority) {
      recipientChanged = true;
      throw new Error(changedRecipient);
    }
    const recipient = { modelId: model, authority: status.queueAuthority, boundary: useOrgSessionStore.getState().boundaryRevision };
    const verifyRecipient = async () => {
      current();
      const latest = await executionRecipientStatus(id, model);
      current();
      if (!latest.ready || latest.executionRecipient !== approval.recipientProof || latest.queueAuthority !== recipient.authority) {
        recipientChanged = true;
        throw new Error(changedRecipient);
      }
    };
    attempted = true;
    await start(snapshot, task, model, {
      localProjectId: localId, autoGrant: { id, deviceId, assertCurrent: current, recipient, verifyRecipient },
      options: {
        cwd: null, expectedPermissionMode: "ask", requestedPermissionMode: "ask",
        prepareAttachments: () => prepareTaskInputs(row, localId, account, projectId, user, current),
      },
    });
    update(id);
  } catch (error) {
    // Fail closed on an ambiguous start. Reconnecting may retry a read, never a turn.
    if (attempted || recipientChanged) {
      if (read(id)?.deviceId === deviceId) update(id, { ...approval, failed: true, recipientChanged });
      throw error;
    }
  } finally {
    running.delete(id);
  }
}

// One application-level queue, independent of project tabs, suspended when
// signed out or offline. No polling when the current account has no approvals.
export function useExecutionGrants(start: StartTeamWork, failure: (error: unknown) => void) {
  const actions = useRef({ start, failure });
  actions.current = { start, failure };
  useEffect(() => {
    let stopped = false, busy = false, requested = false;
    let timer: number | undefined;
    const schedule = (delay = 250) => {
      if (stopped) return;
      if (busy) { requested = true; return; }
      clearTimeout(timer);
      timer = window.setTimeout(tick, delay);
    };
    const tick = async () => {
      if (stopped || !navigator.onLine || !useOrgSessionStore.getState().session?.loggedIn) return;
      busy = true;
      let pending = false;
      try {
        const keys = Object.keys(localStorage).filter(key => key.startsWith(storage));
        for (const key of keys) {
          const id = key.slice(storage.length);
          const item = localApproval(id);
          if (!item || item.failed || stopped) continue;
          pending = true;
          const boundary = useOrgSessionStore.getState().boundaryRevision;
          try { await processExecutionGrant(id, actions.current.start, () => !stopped); }
          catch (e) { if (!stopped && boundary === useOrgSessionStore.getState().boundaryRevision) actions.current.failure(e); }
        }
      } catch { /* Storage unavailable. No local execution can be authorized. */ }
      finally {
        busy = false;
        if (requested || pending) schedule(requested ? 250 : 10000);
        requested = false;
      }
    };
    const resume = () => schedule();
    const unsubscribe = useOrgSessionStore.subscribe((a, b) => {
      if (a.boundaryRevision !== b.boundaryRevision || a.session?.loggedIn !== b.session?.loggedIn) resume();
    });
    window.addEventListener("online", resume);
    window.addEventListener(wake, resume);
    resume();
    return () => {
      stopped = true; unsubscribe(); clearTimeout(timer);
      window.removeEventListener("online", resume);
      window.removeEventListener(wake, resume);
    };
  }, []);
}
