import { useCallback, useEffect, useRef, useState } from "react";
import { agentSessionWorkspaceStatus, filesystemPickDirectory, type SessionWorkspaceStatus } from "./agent-client";
import { isTauriAvailable } from "./tauri-kb-reader";
import { friendlyError } from "./error-format";

/** Checks metadata and access only; never enumerates the task's files. */
export function useSessionWorkspace(sessionId: string | null, cwd: string | undefined, {
  sessionRestoring, sessionNeedsModelSetup, sessionRestoreError, surfaceVisible = true,
  refreshSignal, onReload, onToast,
}: {
  sessionRestoring: boolean;
  sessionNeedsModelSetup?: boolean;
  sessionRestoreError?: string;
  /** False while another surface (settings, search, a capability page) covers this task. */
  surfaceVisible?: boolean;
  refreshSignal: unknown;
  onReload?: (cwd: string) => Promise<void>;
  /** Transient feedback for recovery actions (wrong folder, reload failure), not status. */
  onToast?: (message: string) => void;
}) {
  const key = `${sessionId ?? ""}:${cwd ?? ""}`;
  const owner = useRef(key);
  owner.current = key;
  const sequence = useRef(0);
  const [result, setResult] = useState<{ key: string; value: SessionWorkspaceStatus }>();
  const [validatedKey, setValidatedKey] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(new Set<string>());
  const operations = useRef(new Set<string>());
  const surfaceVisibleRef = useRef(surfaceVisible);
  surfaceVisibleRef.current = surfaceVisible;
  const callbacks = useRef({ onReload, onToast });
  callbacks.current = { onReload, onToast };
  const requestStatus = useCallback(async (claimedCwd: string): Promise<SessionWorkspaceStatus> => {
    try {
      const value = await agentSessionWorkspaceStatus(sessionId!, claimedCwd);
      if (!value || !["ready", "missing", "unavailable"].includes(value.status)) throw new Error("无法获取任务目录状态，请重试");
      return value;
    } catch (error) {
      return { cwd: claimedCwd, status: "unavailable", message: friendlyError(error) };
    }
  }, [sessionId]);
  const check = useCallback(async (claimedCwd: string | undefined = cwd) => {
    if (!sessionId || !cwd || !isTauriAvailable()) return true;
    const request = ++sequence.current;
    const value = await requestStatus(claimedCwd ?? cwd);
    // Recovery decides from this probe's own result, even if another check
    // superseded it; only the latest request may publish UI state.
    if (owner.current === key && request === sequence.current) {
      setResult({ key, value });
      if (surfaceVisibleRef.current) setValidatedKey(key);
    }
    return value.status === "ready";
  }, [sessionId, cwd, key, requestStatus]);

  useEffect(() => {
    if (sessionRestoring) {
      // A valid directory can report loaded=false until the session is attached.
      setResult(undefined);
      setValidatedKey(null);
      return;
    }
    // While another surface covers this task there is nothing to update.
    // Leaving discards pending UI writes and invalidates the shown result;
    // checking resumes fresh when the task surface returns.
    if (!surfaceVisible) {
      setValidatedKey(null);
      return;
    }
    void check();
    const focus = () => { if (!operations.current.has(key)) void check(); };
    window.addEventListener("focus", focus);
    return () => { ++sequence.current; window.removeEventListener("focus", focus); };
  }, [check, refreshSignal, key, sessionRestoring, surfaceVisible]);

  const recover = async (authorize = false) => {
    if (operations.current.has(key) || !cwd) return;
    operations.current.add(key);
    setRecovering(new Set(operations.current));
    const { onReload, onToast } = callbacks.current;
    const originalCwd = value?.cwd ?? cwd;
    try {
      if (authorize) {
        const selected = await filesystemPickDirectory(originalCwd);
        if (owner.current !== key || !selected) return;
        if (selected !== originalCwd) {
          onToast?.("请选择本会话的原目录；使用其他目录请新建任务");
          return;
        }
      }
      if (await check(originalCwd) && owner.current === key) {
        await onReload?.(originalCwd);
        if (owner.current === key) await check(originalCwd);
      }
    } catch (error) {
      if (owner.current === key) onToast?.(`恢复目录失败：${friendlyError(error)}`);
    } finally {
      operations.current.delete(key);
      setRecovering(new Set(operations.current));
    }
  };
  const value = !sessionRestoring && result?.key === key ? result.value : undefined;
  const unbound = value?.status === "ready" && value.loaded === false;
  const needsModelSetup = unbound && sessionNeedsModelSetup === true;
  const refreshing = Boolean(value) && validatedKey !== key;
  const busy = recovering.has(key) || refreshing;
  // ChatView renders the restore-error banner only when it says more than the
  // workspace status already does. Only then does it replace the generic
  // "not attached" notice; missing/unavailable directories remain distinct
  // diagnoses that a restore retry alone cannot fix.
  const restoreErrorBannerVisible = Boolean(sessionRestoreError) && sessionRestoreError !== value?.message;
  const notice = !value || value.recoverable || needsModelSetup || (unbound && restoreErrorBannerVisible) ? undefined
    : value.status === "missing" ? "此对话的工作目录可能已被重命名或删除"
    : unbound ? "此对话尚未连接，请重新连接工作目录"
    : value.status === "unavailable" ? "此对话的工作目录暂时无法访问" : undefined;
  const checking = sessionRestoring || Boolean(sessionId && cwd && isTauriAvailable() && (!value || refreshing));
  const available = !checking && !unbound && (!value || value.status === "ready");
  return { cwd: value?.cwd ?? cwd, value, checking, busy, available, needsModelSetup, notice,
    restoreErrorBannerVisible,
    canSend: available || value?.recoverable === true,
    retry: () => recover(), authorize: () => recover(true) };
}
