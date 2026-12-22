import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { projectSharingAccount, useSharedProjectCatalog } from "./project-sharing";
import { canEditTeamProject, captureTeamProjectOperation, type TeamProjectSnapshot, type TeamTask } from "./team-project-client";
import { loadTeamProjectSnapshot } from "./use-project-workspace";
import { todayKey } from "./usage-quota";

export interface ProjectReminderPreferences { desktop: boolean; wechat: boolean }

const prefix = "echo.project.reminders.v1:";
const changed = "echo:project-reminders-changed";
const channels = ["desktop", "wechat"] as const;
type Channel = typeof channels[number];
const commands = { desktop: "desktop_project_remind", wechat: "weixin_project_remind" } as const;
const disabled = { desktop: false, wechat: false };
const accountPrefix = (account: string) => prefix + JSON.stringify(account) + ":";
const preferenceKey = (account: string, projectId: string) => accountPrefix(account) + projectId;

function subscribe(onChange: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(prefix)) onChange();
  };
  window.addEventListener("storage", storage);
  window.addEventListener(changed, onChange);
  return () => {
    window.removeEventListener("storage", storage);
    window.removeEventListener(changed, onChange);
  };
}

function preferences(key: string): ProjectReminderPreferences {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    return { desktop: value?.desktop === true, wechat: value?.wechat === true };
  } catch { return disabled; }
}

function currentAccount() {
  const { session } = useOrgSessionStore.getState();
  return session?.loggedIn && session.user?.id ? projectSharingAccount(session) : undefined;
}

function hasPreferences(account?: string) {
  if (!account) return false;
  const start = accountPrefix(account);
  try {
    return Object.keys(localStorage).some(key => {
      if (!key.startsWith(start) || key.length === start.length) return false;
      const pref = preferences(key);
      return pref.desktop || pref.wechat;
    });
  } catch { return false; }
}

/** Let the application skip even the shared catalog subscription until opt-in. */
export function useHasProjectReminders() {
  const account = useOrgSessionStore(({ session }) => session?.loggedIn && session.user?.id
    ? projectSharingAccount(session) : undefined);
  return useSyncExternalStore(subscribe, () => hasPreferences(account));
}

/** The WeChat flag only mirrors explicit consent. Native code also requires the
 * same account, project and current WeChat binding at delivery time. */
export function useProjectReminderPreferences(account?: string, sharedId?: string) {
  const boundary = useOrgSessionStore(state => state.boundaryRevision);
  const key = account && sharedId && account === currentAccount() ? preferenceKey(account, sharedId) : undefined;
  const desktop = useSyncExternalStore(subscribe, () => !!key && preferences(key).desktop);
  const wechat = useSyncExternalStore(subscribe, () => !!key && preferences(key).wechat);
  const save = useCallback((patch: Partial<ProjectReminderPreferences>) => {
    if (!key || account !== currentAccount() || boundary !== useOrgSessionStore.getState().boundaryRevision) return false;
    const previous = preferences(key);
    const next = { ...previous, ...patch };
    if (next.desktop === previous.desktop && next.wechat === previous.wechat) return true;
    try {
      if (next.desktop || next.wechat) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
    } catch { return false; }
    window.dispatchEvent(new Event(changed));
    return true;
  }, [account, boundary, key]);
  return [{ desktop, wechat }, save] as const;
}

function reminderKind(task: TeamTask, snapshot: TeamProjectSnapshot, user: string, tomorrow: string) {
  if (task.status === "review") {
    const reviewer = task.reviewerId || task.delivery?.reviewerId;
    if (reviewer ? reviewer !== user : snapshot.role !== "admin") return;
    if (snapshot.reviewDocuments && task.assignmentId && (task.deliveryStatus ?? task.delivery?.status) !== "submitted") return;
    return "review";
  }
  if (task.assigneeId !== user || !["pending", "in_progress", "blocked"].includes(task.status)) return;
  if (task.dueAt && /^\d{4}-\d{2}-\d{2}$/.test(task.dueAt) && task.dueAt <= tomorrow
    && todayKey(new Date(task.dueAt + "T12:00:00")) === task.dueAt) return "due";
  if (task.status === "pending") return "assigned";
}

function readReceipts(key: string): Set<string> {
  const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
  return new Set(Array.isArray(value) ? value.filter(item => typeof item === "string") : []);
}

type Kind = NonNullable<ReturnType<typeof reminderKind>>;
function receipt(channel: Channel, task: TeamTask, kind: Kind) {
  const trigger = kind === "review" ? task.delivery?.id ?? task.revision : kind === "due" ? task.dueAt : task.assignmentId;
  return JSON.stringify([channel, task.id, kind, trigger]);
}

