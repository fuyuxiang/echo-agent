import { invoke } from "@tauri-apps/api/core";
import type { SessionSummary } from "@/lib/types";

export interface AssistantPreferences {
  name: string;
  nickname: string;
  style: "default" | "concise" | "detailed";
  instructions: string;
  configured: boolean;
  desktopReminders: boolean;
  weixinReminders: boolean;
  quietStart: string;
  quietEnd: string;
}

export const defaultAssistantPreferences: AssistantPreferences = {
  name: "", nickname: "", style: "default", instructions: "", configured: false,
  desktopReminders: true, weixinReminders: true, quietStart: "", quietEnd: "",
};

export interface AssistantSessionScope {
  localOnly: boolean;
  historyOnly: boolean;
  weixinConnected: boolean;
}

export const assistantPreferences = () => invoke<AssistantPreferences>("assistant_preferences");
export const assistantSavePreferences = async (preferences: AssistantPreferences) => {
  const saved = await invoke<AssistantPreferences>("assistant_save_preferences", { preferences });
  window.dispatchEvent(new CustomEvent("echo:assistant-preferences", { detail: saved }));
  return saved;
};
export const assistantOpen = (localOnly?: boolean) =>
  invoke<SessionSummary & AssistantSessionScope>("assistant_open", { localOnly });
export const assistantSessionScope = (sessionId: string) =>
  invoke<AssistantSessionScope | null>("assistant_session_scope", { sessionId });
export const assistantSendArtifact = (sessionId: string, path: string) => invoke<number>("assistant_send_artifact", { sessionId, path });
export const meetingSendWeixin = (meetingId: string) => invoke<number>("meeting_send_weixin", { meetingId });
