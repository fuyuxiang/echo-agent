import type { ProjectTab } from "@/stores/projects-store";

/** The visible project surface, used only to present navigation selection. */
export interface ProjectViewSelection {
  projectId: string;
  tab: ProjectTab;
  taskId?: string;
}