async function checkProject(account: string, projectId: string, user: string, current: () => boolean) {
  const operation = captureTeamProjectOperation();
  if (operation.expectedGeneration === undefined || currentAccount() !== account) return;
  const snapshot = await loadTeamProjectSnapshot(projectId, operation);
  const member = snapshot.members.find(item => item.userId === user);
  if (!current() || !canEditTeamProject(snapshot.role) || member?.status !== "active" || !canEditTeamProject(member.role)) return;

  const key = preferenceKey(account, projectId);
  const receiptKey = "echo.project.reminder-receipts.v1:" + JSON.stringify([account, projectId, user]);
  // Only task IDs and the triggering date/delivery ID are retained, never titles,
  // documents, prompts or chat. Drop receipts once the work leaves my queue.
  const seen = readReceipts(receiptKey);
  const active = new Set<string>();
  const date = new Date();
  date.setDate(date.getDate() + 1);
  const tomorrow = todayKey(date);
  const batches = new Map<Kind, TeamTask[]>();
  for (const task of snapshot.tasks) {
    const kind = reminderKind(task, snapshot, user, tomorrow);
    if (!task.id || !kind) continue;
    if (!batches.has(kind)) batches.set(kind, []);
    batches.get(kind)!.push(task);
  }
  // Native notifications only name the kind of work. Group the whole backlog
  // of that kind into one banner instead of sending one for every task.
  let retry = false;
  for (const channel of channels) {
    for (const [kind, tasks] of batches) {
      const pending = tasks.filter(task => {
        const id = receipt(channel, task, kind);
        active.add(id);
        if (kind === "due" && task.status === "pending") active.add(receipt(channel, task, "assigned"));
        return !seen.has(id);
      });
      if (!pending.length || !preferences(key)[channel]) continue;
      operation.assertCurrent();
      if (!current() || currentAccount() !== account) return;
      try {
        const delivered = await invoke<boolean>(commands[channel], {
          projectId, taskId: pending[0].id, kind, expectedGeneration: operation.expectedGeneration,
        });
        if (!delivered) continue;
        for (const task of pending) {
          seen.add(receipt(channel, task, kind));
          // A deadline notification already covers a simultaneous new assignment.
          if (kind === "due" && task.status === "pending") seen.add(receipt(channel, task, "assigned"));
        }
        localStorage.setItem(receiptKey, JSON.stringify([...seen]));
      } catch { retry = true; }
    }
  }
  if (current() && [...seen].some(receipt => !active.has(receipt))) {
    localStorage.setItem(receiptKey, JSON.stringify([...seen].filter(receipt => active.has(receipt))));
  }
  return retry;
}

/** Reuse the sidebar's shared catalog. Only opted-in projects with a changed
 * revision or a new local day need a snapshot. No polling per task or project. */
export function useProjectReminders() {
  const { projects, account, boundary, enabled, error, reload } = useSharedProjectCatalog();
  const user = useOrgSessionStore(state => state.session?.user?.id);
  const settings = useSyncExternalStore(subscribe, () => projects.map(project => {
    const pref = preferences(preferenceKey(account, project.id));
    return Number(pref.desktop) + 2 * Number(pref.wechat);
  }).join(""));
  // A hidden window may start offline before the first list has succeeded.
  const watching = enabled && (/[123]/.test(settings) || (!!error && hasPreferences(account)));
  const checks = useRef(new Map<string, { stamp: string; retryAt: number; work: Promise<void> }>());
  useEffect(() => () => checks.current.clear(), []);
  useEffect(() => {
    if (!watching) return;
    const refresh = () => { if (navigator.onLine) void reload(); };
    // The shared foreground refresh pauses when the window is hidden.
    const timer = window.setInterval(() => { if (document.hidden) refresh(); }, 120_000);
    window.addEventListener("online", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("online", refresh); };
  }, [watching, reload]);
  useEffect(() => {
    const cache = checks.current;
    const active = new Set<string>();
    if (watching && !error && user && navigator.onLine) projects.forEach((project, index) => {
      if (!canEditTeamProject(project.role) || settings[index] === "0") return;
      const id = project.id;
      active.add(id);
      const stamp = JSON.stringify([boundary, account, user, project.revision, project.role, settings[index], todayKey()]);
      const previous = cache.get(id);
      if (previous?.stamp === stamp && previous.retryAt > Date.now()) return;
      const entry = { stamp, retryAt: Infinity, work: Promise.resolve() };
      cache.set(id, entry);
      const current = () => cache.get(id) === entry;
      // A revision or preference change can arrive while a banner is being
      // delivered. Read receipts after that command has settled.
      entry.work = (previous?.work ?? Promise.resolve())
        .then(() => current() ? checkProject(account, id, user, current) : false)
        .catch(() => true)
        .then(retry => { if (retry) entry.retryAt = Date.now() + 60_000; });
    });
    for (const id of cache.keys()) if (!active.has(id)) cache.delete(id);
  }, [account, boundary, error, projects, settings, user, watching]);
}
