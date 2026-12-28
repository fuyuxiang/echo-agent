import { InlineButton } from "@/components/Button";
import type { ProjectMeta, ProjectConversation } from "@/stores/projects-store";
import { canEditTeamProject } from "@/lib/team-project-client";
import { sharedProjectId } from "@/lib/project-sharing";
import { useProjectWorkspace } from "@/lib/use-project-workspace";

type Props = {
  project: ProjectMeta;
  sessionId: string;
  account?: string;
  onNew: () => void;
};

// Do not subscribe to a project on behalf of unrelated, unbound or legacy sessions.
export function ProjectSessionNotice({ project, sessionId, account, onNew }: Props) {
  const conversation = project.conversations.find(item => item.sessionId === sessionId);
  const memory = conversation?.executionMemory;
  if (!conversation || !memory?.decisions.length) return null;
  const origin = conversation.originShared;
  if (origin) {
    if (!account || origin.account !== account || memory.account !== account
      || origin.projectId !== memory.projectId || sharedProjectId(project, account) !== origin.projectId) return null;
  } else if (memory.account !== undefined || memory.projectId !== project.id) return null;
  return <VersionCheck memory={memory} project={project} onNew={onNew} />;
}

function VersionCheck({ project, memory, onNew }: Pick<Props, "project" | "onNew"> & {
  memory: NonNullable<ProjectConversation["executionMemory"]>;
}) {
  const { snapshot } = useProjectWorkspace(memory.account ? memory.projectId : undefined);
  if (memory.account && (!snapshot || snapshot.id !== memory.projectId || !canEditTeamProject(snapshot.role))) return null;
  const records = memory.account ? snapshot?.decisions : project.decisions;
  const changed = memory.decisions.some(ref => !records?.some(d => d.id === ref.id && d.status === "active"
    && ("revision" in d ? d.revision : d.updatedAt) === ref.revision));
  if (!changed) return null;
  return <div className="conversation-continuation-feedback" role="status">
    <span>这次任务引用的项目决定已变更或失效。继续对话不会自动套用新的要求。</span>
    <InlineButton type="button" onClick={onNew}>按新要求开始会话</InlineButton>
  </div>;
}
