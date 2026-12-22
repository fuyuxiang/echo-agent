import { create } from "zustand";
import { permissionModeGet, permissionModeSet, type PermissionMode, type PermissionModeSetResult, type PermissionModeStatus } from "@/lib/agent-client";
import { usePermissionStore } from "./permission-store";
import { useSessionsStore } from "./sessions-store";

type ProjectPermissionRead = { phase: "loading" | "ready" } | { phase: "failed"; message: string };

type PendingTaskPermission = {
  mode: PermissionMode;
  confirmed: boolean;
  expectedRevision?: number;
  syncing?: boolean;
};

interface PermissionModeState {
  /** Runtime/capability state keyed by existing task session id. */
  statuses: Record<string, PermissionModeStatus>;
  /** An explicit choice while the task only has history. Never grant it locally. */
  pending: Record<string, PendingTaskPermission>;
  setPending: (sessionId: string, choice?: PendingTaskPermission) => void;
  /** The new-task default is never used as an existing task's fallback. */
  capabilityStatus: PermissionModeStatus | null;
  projectPermissionRead: ProjectPermissionRead | null;
  refreshProjectPermission: () => Promise<void>;
  setStatus: (status: PermissionModeStatus) => void;
  clearSession: (sessionId: string) => void;
}

export const usePermissionModeStore = create<PermissionModeState>((set, get) => ({
  statuses: {},
  pending: {},
  setPending: (sessionId, choice) => set(state => {
    const pending = { ...state.pending };
    if (choice) pending[sessionId] = choice;
    else delete pending[sessionId];
    return { pending };
  }),
  capabilityStatus: null,
  projectPermissionRead: null,
  refreshProjectPermission: async () => {
    const reading: ProjectPermissionRead = { phase: "loading" };
    set({ projectPermissionRead: reading });
    try {
      const result = permissionModeStatusFromEvent(await permissionModeGet());
      if (!result || result.sessionId) throw new Error("任务默认权限状态无效");
      if (get().projectPermissionRead !== reading) return;
      get().setStatus(result);
      if (get().projectPermissionRead === reading) set({ projectPermissionRead: { phase: "ready" } });
    } catch (error) {
      if (get().projectPermissionRead !== reading) return;
      set({ projectPermissionRead: { phase: "failed", message: String(error).replace(/^Error:\s*/, "") } });
    }
  },
  setStatus: (status) => {
    const { sessionId, permissionMode } = status;
    const previous = sessionId ? get().statuses[sessionId] : get().capabilityStatus;
    if ((status.modeRevision ?? -1) < (previous?.modeRevision ?? -1)) return;
    if (sessionId) {
      const sessions = useSessionsStore.getState();
      if (sessions.deletedSessionIds.includes(sessionId)) return;
      set(state => ({ statuses: { ...state.statuses, [sessionId]: status } }));
      if (previous?.permissionMode !== permissionMode) sessions.upsert({ sessionId, permissionMode });
    } else {
      set({ capabilityStatus: status, projectPermissionRead: { phase: "ready" } });
    }
  },
  clearSession: (sessionId) => set((state) => {
    if (!(sessionId in state.statuses) && !(sessionId in state.pending)) return {};
    const statuses = { ...state.statuses };
    const pending = { ...state.pending };
    delete statuses[sessionId];
    delete pending[sessionId];
    return { statuses, pending };
  }),
}));

/** Only after attachment. Never start a turn under the old mode on failure. */
export async function syncPendingTaskPermission(sessionId: string, replacement?: PendingTaskPermission) {
  const { pending, setPending } = usePermissionModeStore.getState();
  const choice = replacement ?? pending[sessionId];
  if (!choice) return;
  if (pending[sessionId]?.syncing) throw new Error("正在同步任务权限，请稍后再试");
  const writing = { ...choice, syncing: true };
  setPending(sessionId, writing);
  try {
    const result = await permissionModeSet(sessionId, choice.mode, choice.confirmed, choice.expectedRevision);
    applyTaskPermissionResult(sessionId, result);
    const latest = usePermissionModeStore.getState();
    const applied = latest.statuses[sessionId];
    if (latest.pending[sessionId] !== writing || applied?.permissionMode !== choice.mode
      || !result.runtimeSynced || applied.runtimeSyncState === "failed") {
      throw new Error("任务权限尚未生效，请重新确认");
    }
    setPending(sessionId);
  } catch (error) {
    // Retain a failed send-time choice for retry. An explicit live change
    // supersedes it and must never queue a failed full-access confirmation.
    if (usePermissionModeStore.getState().pending[sessionId] === writing) {
      setPending(sessionId, replacement ? undefined : choice);
    }
    throw error;
  }
}

