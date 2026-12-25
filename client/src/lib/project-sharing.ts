import { useCallback, useEffect, useSyncExternalStore } from "react";
import { create } from "zustand";
import type { OrgSession } from "./org-client";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { captureTeamProjectOperation, projectCollaborationError, projectConnectionIssue, teamProjectRequest, type ProjectReadState, type TeamProject } from "./team-project-client";

/** Matches the legacy publication key so existing shared projects are never recreated. */
export function projectSharingAccount(session: OrgSession | null): string {
  return session?.accountId ?? JSON.stringify([session?.serverUrl, session?.user?.id ?? session?.bootstrap?.user.id]);
}
export const publicationKey = (projectId: string, account: string) => `echoagent.team-publication.v1:${account}:${projectId}`;
export function projectPublicationLinks(projectId: string, account: string, sharedId?: string): { tasks: Record<string, string>; assets: Record<string, string> } {
  try {
    const value = JSON.parse(localStorage.getItem(publicationKey(projectId, account)) ?? "null");
    if (!sharedId || value?.projectId !== sharedId) return { tasks: {}, assets: {} };
    const strings = (map: unknown): Record<string, string> => map && typeof map === "object" && !Array.isArray(map) ? Object.fromEntries(Object.entries(map).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
    return { tasks: strings(value.createdTasks), assets: strings(value.createdAssets) };
  } catch { return { tasks: {}, assets: {} }; }
}
/** An organization mirror never becomes another account’s local project.
 * A local project shared later is still owned by its local creator. */
export function projectVisibleToAccount(project: ProjectMeta, account?: string) {
  return !project.originShared || project.originShared.account === account;
}

export function sharedProjectId(project: ProjectMeta, account: string): string | undefined {
  const linked = project.sharedProjects?.[account];
  const deleted = project.deletedSharedProjects?.[account];
  if (linked && linked !== deleted) return linked;
  if (deleted) return undefined;
  try { const value = JSON.parse(localStorage.getItem(publicationKey(project.id, account)) ?? "null"); return typeof value?.projectId === "string" ? value.projectId : undefined; }
  catch { return undefined; }
}
export function notifyProjectSharing() { window.dispatchEvent(new Event("echo:project-sharing-changed")); }
const subscribe = (listener: () => void) => {
  window.addEventListener("echo:project-sharing-changed", listener);
  window.addEventListener("storage", listener);
  return () => { window.removeEventListener("echo:project-sharing-changed", listener); window.removeEventListener("storage", listener); };
};
export function useSharedProjectId(project: ProjectMeta): string | undefined {
  const session = useOrgSessionStore(state => state.session);
  const account = projectSharingAccount(session);
  return useSyncExternalStore(subscribe, () => session?.loggedIn ? sharedProjectId(project, account) : undefined);
}

interface SharedCatalogState { boundary: number; projects: TeamProject[]; deletedIds: ReadonlySet<string>; error: string; loading: boolean }
const emptyCatalog = (boundary: number, loading: boolean): SharedCatalogState => ({ boundary, projects: [], deletedIds: new Set(), error: "", loading });
const useCatalogState = create<SharedCatalogState>(() => emptyCatalog(-1, false));
let requestRevision = 0;
let catalogRequest: { boundary: number; promise: Promise<void> } | undefined;
let catalogSubscribers = 0;
let stopCatalogRefresh: (() => void) | undefined;

export function updateSharedProjectReadState(boundary: number, id: string, receipt: ProjectReadState) {
  const state = useCatalogState.getState();
  if (state.boundary !== boundary || useOrgSessionStore.getState().boundaryRevision !== boundary) return;
  useCatalogState.setState({ projects: state.projects.map(project => project.id === id
    && receipt.lastReadSequence >= (project.lastReadSequence ?? 0) && receipt.latestSequence >= (project.latestSequence ?? 0)
    ? { ...project, ...receipt } : project) });
  // An older list request may have taken its snapshot before the receipt committed.
  if (catalogRequest?.boundary === boundary) {
    ++requestRevision;
    catalogRequest = undefined;
  }
  void reloadSharedProjectCatalog(boundary, false);
}

/** Apply a confirmed deletion only to the affected account's link. */
export function recordSharedProjectDeletion(boundary: number, account: string, id: string): boolean {
  if (useOrgSessionStore.getState().boundaryRevision === boundary) {
    useCatalogState.setState(previous => {
      const state = previous.boundary === boundary ? previous : emptyCatalog(boundary, false);
      if (state.deletedIds.has(id)) return state;
      return { ...state, projects: state.projects.filter(project => project.id !== id), deletedIds: new Set([...state.deletedIds, id]) };
    });
  }
  const store = useProjectsStore.getState();
  const localIds = new Set(store.projects.filter(project => sharedProjectId(project, account) === id).map(project => project.id));
  store.detachDeletedSharedProject(localIds, account, id);
  for (const localId of localIds) {
    try { localStorage.removeItem(publicationKey(localId, account)); } catch { /* The saved deletion also suppresses legacy recovery. */ }
  }
  return localIds.size > 0;
}

// Keep the last visible catalog across page navigation, but discard it at logout or an authorization change.
useOrgSessionStore.subscribe((state, previous) => {
  if (state.boundaryRevision === previous.boundaryRevision && state.session?.loggedIn === previous.session?.loggedIn) return;
  ++requestRevision;
  catalogRequest = undefined;
  useCatalogState.setState(emptyCatalog(state.boundaryRevision, state.session?.loggedIn === true));
});

function reloadSharedProjectCatalog(boundary: number, showLoading: boolean) {
  const org = useOrgSessionStore.getState();
  if (!org.session?.loggedIn || org.boundaryRevision !== boundary) return Promise.resolve();
  if (catalogRequest?.boundary === boundary) return catalogRequest.promise;
  const promise = (async () => {
    const revision = ++requestRevision;
    const identity = captureTeamProjectOperation();
    if (showLoading) useCatalogState.setState(previous => previous.boundary === boundary ? { loading: true } : emptyCatalog(boundary, true));
    try {
      const projects = await teamProjectRequest<TeamProject[]>("list", undefined, undefined, undefined, identity);
      identity.assertCurrent();
      if (!Array.isArray(projects)) throw new Error("共享项目列表格式不兼容，请联系管理员更新组织服务。个人项目仍可正常使用。");
      if (revision === requestRevision) useCatalogState.setState(state => ({
        projects: projects.filter(project => !state.deletedIds.has(project.id)), error: "", loading: false,
      }));
    } catch (error) {
      if (revision === requestRevision && useOrgSessionStore.getState().boundaryRevision === boundary) {
        const message = projectCollaborationError(error);
        useCatalogState.setState(previous => ({
          projects: projectConnectionIssue(message) === "connection" ? previous.projects.map(project => ({ ...project, unreadCount: undefined })) : [],
          error: message,
          loading: false,
        }));
      }
    }
  })().finally(() => { if (catalogRequest?.promise === promise) catalogRequest = undefined; });
  catalogRequest = { boundary, promise };
  return promise;
}

/** Shared metadata is memory-only and disappears immediately at an account boundary. */
export function useSharedProjectSummary(projectId?: string) {
  const boundary = useOrgSessionStore(state => state.boundaryRevision);
  return useCatalogState(state => projectId && state.boundary === boundary
    ? state.projects.find(project => project.id === projectId)
    : undefined);
}

export function useSharedProjectCatalog() {
  const session = useOrgSessionStore(state => state.session), boundary = useOrgSessionStore(state => state.boundaryRevision);
  const enabled = session?.loggedIn === true;
  const catalog = useCatalogState();
  const reload = useCallback(() => reloadSharedProjectCatalog(boundary, true), [boundary]);
  useEffect(() => {
    if (!enabled) return;
    void reload();
    if (catalogSubscribers++ === 0) {
      const refresh = () => {
        if (!document.hidden) void reloadSharedProjectCatalog(useOrgSessionStore.getState().boundaryRevision, false);
      };
      const timer = window.setInterval(refresh, 8_000);
      window.addEventListener("focus", refresh);
      document.addEventListener("visibilitychange", refresh);
      window.addEventListener("echo:project-sharing-changed", refresh);
      stopCatalogRefresh = () => {
        window.clearInterval(timer);
        window.removeEventListener("focus", refresh);
        document.removeEventListener("visibilitychange", refresh);
        window.removeEventListener("echo:project-sharing-changed", refresh);
      };
    }
    return () => { if (--catalogSubscribers === 0) stopCatalogRefresh?.(); };
  }, [enabled, reload]);
  return { ...(catalog.boundary === boundary && enabled ? catalog : emptyCatalog(boundary, enabled)), reload, enabled, account: projectSharingAccount(session) };
}
