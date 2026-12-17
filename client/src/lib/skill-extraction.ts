import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface SkillExtractionSource {
  sessionId: string;
  promptId: string;
  request: string;
  result: string;
  correction?: string;
}

export interface ExtractedSkillDraft {
  title: string;
  description: string;
  instructions: string;
}

export function extractSkill(source: SkillExtractionSource, modelId?: string) {
  return invoke<ExtractedSkillDraft | null>("skills_extract", { source, modelId: modelId ?? null });
}

export function saveExtractedSkill(draft: ExtractedSkillDraft) {
  return invoke<string | null>("skills_save_extracted", { draft });
}

export function listenExtractedSkillSaved(callback: () => void) {
  return listen("skills://extracted-saved", callback);
}
