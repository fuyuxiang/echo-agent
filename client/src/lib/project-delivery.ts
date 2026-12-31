import type { ProjectWorkflowFeatures } from "./team-project-client";

/** A public project upload cannot stand in for a versioned, private review. */
export function requirePrivateProjectReview(snapshot: Pick<ProjectWorkflowFeatures, "reviewDocuments"> | null | undefined): void {
  if (snapshot?.reviewDocuments !== true) {
    throw new Error("当前组织服务尚未确认支持私密送审，成果不会公开。请升级服务并刷新项目后再试。");
  }
}
