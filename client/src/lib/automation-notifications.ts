import type { NotificationEntry } from "./types";

export const NOTIFICATION_READ_STATE_CHANGED = "echo:notification-read-state-changed";
export const AUTOMATION_RECORDS_CHANGED = "echo:automation-records-changed";

export type AutomationNavigation =
  | { kind: "task"; automationId: string; recordId?: string; sequence: number }
  | { kind: "unread"; sequence: number };

/** Matches the occurrence key written by the host when publishing a run result. */
export function automationNotificationRunId(entry: NotificationEntry): string | undefined {
  const prefix = "automation-terminal:";
  if (entry.automationId && entry.dedupeKey?.startsWith(prefix)) {
    return entry.dedupeKey.slice(prefix.length) || undefined;
  }
}

export function unreadAutomationResults(entries: NotificationEntry[]): Map<string, NotificationEntry> {
  const unread = new Map<string, NotificationEntry>();
  for (const entry of entries) {
    const recordId = automationNotificationRunId(entry);
    if (!entry.read && recordId) unread.set(recordId, entry);
  }
  return unread;
}
