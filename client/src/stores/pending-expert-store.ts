/**
 * Pending-expert store — tracks an expert that has been "summoned" from the
 * local experts page but whose conversation hasn't started yet (user hasn't hit send).
 *
 * Mirrors EchoAgent's `pendingExpertActivation` / `setPendingExpert` pattern:
 * summon → set pending → navigate home → composer shows badge + pre-fills
 * quickPrompt → user sends → session created with hidden persona → cleared.
 */
import { create } from "zustand";

export interface PendingExpert {
  /** Display name (profession/title). */
  name: string;
  /** Full system prompt body (from agents/*.md, frontmatter stripped). */
  prompt: string;
  /** Short description (fallback / display). */
  description: string;
  /** Default init prompt to pre-fill in the composer. */
  quickPrompt?: string;
  /** Exact selected file/version, revalidated before creating a task. */
  definitionPath?: string;
  definitionRaw?: string;
  /** Expert id for persistence. */
  expertId: string;
  /** Source of the local expert definition. */
  source: string;
  /** Avatar preset or path (for the composer badge). */
  avatarLocal?: string;
}

interface PendingExpertState {
  /** The pending expert, or null if none selected. */
  expert: PendingExpert | null;
  /** Set the pending expert (called after "召唤" in the detail modal). */
  set: (expert: PendingExpert) => void;
  /** Consume the selected example only while the initiating expert is current. */
  takeQuickPrompt: (expert: PendingExpert) => string | undefined;
  /** Clear the pending expert (called after send or manual dismiss). */
  clear: () => void;
}

export const usePendingExpertStore = create<PendingExpertState>((set, get) => ({
  expert: null,
  // Scope (user/project) describes discovery, not the native source contract.
  set: (expert) => set({ expert: { ...expert, source: "local" } }),
  takeQuickPrompt: (expert) => {
    if (get().expert !== expert || !expert.quickPrompt) return undefined;
    set({ expert: { ...expert, quickPrompt: undefined } });
    return expert.quickPrompt;
  },
  clear: () => set({ expert: null }),
}));
