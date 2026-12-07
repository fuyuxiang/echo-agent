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

export interface AssistantActivity {
  title: string;
  status: string;
  sessionId?: string;
  at: string;
}

export interface AssistantFile {
  id: string;
  name: string;
  path: string;
  size: number;
}

export interface AssistantAction {
  id: string;
  title: string;
  detail: string;
  status?: "pending" | "ready" | "running" | "unknown";
  target?: string | null;
}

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
export const assistantActivity = () => invoke<AssistantActivity[]>("assistant_activity");
export const assistantFiles = (sessionId: string) =>
  invoke<AssistantFile[]>("assistant_files", { sessionId });
export const assistantSendArtifact = (sessionId: string, path: string) => invoke<number>("assistant_send_artifact", { sessionId, path });
export const assistantOpenFile = (path: string) => invoke<void>("open_path", { path });
export const assistantSendFile = (sessionId: string, fileId: string, parts = false) =>
  invoke<number>("assistant_send_file", { sessionId, fileId, parts });
export const assistantRestoreParts = (sessionId: string) => invoke<string>("assistant_restore_parts", { sessionId });
export const assistantPickAndSend = () => invoke<string>("assistant_pick_and_send");
export const meetingSendWeixin = (meetingId: string) => invoke<number>("meeting_send_weixin", { meetingId });
export const assistantActions = (sessionId: string) =>
  invoke<AssistantAction[]>("assistant_actions", { sessionId });
export const assistantResolveAction = (sessionId: string, id: string, approve: boolean) =>
  invoke<string>("assistant_resolve_action", { sessionId, id, approve });
