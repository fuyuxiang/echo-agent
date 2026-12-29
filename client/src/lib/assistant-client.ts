import { invoke } from "@tauri-apps/api/core";
import type { SessionSummary } from "@/lib/types";

export interface AssistantPreferences {
  name: string;
  nickname: string;
  style: "default" | "concise" | "detailed";
  instructions: string;
  proactive: "on" | "followed" | "off";
}

export const defaultAssistantPreferences: AssistantPreferences = {
  name: "", nickname: "", style: "default", instructions: "", proactive: "on",
};

export interface AssistantSessionScope {
  historyOnly: boolean;
  weixinConnected: boolean;
}

export const assistantPreferences = () => invoke<AssistantPreferences>("assistant_preferences");
export const saveAssistantPreferences = (preferences: AssistantPreferences, expected: AssistantPreferences) =>
  invoke<AssistantPreferences>("assistant_save_preferences", { preferences, expected });
export interface AssistantChatUpdate {
  id: string;
  body: string;
  at: string;
  sourceSession?: string | null;
  delivery: "desktop" | "waiting" | "queued" | "sent";
  deliveryError?: string | null;
}

export const assistantChatUpdates = (sessionId: string, markRead: boolean) =>
  invoke<AssistantChatUpdate[]>("assistant_chat_updates", { sessionId, markRead });
export const assistantUnreadCount = () => invoke<number>("assistant_unread_count");
export const assistantChatVisible = (visible: boolean) =>
  invoke<void>("assistant_chat_visible", { visible });

export interface AssistantLegacyMessage {
  id: string;
  role: "user" | "assistant";
  at: number;
  text: string;
  attachments: string[];
  stopReason?: string | null;
  agentResult?: string | null;
}

export const assistantLegacyMessages = (sessionId: string) =>
  invoke<AssistantLegacyMessage[]>("assistant_legacy_messages", { sessionId });
export const assistantOpen = () =>
  invoke<SessionSummary & AssistantSessionScope>("assistant_open");
export const assistantSessionScope = (sessionId: string) =>
  invoke<AssistantSessionScope | null>("assistant_session_scope", { sessionId });
export const assistantSendArtifact = (sessionId: string, path: string) => invoke<number>("assistant_send_artifact", { sessionId, path });
export const meetingSendWeixin = (meetingId: string) => invoke<number>("meeting_send_weixin", { meetingId });
