import { useCallback, useEffect, useRef, useState } from "react";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { projectSharingAccount, recordSharedProjectDeletion } from "./project-sharing";
import { captureTeamProjectOperation, projectCollaborationError, projectConnectionIssue, teamProjectRequest, type ProjectAction, type TeamProjectSnapshot } from "./team-project-client";

export interface CheckedProjectSnapshot {
  boundary: number;
  snapshot: TeamProjectSnapshot;
}

export async function loadTeamProjectSnapshot(projectId: string, operation = captureTeamProjectOperation()): Promise<TeamProjectSnapshot> {
  const snapshot = await teamProjectRequest<TeamProjectSnapshot>("snapshot", projectId, undefined, undefined, operation);
  operation.assertCurrent();
  if (snapshot?.id !== projectId || !Array.isArray(snapshot.tasks) || !Array.isArray(snapshot.assets) || !Array.isArray(snapshot.members)) {
    throw new Error("项目数据格式不兼容，请更新组织服务");
  }
  return snapshot;
}

interface WorkspaceState {
  key: string;
  snapshot: TeamProjectSnapshot | null;
  loading: boolean;
  error: string;
}

// Several views of one task can be mounted together. They must share both
// the active read and its revocation fence, including the event stream.
const workspaces = new Map<string, ReturnType<typeof createWorkspace>>();

function createWorkspace(key: string, projectId: string, boundary: number, initial: TeamProjectSnapshot | null) {
  let state: WorkspaceState = {key, snapshot:initial, loading:!initial, error:""};
  const listeners = new Set<(next: WorkspaceState) => void>();
  let generation = 0;
  let pending: {again: boolean; request: Promise<void>} | undefined;
  let timer: number | undefined;
  let eventTimer: number | undefined;
  let cursor = 0;
  let polling = false;
  const active = () => listeners.size > 0 && useOrgSessionStore.getState().boundaryRevision === boundary
    && useOrgSessionStore.getState().session?.loggedIn;
  function scheduleEvents(delay: number) {
    if (!active() || !state.snapshot?.deliveryEvents || polling || eventTimer !== undefined) return;
    eventTimer = window.setTimeout(pollEvents, delay);
  }
  function publish(next: WorkspaceState) {
    state = next;
    listeners.forEach(listener => listener(next));
    if (state.snapshot?.deliveryEvents) scheduleEvents(3000);
    else {
      window.clearTimeout(eventTimer);
      eventTimer = undefined;
      cursor = 0;
    }
  }
  function revoke(error: unknown) {
    const issue = projectConnectionIssue(error);
    if (issue !== "access" && issue !== "deleted" && issue !== "sign-in") return false;
    if (!active()) return true;
    generation++;
    pending = undefined;
    publish({key, snapshot:null, loading:false, error:projectCollaborationError(error)});
    if (issue === "deleted") recordSharedProjectDeletion(boundary,
      projectSharingAccount(useOrgSessionStore.getState().session), projectId);
    return true;
  }
  function refresh(trailing = true): Promise<void> {
    if (!active()) return Promise.resolve();
    if (pending) {
      if (trailing) pending.again = true;
      return pending.request;
    }
    const entry = {again:false, request:Promise.resolve()};
    pending = entry;
    const valid = () => pending === entry && active();
    entry.request = (async () => {
      try {
        do {
          entry.again = false;
          try {
            const snapshot = await loadTeamProjectSnapshot(projectId);
            if (!valid()) return;
            publish({ key, snapshot, loading:false, error:"" });
          } catch (error) {
            if (!valid() || revoke(error)) return;
            publish({ key, snapshot:null, loading:false, error:projectCollaborationError(error) });
          }
        } while (entry.again && valid());
      } finally {
        if (pending === entry) pending = undefined;
      }
    })();
    publish({...state, loading:true, error:""});
    return entry.request;
  }
  async function pollEvents() {
    eventTimer = undefined;
    if (!active() || !state.snapshot?.deliveryEvents) return;
    const epoch = generation;
    polling = true;
    let more = false;
    try {
      if (document.visibilityState === "hidden" || !navigator.onLine) return;
      const identity = captureTeamProjectOperation();
      const delta = await teamProjectRequest<{ cursor: number; projectRevision: number; hasMore: boolean }>(
        "projectEvents", projectId, { after: cursor }, undefined, identity);
      identity.assertCurrent();
      if (!active() || generation !== epoch || !Number.isSafeInteger(delta.cursor)) return;
      cursor = delta.cursor;
      more = delta.hasMore && cursor > 0;
      if (!more && delta.projectRevision !== state.snapshot?.revision) await refresh();
    } catch (error) {
      if (generation === epoch) revoke(error);
    } finally {
      polling = false;
      scheduleEvents(more ? 300 : 4000);
    }
  }
  function focus() {
    if (document.visibilityState !== "hidden") void refresh();
  }
  function subscribe(listener: (value:WorkspaceState) => void) {
    listeners.add(listener);
    listener(state);
    if (listeners.size === 1) {
      if (!initial) void refresh(false);
      else scheduleEvents(3000);
      timer = window.setInterval(() => { if (!pending) focus(); }, 15000);
      window.addEventListener("focus",focus);
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      generation++;
      pending = undefined;
      window.clearInterval(timer);
      window.clearTimeout(eventTimer);
      window.removeEventListener("focus",focus);
      workspaces.delete(key);
    };
  }
  async function mutate<T>(action: ProjectAction, body?: unknown, resourceId?: string): Promise<T> {
    const identity = captureTeamProjectOperation();
    const epoch = generation;
    try {
      const value = await teamProjectRequest<T>(action, projectId, body, resourceId, identity);
      identity.assertCurrent();
      if (active() && generation === epoch) void refresh();
      return value;
    } catch (error) {
      if (generation === epoch) revoke(error);
      throw error;
    }
  }
  return {key, subscribe, refresh, mutate};
}

