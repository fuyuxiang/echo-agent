import { useMemo } from "react";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { projectSharingAccount, projectVisibleToAccount, sharedProjectId } from "./project-sharing";
import type { SessionSummary } from "./types";

export function canOpenProjectSession(project: ProjectMeta | undefined, sessionId: string, account?: string, owner?: string) {
  if (owner !== undefined && owner !== account) return false;
  if (!project) return true;
  if (!projectVisibleToAccount(project, account)) return false;
  const origin = project.conversations.find(c => c.sessionId === sessionId)?.originShared
    ?? project.tasks.find(t => t.sessionId === sessionId)?.originShared;
  return !origin || (origin.account === account && sharedProjectId(project, account) === origin.projectId);
}

/** Include unloaded sessions (e.g. FTS hits), and native bindings that
 * outlive removing the project's local shortcut. */
export function useProjectSessionVisibility(sessions: readonly SessionSummary[]) {
  const projects = useProjectsStore(state => state.projects);
  const account = useOrgSessionStore(state => state.session?.loggedIn ? projectSharingAccount(state.session) : undefined);
  return useMemo(() => {
    const blocked = new Set<string>();
    const bound = new Set<string>();
    for (const session of sessions) {
      if (session.projectAccount === undefined) continue;
      bound.add(session.sessionId);
      if (session.projectAccount !== account) blocked.add(session.sessionId);
    }
    for (const project of projects) {
      const hidden = !projectVisibleToAccount(project, account);
      let sharedId: string | undefined;
      for (const item of [...project.conversations, ...project.tasks]) {
        if (!item.sessionId) continue;
        if (hidden) blocked.add(item.sessionId);
        if (!item.originShared) continue;
        bound.add(item.sessionId);
        if (!account || item.originShared.account !== account ||
          item.originShared.projectId !== (sharedId ??= sharedProjectId(project, account))) blocked.add(item.sessionId);
      }
    }
    return { blocked, bound };
  }, [projects, sessions, account]);
}
