import { skillsToggle } from "@/lib/agent-client";
import { orgSetSkillPreference } from "@/lib/org-client";
import type { SkillInfo } from "@/lib/types";

export function isOrganizationSkill(skill: SkillInfo) {
  return skill.orgManaged || skill.scope === "server";
}

export function isWorkflowSkill(skill: SkillInfo) {
  return skill.name.startsWith("echo-workflow-") && !!skill.path?.split(/[\\/]/).includes("workflow-library");
}

export function skillSourceLabel(skill: SkillInfo): string {
  if (isOrganizationSkill(skill)) {
    if (skill.orgScopeKind === "personal") return "个人云 Skill";
    if (skill.orgScopeKind === "team") return "团队共享";
    if (skill.orgScopeKind === "org") return "全组织共享";
    return "服务器同步";
  }
  if (skill.managed) return "本地用户";
  const labels: Record<string, string> = {
    local: "当前项目",
    repo: "代码仓库",
    user: "本地用户",
    bundled: "内置技能",
    plugin: "插件技能",
  };
  return skill.scope ? labels[skill.scope] ?? skill.scope : "本地来源";
}

export function skillCatalogKey(skill: SkillInfo) {
  return JSON.stringify([skill.scope, skill.name, skill.path, skill.orgSkillId]);
}

export async function updateSkillPreference(skill: SkillInfo, enabled: boolean, cwd?: string) {
  if (skill.orgMandatory) return;
  if (isOrganizationSkill(skill) && skill.orgSkillId) {
    await orgSetSkillPreference(skill.orgSkillId, enabled);
  } else {
    await skillsToggle(skill.qualifiedName ?? skill.name, enabled, cwd);
  }
}
