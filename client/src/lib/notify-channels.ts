import { invoke } from "@tauri-apps/api/core";

/** 通知渠道类型。 */
export type ChannelKind =
  | "slack-webhook"
  | "discord-webhook"
  | "generic-webhook"
  | "email"
  | "desktop";

/** 通知渠道配置(用户在设置里配置)。 */
export interface NotifyChannel {
  /** 稳定 id。 */
  id: string;
  /** 显示名。 */
  label: string;
  /** 渠道类型。 */
  kind: ChannelKind;
  /** Webhook URL。旧邮件渠道仍可读取和移除。 */
  endpoint?: string;
  /** 是否启用。 */
  enabled: boolean;
}

export interface DeliveryResult {
  id: string;
  ok: boolean;
  error?: string;
}

export interface DesktopNotifyStatus {
  enabled: boolean;
  source: "default" | "configured" | "policy";
  permission: "unknown";
  policyError?: string;
}

export async function loadDesktopNotifyStatus(): Promise<DesktopNotifyStatus> {
  return invoke<DesktopNotifyStatus>("notify_desktop_status");
}

export async function setDesktopNotifyEnabled(enabled: boolean): Promise<void> {
  await invoke<void>("notify_desktop_set_enabled", { enabled });
  if (typeof window !== "undefined") window.dispatchEvent(new Event("echo:notification-settings-changed"));
}

/** Persisted backend channel operations. Webhooks are sent by Rust so WebView
 * CORS and background-session filtering cannot silently drop notifications. */
export async function loadNotifyChannels(): Promise<NotifyChannel[]> {
  return invoke<NotifyChannel[]>("notify_channels_list");
}

export async function saveNotifyChannel(channel: NotifyChannel): Promise<void> {
  await invoke<void>("notify_channel_upsert", { channel });
  if (typeof window !== "undefined") window.dispatchEvent(new Event("echo:notification-settings-changed"));
}

export async function removeNotifyChannel(id: string): Promise<void> {
  await invoke<void>("notify_channel_remove", { id });
  if (typeof window !== "undefined") window.dispatchEvent(new Event("echo:notification-settings-changed"));
}

export async function setNotifyChannelEnabled(id: string, enabled: boolean): Promise<void> {
  await invoke<void>("notify_channel_set_enabled", { id, enabled });
  if (typeof window !== "undefined") window.dispatchEvent(new Event("echo:notification-settings-changed"));
}

export async function testNotifyChannel(id: string): Promise<DeliveryResult> {
  return invoke<DeliveryResult>("notify_channel_test", { id });
}
