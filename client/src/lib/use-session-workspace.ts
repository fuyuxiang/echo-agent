import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { agentSessionWorkspaceStatus, filesystemPickDirectory, type SessionWorkspaceStatus } from "./agent-client";
import { isTauriAvailable } from "./tauri-kb-reader";
import { friendlyError } from "./error-format";
import { openLocalPath } from "./markdown-host";

const MISSING_WORKSPACE_NOTICE = "该对话的工作目录可能已被重命名或删除";

/** Keep the focused history visible, including when a settings or capability
 * page replaces the chat. Only an explicit operation may attach the runtime. */
export const SessionWorkspaceContext = createContext<{
  recoverSession?: () => Promise<string>;
  onAvailabilityChange?: (sessionId: string, available: boolean) => void;
}>({});

export function openSessionWorkspaceFolder(path: string, { cwd, onToast }: {
  cwd?: string;
  onToast?: (message: string) => void;
}) {
  return openLocalPath(path, {
    cwd,
    type: "directory",
    onToast: message => onToast?.(message.startsWith("路径不存在：") ? MISSING_WORKSPACE_NOTICE : message),
  });
}

/** Checks metadata and access only; never enumerates the task's files. */
export function useSessionWorkspace(sessionId: string | null, cwd: string | undefined, {
  sessionRestoring, sessionNeedsModelSetup, refreshSignal, onReload, onToast,
}: {
  sessionRestoring: boolean;
  sessionNeedsModelSetup?: boolean;
  refreshSignal: unknown;
  onReload?: (cwd: string) => Promise<void>;
  onToast?: (message: string) => void;
}) {
  const key = `${sessionId ?? ""}:${cwd ?? ""}`;
  const { recoverSession, onAvailabilityChange } = useContext(SessionWorkspaceContext);
  const owner = useRef(key);
  owner.current = key;
  const sequence = useRef(0);
  const [result, setResult] = useState<{ key: string; value: SessionWorkspaceStatus }>();
  const [recovering, setRecovering] = useState(new Set<string>());
  const operations = useRef(new Set<string>());
  const lastNotice = useRef<{ key: string; message: string } | null>(null);
  const callbacks = useRef({ onReload, onToast });
  callbacks.current = { onReload, onToast };
  const check = useCallback(async (claimedCwd = cwd) => {
    if (!sessionId || !cwd || !isTauriAvailable()) return true;
    const request = ++sequence.current;
    try {
      const value = await agentSessionWorkspaceStatus(sessionId, claimedCwd!);
      if (!value || !["ready", "missing", "unavailable"].includes(value.status)) throw new Error("无法获取任务目录状态，请重试");
      if (owner.current !== key || request !== sequence.current) return false;
      setResult({ key, value });
      return value.status === "ready";
    } catch (error) {
      if (owner.current === key && request === sequence.current) {
        setResult({ key, value: { cwd, status: "unavailable", message: friendlyError(error) } });
      }
      return false;
    }
  }, [sessionId, cwd, key]);

  useEffect(() => {
    if (sessionRestoring) {
      // A valid directory can report loaded=false until the session is attached.
      setResult(undefined);
      return;
    }
    void check();
    const focus = () => { if (!operations.current.has(key)) void check(); };
    window.addEventListener("focus", focus);
    return () => { ++sequence.current; window.removeEventListener("focus", focus); };
  }, [check, refreshSignal, key, sessionRestoring]);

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
  const busy = recovering.has(key);
  const notice = !value || busy || value.recoverable || needsModelSetup ? undefined
    : unbound ? "此对话尚未连接，请重新连接工作目录"
    : value.status === "unavailable" ? "此对话的工作目录暂时无法访问" : undefined;
  useEffect(() => {
    if (!notice) {
      if (!busy && (value || lastNotice.current?.key !== key)) lastNotice.current = null;
      return;
    }
    // Rechecking on window focus or retry must not keep resurfacing the same
    // toast. A different session, changed cause or a new failure after recovery
    // is a new notice. Never include the raw path or diagnostics in this toast.
    if (lastNotice.current?.key === key && lastNotice.current.message === notice) return;
    if (!callbacks.current.onToast) return;
    lastNotice.current = { key, message: notice };
    callbacks.current.onToast(notice);
  }, [key, notice, value, busy]);
  const checking = sessionRestoring || Boolean(sessionId && cwd && isTauriAvailable() && !value);
  const available = !checking && !unbound && (!value || value.status === "ready");
  useEffect(() => {
    if (sessionId && value && !needsModelSetup) onAvailabilityChange?.(sessionId, available);
  }, [sessionId, value, needsModelSetup, available, onAvailabilityChange]);
  return { cwd: value?.cwd ?? cwd, value, checking, busy, available, needsModelSetup,
    ensureWorkspace: recoverSession,
    notifyMissing: value?.status === "missing" ? () => onToast?.(MISSING_WORKSPACE_NOTICE) : undefined,
    canSend: available || value?.recoverable === true,
    retry: () => recover(), authorize: () => recover(true) };
}
