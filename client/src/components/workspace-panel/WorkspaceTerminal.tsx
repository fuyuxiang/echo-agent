import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@/components/Button";
import { useAppDialog } from "@/components/AppDialog";
import { friendlyError } from "@/lib/error-format";

type Snapshot = { cwd: string; screen: { lines: string[]; cursor: { row: number; col: number } }; scrollback?: string[]; exitCode?: number | null };
type Action = { kind: "view" | "close" } | { kind: "start" | "resize"; cols: number; rows: number } | { kind: "input"; text: string };
const keys: Record<string, string> = {
  Enter: "\r", Backspace: "\x7f", Tab: "\t", Escape: "\x1b", ArrowUp: "\x1b[A", ArrowDown: "\x1b[B",
  ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D", Home: "\x1b[H", End: "\x1b[F", Delete: "\x1b[3~",
};

const terminalRequests = new Map<string, Promise<unknown>>();
function terminalRequest(sessionId: string, action: Action): Promise<Snapshot | null> {
  const previous = terminalRequests.get(sessionId) ?? Promise.resolve();
  const call = previous.catch(() => {}).then(() => invoke<Snapshot | null>("workspace_terminal", { sessionId, action }));
  terminalRequests.set(sessionId, call);
  return call.finally(() => {
    if (terminalRequests.get(sessionId) === call) terminalRequests.delete(sessionId);
  });
}

export function closeWorkspaceTerminal(sessionId: string) {
  return terminalRequest(sessionId, { kind: "close" });
}

export function WorkspaceTerminal({ sessionId, active }: { sessionId?: string; active: boolean }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const { requestConfirmation, dialog } = useAppDialog(sessionId);

  const run = useCallback(async (action: Action, showInDialog = false) => {
    if (!sessionId) return Promise.resolve();
    try {
      setSnapshot(await terminalRequest(sessionId, action));
      if (action.kind === "start" || action.kind === "close") setError("");
    } catch (cause) {
      if (showInDialog) throw cause;
      setError(friendlyError(cause));
    }
  }, [sessionId]);

  const running = Boolean(sessionId && snapshot && snapshot.exitCode == null);
  useEffect(() => { if (active) void run({ kind: "view" }); }, [active, run]);
  useEffect(() => {
    if (!active || !running) return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      await run({ kind: "view" });
      if (!cancelled) timer = window.setTimeout(poll, 300);
    };
    void poll();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [active, running, run]);

  const dimensions = () => {
    const node = surface.current;
    return { cols: Math.max(24, Math.floor((node?.clientWidth ?? 448) / 8)), rows: Math.max(12, Math.floor((node?.clientHeight ?? 280) / 18)) };
  };
  const followOutput = useRef(true);
  useEffect(() => {
    if (followOutput.current && surface.current) surface.current.scrollTop = surface.current.scrollHeight;
  }, [snapshot]);
  useEffect(() => {
    const node = surface.current;
    if (!running || !active || !node) return;
    const observer = new ResizeObserver(() => { void run({ kind: "resize", ...dimensions() }); });
    observer.observe(node);
    return () => observer.disconnect();
  }, [active, running, run]);

  const handleKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
      event.key === "Process" || event.metaKey ||
      (event.ctrlKey && event.key.toLowerCase() === "v")) return;
    const ctrl = event.ctrlKey && /^[a-z]$/i.test(event.key) ? String.fromCharCode(event.key.toLowerCase().charCodeAt(0) - 96) : undefined;
    const key = ctrl ?? keys[event.key];
    if (!key || event.shiftKey && event.key === "Tab") return;
    event.preventDefault();
    void run({ kind: "input", text: key });
  };
  const submitInput = (node: HTMLTextAreaElement) => {
    const text = node.value;
    if (!text) return;
    node.value = "";
    void run({ kind: "input", text });
  };

  return <section className="workspace-surface workspace-terminal" aria-label="任务终端">
    <div className="workspace-surface__bar workspace-surface__bar--actions">
      {running ? <Button variant="ghost" onClick={() => requestConfirmation({
        title: "结束终端", description: "当前终端会话将结束。", confirmLabel: "结束终端", danger: true,
        action: async () => { await run({ kind: "close" }, true); },
      })}>结束终端</Button> : <Button variant="brand" disabled={pending || !sessionId} onClick={() => {
        setError("");
        setPending(true);
        void run({ kind: "start", ...dimensions() }).finally(() => { setPending(false); input.current?.focus(); });
      }}>{snapshot ? "启动新终端" : "启动终端"}</Button>}
    </div>
    {error && <p role="alert" className="workspace-surface__note">{error}</p>}
    {!sessionId ? <p className="workspace-surface__note">恢复本任务的工作目录后可使用终端。</p>
      : snapshot ? <p className="workspace-surface__note" title={snapshot.cwd}>{snapshot.cwd}{running ? "" : ` · 已退出（${snapshot.exitCode}）`}</p> : null}
    <div ref={surface} className="workspace-terminal__screen" hidden={!snapshot} onScroll={event => {
      const node = event.currentTarget;
      followOutput.current = node.scrollHeight - node.scrollTop - node.clientHeight < 20;
    }}>
      <pre tabIndex={0} onDoubleClick={() => input.current?.focus()}>{snapshot && [...(snapshot.scrollback ?? []), ...snapshot.screen.lines].join("\n")}</pre>
    </div>
    {running && <textarea ref={input} aria-label="终端输入" spellCheck={false} rows={2} placeholder="终端输入"
      onKeyDown={handleKey} onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={event => {
        composing.current = false;
        const node = event.currentTarget;
        queueMicrotask(() => submitInput(node));
      }}
      onChange={event => {
        if (!composing.current) submitInput(event.currentTarget);
      }} />}
    {dialog}
  </section>;
}
