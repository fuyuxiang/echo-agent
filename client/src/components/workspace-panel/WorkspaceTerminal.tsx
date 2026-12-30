import { Textarea } from "@/components/ui/textarea";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal, Square } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@/components/Button";
import { ActionMenuItem, ActionMenu } from "@/components/ActionMenu";
import { useAppDialog } from "@/components/AppDialog";
import { friendlyError } from "@/lib/error-format";

export type WorkspaceTerminalSnapshot = {
  cwd: string;
  screen: { lines: string[]; cursor: { row: number; col: number } };
  scrollback?: string[];
  exitCode?: number | null;
};
type Snapshot = WorkspaceTerminalSnapshot;
type Action = { kind: "view" | "close" | "closeIfIdle" } | { kind: "start" | "resize"; cols: number; rows: number } | { kind: "input"; text: string };
type Phase = "connecting" | "starting" | "ready" | "exited" | "closed" | "error";
type State = { owner?: string; snapshot?: Snapshot | null; phase: Phase; error: string };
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

export function closeWorkspaceTerminal(sessionId: string, whenIdle = false) {
  return terminalRequest(sessionId, { kind: whenIdle ? "closeIfIdle" : "close" });
}

export function WorkspaceTerminal({ sessionId, active, toolbarTarget }: {
  sessionId?: string; active: boolean; toolbarTarget?: HTMLElement | null;
}) {
  const [state, setState] = useState<State>({ owner: sessionId, phase: "connecting", error: "" });
  const [attempt, setAttempt] = useState(0);
  const [metrics, setMetrics] = useState({ width: 8, height: 21 });
  const [isComposing, setComposing] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLSpanElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const epoch = useRef(0);
  const currentOwner = useRef(sessionId);
  currentOwner.current = sessionId;
  const restartRequested = useRef<string | null>(null);
  const followOutput = useRef(true);
  const lastSize = useRef("");
  const { requestConfirmation, dialog } = useAppDialog(sessionId);
  const current = state.owner === sessionId ? state : { phase: "connecting" as const, error: "", snapshot: undefined };
  const { snapshot, phase, error } = current;
  const running = Boolean(active && sessionId && snapshot && phase === "ready" && snapshot.exitCode == null);

  const dimensions = useCallback(() => {
    const node = surface.current;
    const style = node && getComputedStyle(node);
    const width = measure.current?.getBoundingClientRect().width || 8;
    const height = Number.parseFloat(style?.lineHeight ?? "") || 21;
    const horizontalPadding = (Number.parseFloat(style?.paddingLeft ?? "0") || 0) + (Number.parseFloat(style?.paddingRight ?? "0") || 0);
    const verticalPadding = (Number.parseFloat(style?.paddingTop ?? "0") || 0) + (Number.parseFloat(style?.paddingBottom ?? "0") || 0);
    setMetrics(previous => previous.width === width && previous.height === height ? previous : { width, height });
    return {
      cols: Math.max(24, Math.min(240, Math.floor(((node?.clientWidth || 448) - horizontalPadding) / width))),
      rows: Math.max(4, Math.min(100, Math.floor(((node?.clientHeight || 280) - verticalPadding) / height))),
    };
  }, []);

  const run = useCallback(async (action: Action, showInDialog = false) => {
    if (!sessionId) return;
    const generation = epoch.current;
    try {
      const value = await terminalRequest(sessionId, action);
      if (epoch.current !== generation || currentOwner.current !== sessionId) return;
      setState(previous => ({ owner: sessionId, snapshot: value ?? previous.snapshot,
        phase: value ? value.exitCode == null ? "ready" : "exited" : "closed", error: "" }));
    } catch (cause) {
      if (showInDialog) throw cause;
      if (epoch.current === generation && currentOwner.current === sessionId) {
        setState(previous => ({ ...previous, phase: "error", error: friendlyError(cause) }));
      }
    }
  }, [sessionId]);

  useEffect(() => {
    const generation = ++epoch.current;
    if (!active || !sessionId) return;
    const restart = restartRequested.current === sessionId;
    restartRequested.current = null;
    lastSize.current = "";
    const isCurrent = () => epoch.current === generation && currentOwner.current === sessionId;
    setState(previous => ({ owner: sessionId, snapshot: previous.owner === sessionId ? previous.snapshot : undefined, phase: "connecting", error: "" }));
    void (async () => {
      try {
        let value = await terminalRequest(sessionId, { kind: "view" });
        if (!isCurrent()) return;
        if (!value || restart && value.exitCode != null) {
          setState(previous => ({ ...previous, phase: "starting" }));
          const size = dimensions();
          lastSize.current = `${size.cols}:${size.rows}`;
          value = await terminalRequest(sessionId, { kind: "start", ...size });
        }
        if (!isCurrent()) return;
        if (!value) throw new Error("终端尚未返回启动结果，请重试连接。");
        setState({ owner: sessionId, snapshot: value, phase: value.exitCode == null ? "ready" : "exited", error: "" });
      } catch (cause) {
        if (isCurrent()) setState(previous => ({ ...previous, phase: "error", error: friendlyError(cause) }));
      }
    })();
    return () => { epoch.current++; };
  }, [active, sessionId, attempt, dimensions]);

  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      await run({ kind: "view" });
      if (!cancelled) timer = window.setTimeout(poll, 300);
    };
    timer = window.setTimeout(poll, 300);
    const frame = requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
    return () => { cancelled = true; window.clearTimeout(timer); cancelAnimationFrame(frame); };
  }, [running, run]);

  useEffect(() => {
    if (followOutput.current && surface.current) surface.current.scrollTop = surface.current.scrollHeight;
  }, [snapshot]);
  useLayoutEffect(() => {
    if (!active || !surface.current) return;
    const resize = () => {
      const size = dimensions();
      const signature = `${size.cols}:${size.rows}`;
      if (running && signature !== lastSize.current) {
        lastSize.current = signature;
        void run({ kind: "resize", ...size });
      }
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(surface.current);
    if (measure.current) observer.observe(measure.current);
    return () => observer.disconnect();
  }, [active, running, run, dimensions]);

  const send = (text: string) => { followOutput.current = true; void run({ kind: "input", text }); };
  const handleKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
      event.key === "Process" || event.metaKey || (event.ctrlKey && event.key.toLowerCase() === "v")) return;
    const ctrl = event.ctrlKey && /^[a-z]$/i.test(event.key) ? String.fromCharCode(event.key.toLowerCase().charCodeAt(0) - 96) : undefined;
    const key = ctrl ?? keys[event.key];
    if (!key || event.shiftKey && event.key === "Tab") return;
    event.preventDefault(); send(key);
  };
  const submitInput = (node: HTMLTextAreaElement) => {
    const text = node.value;
    if (!text) return;
    node.value = ""; send(text);
  };
  const retry = () => { restartRequested.current = sessionId ?? null; setAttempt(value => value + 1); };
  const actions = running && <ActionMenu label="终端操作" menuLabel="终端操作" trigger={<MoreHorizontal size={17} aria-hidden />}>
    {({ close }) => <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => {
      close(); requestConfirmation({ title: "结束终端会话？", description: "正在运行的命令可能中断。", confirmLabel: "结束", danger: true,
        action: () => run({ kind: "close" }, true) });
    }}><Square size={14} aria-hidden />结束终端</ActionMenuItem>}
  </ActionMenu>;
  const scrollback = snapshot?.scrollback ?? [];
  const row = Math.max(0, Math.min(99, (snapshot?.screen.cursor.row || 1) - 1));
  const col = Math.max(0, Math.min(239, (snapshot?.screen.cursor.col || 1) - 1));
  const lines = [...scrollback, ...Array.from({ length: Math.max(snapshot?.screen.lines.length ?? 0, row + 1) }, (_, index) => snapshot?.screen.lines[index] ?? "")];
  const cursor = { left: col * metrics.width, top: (scrollback.length + row) * metrics.height };

  return <section className="workspace-terminal" aria-label="任务终端">
    {toolbarTarget ? createPortal(actions, toolbarTarget) : actions && <div className="workspace-terminal__toolbar">{actions}</div>}
    {(!sessionId || phase !== "ready") && <div className="workspace-terminal__status">
      {error ? <p role="alert">{error}</p> : <p role="status">{!sessionId ? "恢复本任务的工作目录后可使用终端。"
        : phase === "closed" ? "终端已结束。" : phase === "exited" ? `终端已退出（${snapshot?.exitCode}）` : "正在启动终端…"}</p>}
      {sessionId && (phase === "closed" || phase === "exited" || phase === "error") &&
        <Button variant="ghost" onClick={retry}>{phase === "error" ? "重新连接" : "启动新终端"}</Button>}
    </div>}
    <div ref={surface} className="workspace-terminal__screen" tabIndex={0} aria-label="终端输出"
      onPointerUp={() => { if (running && window.getSelection()?.isCollapsed !== false) input.current?.focus({ preventScroll: true }); }}
      onScroll={event => {
        const node = event.currentTarget;
        followOutput.current = node.scrollHeight - node.scrollTop - node.clientHeight < 20;
      }}>
      <span ref={measure} className="workspace-terminal__measure" aria-hidden>M</span>
      <div className="workspace-terminal__content">
        <div role="log" aria-live="off" data-selectable-text="">{lines.map((line, index) => <div className="workspace-terminal__line" key={index}>{line || "\u00a0"}</div>)}</div>
        {running && <>
          <span className="workspace-terminal__cursor" style={cursor} aria-hidden />
          <Textarea embedded ref={input} aria-label="终端输入" spellCheck={false} autoCapitalize="off" autoCorrect="off" rows={1}
            className={"workspace-terminal__input" + (isComposing ? " is-composing" : "")} style={cursor}
            onKeyDown={handleKey} onCompositionStart={() => { composing.current = true; setComposing(true); }}
            onCompositionEnd={event => {
              composing.current = false; setComposing(false);
              const node = event.currentTarget; queueMicrotask(() => submitInput(node));
            }} onChange={event => { if (!composing.current) submitInput(event.currentTarget); }} />
        </>}
      </div>
    </div>
    {dialog}
  </section>;
}
