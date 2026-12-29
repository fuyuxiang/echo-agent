import type { ProjectTab } from "@/stores/projects-store";

/** The visible project surface and its shared discussion, if any. */
export interface ProjectViewSelection {
  projectId: string;
  tab: ProjectTab;
  taskId?: string;
  visibleGroupId?: string;
}