/** Shared state is never persisted in the local project or carried across accounts. */
export function useProjectWorkspace(projectId?: string, checked?: CheckedProjectSnapshot) {
  const boundary = useOrgSessionStore(s => s.boundaryRevision);
  const loggedIn = useOrgSessionStore(s => s.session?.loggedIn);
  const hydrated = useOrgSessionStore(s => s.hydrated);
  const key = `${boundary}:${projectId ?? ""}`;
  const initial = loggedIn && checked?.boundary === boundary && checked.snapshot.id === projectId ? checked.snapshot : null;
  const awaiting = Boolean(projectId && (loggedIn || !hydrated));
  const [state, setState] = useState<WorkspaceState>({key,snapshot:initial,loading:awaiting && !initial,error:""});
  const attached = useRef<ReturnType<typeof createWorkspace>>();
  const current = useRef(key);
  current.current = key;
  const seed = useRef(initial);
  seed.current = initial;
  useEffect(() => {
    if (!projectId || !loggedIn) return;
    const workspace = workspaces.get(key) ?? createWorkspace(key,projectId,boundary,seed.current);
    workspaces.set(key,workspace);
    attached.current = workspace;
    const unsubscribe = workspace.subscribe(setState);
    return () => { attached.current = undefined; unsubscribe(); };
  }, [key,projectId,loggedIn,boundary]);
  const refresh = useCallback(() => {
    if (current.current !== key || attached.current?.key !== key) return Promise.resolve();
    return attached.current.refresh();
  }, [key]);
  const mutate = async <T,>(action: ProjectAction, body?: unknown, resourceId?: string): Promise<T> => {
    if (!projectId) throw new Error("项目尚未开启协作");
    const workspace = attached.current;
    if (current.current !== key || workspace?.key !== key || useOrgSessionStore.getState().boundaryRevision !== boundary) {
      throw new Error("组织身份已变化，请重新打开项目");
    }
    const value = await workspace.mutate<T>(action,body,resourceId);
    if (current.current !== key || attached.current !== workspace) throw new Error("项目已切换，请重新打开");
    return value;
  };
  return { ...(state.key === key && loggedIn ? state : { snapshot:null, loading:awaiting, error:"" }), refresh, mutate };
}
export type ProjectWorkspace = ReturnType<typeof useProjectWorkspace>;