/** A task switch can race its own events and a later switch in another task. */
export function applyTaskPermissionResult(sessionId: string, result: PermissionModeSetResult) {
  const status = permissionModeStatusFromEvent(result);
  if (status?.sessionId !== sessionId) throw new Error("任务权限状态无效");
  const { setStatus } = usePermissionModeStore.getState();
  setStatus(status);
  const defaults = permissionModeStatusFromEvent(result.defaultStatus);
  if (defaults && !defaults.sessionId) setStatus(defaults);
  for (const closed of result.resolvedPermissions ?? []) {
    if (closed.sessionId === sessionId) usePermissionStore.getState().close(closed.requestId, sessionId);
  }
}

export function projectPermissionUnavailableReason(status: PermissionModeStatus): string | undefined {
  if (!status.locked || status.configuredPermissionMode === status.permissionMode) return undefined;
  return (status.configuredPermissionMode === "auto" ? status.autoModeUnavailableReason : status.alwaysApproveUnavailableReason)
    || "组织锁定的任务默认权限当前不可用";
}

export function selectProjectPermissionMode(state: PermissionModeState): PermissionMode | undefined {
  const status = state.capabilityStatus;
  if (state.projectPermissionRead?.phase !== "ready" || !status || projectPermissionUnavailableReason(status)) return undefined;
  return status.permissionMode;
}

function asPermissionMode(value: unknown): PermissionMode | null {
  return value === "ask" || value === "auto" || value === "always-approve" ? value : null;
}

export function permissionModeFromEvent(payload: unknown): PermissionMode | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as Record<string, unknown>;
  const mode = value.permission_mode ?? value.permissionMode ??
    (value.yolo_mode === true ? "always-approve" : value.auto_mode === true ? "auto" : undefined);
  return asPermissionMode(mode);
}

export function permissionModeStatusFromEvent(payload: unknown): PermissionModeStatus | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as Record<string, unknown>;
  const hasStatusEnvelope = [
    "configuredPermissionMode",
    "configured_permission_mode",
    "autoModeAvailable",
    "auto_mode_available",
    "runtimeSyncState",
    "runtime_sync_state",
  ].some((key) => key in value);
  if (!hasStatusEnvelope) return null;
  const permissionMode = permissionModeFromEvent(payload);
  if (!permissionMode) return null;
  const configuredPermissionMode =
    asPermissionMode(value.configuredPermissionMode ?? value.configured_permission_mode) ??
    permissionMode;
  const runtimeAppliedMode = asPermissionMode(
    value.runtimeAppliedMode ?? value.runtime_applied_mode,
  ) ?? undefined;
  const rawSyncState = value.runtimeSyncState ?? value.runtime_sync_state;
  const runtimeSyncState =
    rawSyncState === "offline" || rawSyncState === "syncing" ||
    rawSyncState === "synced" || rawSyncState === "failed"
      ? rawSyncState
      : "offline";
  const rawSessionId = value.sessionId ?? value.session_id;
  const sessionId = typeof rawSessionId === "string" &&
      rawSessionId.trim() !== "" &&
      rawSessionId.length <= 256 &&
      !Array.from(rawSessionId).some((char) => /[\u0000-\u001f\u007f]/.test(char))
    ? rawSessionId
    : undefined;
  if (rawSessionId != null && !sessionId) return null;
  const modeRevision = value.modeRevision ?? value.mode_revision;
  if (modeRevision != null && (typeof modeRevision !== "number" ||
    !Number.isSafeInteger(modeRevision) || modeRevision < 0)) return null;
  return {
    sessionId,
    modeRevision: modeRevision ?? undefined,
    permissionMode,
    configuredPermissionMode,
    autoModeAvailable: (value.autoModeAvailable ?? value.auto_mode_available) !== false,
    autoModeUnavailableReason:
      (value.autoModeUnavailableReason ?? value.auto_mode_unavailable_reason) as string | undefined,
    alwaysApproveAvailable:
      (value.alwaysApproveAvailable ?? value.always_approve_available) !== false,
    alwaysApproveUnavailableReason:
      (value.alwaysApproveUnavailableReason ??
        value.always_approve_unavailable_reason) as string | undefined,
    locked: (value.locked as boolean | undefined) ?? false,
    lockedReason: (value.lockedReason ?? value.locked_reason) as string | undefined,
    runtimeSyncState,
    runtimeAppliedMode,
    runtimeSyncError:
      (value.runtimeSyncError ?? value.runtime_sync_error) as string | undefined,
  };
}
