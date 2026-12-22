import type { ProjectTab } from "@/stores/projects-store";
import type { PermissionMode } from "@/lib/agent-client";

export interface ProjectConversationOptions {
  taskId?: string;
  /** Private execution in an organization project. No shared task or run. */
  teamContext?: { projectId: string; account: string };
  decisionRef?: { id: string; revision: string | number };
  /** The directory shown at submission, or null to allocate an independent directory. */
  cwd: string | null;
  /** Explicit choice for this task, if the draft overrides the default. */
  requestedPermissionMode?: PermissionMode;
  expectedPermissionMode: PermissionMode;
  prepareAttachments?: () => Promise<string[]>;
  sourceTab?: ProjectTab;
}

export function projectSessionTitle(sessionTitle?: string, projectTitle?: string): string {
  const title = sessionTitle?.trim();
  return title && title !== "未命名会话" ? title : projectTitle?.trim() || "未命名会话";
}

export type StartProjectConversation = (
  projectId: string,
  message: string,
  modelId: string,
  options: ProjectConversationOptions,
) => Promise<string | undefined>;
