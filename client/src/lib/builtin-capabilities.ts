import catalog from "./builtin-capabilities.json";

export const capabilityGroups = {
  content: "表达与设计",
  research: "数据与研究",
  engineering: "研发与体验",
  business: "经营与运营",
  office: "协作与办公",
  learning: "学习与职业",
  other: "其他",
} as const;

export type CapabilityGroup = keyof typeof capabilityGroups;
type CatalogEntry = { group: CapabilityGroup; icon: number };
type ExpertEntry = CatalogEntry & { overview: string; specialties: string[]; examples: string[] };
type SkillEntry = CatalogEntry & { title: string; examples: string[]; internal?: boolean };

const experts: Partial<Record<string, ExpertEntry>> = catalog.experts as Record<string, ExpertEntry>;
const skills: Partial<Record<string, SkillEntry>> = catalog.skills as Record<string, SkillEntry>;
const assets = import.meta.glob<string>("../assets/organization/{expert-*.webp,skill-*.svg}", {
  eager: true,
  query: "?url",
  import: "default",
});

export const builtinExpert = (name: string) => Object.prototype.hasOwnProperty.call(experts, name) ? experts[name] : undefined;
export const builtinSkill = (name: string) => Object.prototype.hasOwnProperty.call(skills, name) ? skills[name] : undefined;
export const builtinExpertAvatar = (name: string) => {
  const expert = builtinExpert(name);
  return expert && assets[`../assets/organization/expert-${expert.icon}.webp`];
};
export const builtinSkillIcon = (name: string) => {
  const skill = builtinSkill(name);
  return skill && assets[`../assets/organization/skill-${skill.icon}.svg`];
};
