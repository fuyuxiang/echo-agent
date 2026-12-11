import { Layers3, Plug, Terminal } from "lucide-react";
import { PuzzlePieceIcon } from "@/foundation/components/Icon/icons";
import { builtinSkillIcon } from "@/lib/builtin-capabilities";
import type { SkillInfo } from "@/lib/types";
import { ResourceIcon } from "../../ResourceList";
import { isWorkflowSkill } from "./skill-actions";

export function SkillArtwork({ skill, workflow = isWorkflowSkill(skill) }: { skill: SkillInfo; workflow?: boolean }) {
  const manifest = skill.capability?.manifest;
  const Icon = workflow ? Layers3 : manifest?.runtime ? Terminal
    : manifest?.requirements.connectors.length ? Plug : PuzzlePieceIcon;
  const image = skill.desktopBuiltin ? builtinSkillIcon(skill.name) : undefined;
  return <ResourceIcon className={image ? "capability-catalog-skill-icon" : ""}>
    {image ? <img src={image} alt="" width={48} height={48} loading="lazy" /> : <Icon size={18} aria-hidden="true" />}
  </ResourceIcon>;
}
