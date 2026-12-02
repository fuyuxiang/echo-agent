import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useSearchParams } from "react-router";
import { RefreshCw, RotateCcw, ChevronLeft, ChevronRight, History } from "lucide-react";
import { useApi } from "../hooks/use-api";
import { useWsSubscribe } from "../hooks/use-ws";
import { apiFetch } from "../lib/api";
import { relativeTime, dateTime } from "../lib/datetime";
import { useIsAdmin } from "../stores/capabilities";
import { useConfirm } from "../components/ConfirmDialog";
import { runMutation } from "../stores/toast";
import { compareTaskRevision, pendingTaskQuestion, type TaskCard } from "../stores/kanban";

interface SessionItem { key: string; message_count: number; updated_at: string }
interface Message { role: string; content: string; internal?: boolean; name?: string }
interface TurnRun {
  event_id: string; status: string; current_tool: string; error: string;
  created_at: string; started_at: string; updated_at: string; session_key: string;
}

const PAGE_SIZE = 50;
const HISTORY_SIZE = 100;
const TURN_LIMIT = 30;
const TERMINAL = new Set(["completed", "incomplete", "failed", "interrupted"]);

interface RunLists {
  turns: TurnRun[];
  active_turns: TurnRun[];
  active_has_more: boolean;
}

const EMPTY_RUNS: RunLists = { turns: [], active_turns: [], active_has_more: false };

function mergeTurn(runs: RunLists, update: TurnRun): RunLists {
  const sameRun = (turn: TurnRun) => turn.event_id === update.event_id;
  const previous = runs.turns.find(sameRun) ?? runs.active_turns.find(sameRun);
  if (previous && (TERMINAL.has(previous.status)
      || (!TERMINAL.has(update.status) && previous.updated_at >= update.updated_at))) return runs;
  const turns = [update, ...runs.turns.filter(turn => !sameRun(turn))]
    .sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, TURN_LIMIT);
  const active = runs.active_turns.filter(turn => !sameRun(turn));
  if (!TERMINAL.has(update.status)) active.push(update);
  active.sort((a, b) => Number(a.status === "accepted") - Number(b.status === "accepted")
    || a.created_at.localeCompare(b.created_at) || a.event_id.localeCompare(b.event_id));
  return {
    turns, active_turns: active.slice(0, TURN_LIMIT),
    active_has_more: runs.active_has_more || active.length > TURN_LIMIT,
  };
}

export function Sessions() {
  const { t } = useTranslation(["sessions", "common"]);
  const confirm = useConfirm();
  const isAdmin = useIsAdmin();
  const [listOffset, setListOffset] = useState(0);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);
  const searchParam = query ? `&q=${encodeURIComponent(query)}` : "";
  const { data, loading, error, refetch } = useApi<{
    sessions: SessionItem[]; total: number; has_more: boolean;
  }>(`/sessions?limit=${PAGE_SIZE}&offset=${listOffset}${searchParam}`, false);
  const [params, setParams] = useSearchParams();
  const selected = params.get("session") || null;
  const taskId = selected && isAdmin !== false
    ? params.get("task") || (selected.startsWith("task:") ? selected.slice(5) : null) : null;
  const [messages, setMessages] = useState<Message[]>([]);
  const [runs, setRuns] = useState<RunLists>(EMPTY_RUNS);
  const [boardTask, setBoardTask] = useState<TaskCard | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [turnError, setTurnError] = useState(false);
  const selectedRef = useRef<string | null>(null);
  const taskIdRef = useRef<string | null>(null);
  const seqRef = useRef(0);
  const historySeq = useRef(0);
  const taskRequest = useRef<AbortController | null>(null);
  const turnRequest = useRef<AbortController | null>(null);
  const pendingLiveTurns = useRef<Map<string, TurnRun> | null>(null);

  const loadTurns = async (key: string, seq: number) => {
    turnRequest.current?.abort();
    const controller = new AbortController();
    turnRequest.current = controller;
    pendingLiveTurns.current = new Map();
    setTurnError(false);
    try {
      const result = await apiFetch<Pick<RunLists, "turns"> & Partial<RunLists>>(
        `/sessions/${encodeURIComponent(key)}/turns?limit=${TURN_LIMIT}&include_active=1`,
        { signal: controller.signal },
      );
      if (!controller.signal.aborted && seq === seqRef.current) {
        const snapshot = {
          turns: result.turns, active_turns: result.active_turns ?? result.turns.filter(t => !TERMINAL.has(t.status)),
          active_has_more: result.active_has_more ?? false,
        };
        setRuns(Array.from(pendingLiveTurns.current?.values() ?? []).reduce(mergeTurn, snapshot));
      }
    } catch {
      if (!controller.signal.aborted && seq === seqRef.current) setTurnError(true);
    } finally {
      if (seq === seqRef.current) pendingLiveTurns.current = null;
    }
  };

  const applyBoardTask = (task: TaskCard, key: string) => {
    if (!task || task.id !== taskIdRef.current || task.session_id !== key) return;
    setBoardTask(current => {
      if (current?.id !== task.id || current.session_id !== key) return task;
      return compareTaskRevision(current, task) >= 0 ? current : task;
    });
  };

  const loadBoardTask = async (id: string, key: string) => {
    taskRequest.current?.abort();
    const controller = new AbortController();
    taskRequest.current = controller;
    try {
      const { task } = await apiFetch<{ task: TaskCard }>(`/tasks/${encodeURIComponent(id)}`, { signal: controller.signal });
      if (!controller.signal.aborted && selectedRef.current === key) applyBoardTask(task, key);
    } catch {
      // A session may outlive its task. The transcript remains usable.
    }
  };

  const loadHistory = async (key: string) => {
    setHistoryError(null); setHistoryLoading(true);
    const seq = ++historySeq.current;
    try {
      const result = await apiFetch<{ messages: Message[]; has_more: boolean }>(
        `/sessions/${encodeURIComponent(key)}/history?limit=${HISTORY_SIZE}&offset=0`,
      );
      if (seq !== historySeq.current) return;
      setMessages(result.messages); setHasOlder(result.has_more);
    } catch (e: unknown) {
      if (seq !== historySeq.current) return;
      setHistoryError(e instanceof Error ? e.message : String(e));
    } finally { if (seq === historySeq.current) setHistoryLoading(false); }
  };

  const loadSession = (key: string, clear = false) => {
    if (clear) {
      setMessages([]); setHasOlder(false); setRuns(EMPTY_RUNS);
    }
    void loadTurns(key, ++seqRef.current);
    void loadHistory(key);
    if (taskIdRef.current) void loadBoardTask(taskIdRef.current, key);
  };

  useEffect(() => {
    selectedRef.current = selected;
    taskIdRef.current = taskId;
    setMessages([]); setRuns(EMPTY_RUNS); setBoardTask(null); setHasOlder(false); setHistoryError(null);
    if (selected) loadSession(selected);
    return () => {
      ++historySeq.current;
      ++seqRef.current;
      taskRequest.current?.abort();
      turnRequest.current?.abort();
      pendingLiveTurns.current = null;
    };
  }, [selected, taskId]);

  const loadOlder = async () => {
    if (!selected || historyLoading || !hasOlder) return;
    const seq = ++historySeq.current;
    setHistoryLoading(true);
    try {
      const result = await apiFetch<{ messages: Message[]; has_more: boolean }>(
        `/sessions/${encodeURIComponent(selected)}/history?limit=${HISTORY_SIZE}&offset=${messages.length}`,
      );
      if (seq !== historySeq.current) return;
      setMessages((current) => [...result.messages, ...current]);
      setHasOlder(result.has_more);
    } catch (e: unknown) { if (seq === historySeq.current) setHistoryError(e instanceof Error ? e.message : String(e)); }
    finally { if (seq === historySeq.current) setHistoryLoading(false); }
  };

  const refreshAll = () => { void refetch(); if (selected) loadSession(selected); };

  useWsSubscribe(taskId ? ["sessions", "tasks"] : ["sessions"], (event) => {
    const key = selectedRef.current;
    if (event.type === "task_transitioned" || event.type === "task_updated") {
      if (key) applyBoardTask(event.payload as TaskCard, key);
      return;
    }
    const payload = event.payload as TurnRun | undefined;
    if (event.type === "session_reset") {
      void refetch();
      if (key && key === payload?.session_key) loadSession(key, true);
      return;
    }
    if (!payload?.event_id || !payload.session_key || !payload.updated_at) return;
    const terminal = TERMINAL.has(payload.status);
    if (payload.status === "accepted" || payload.started_at === payload.updated_at || terminal) void refetch();
    if (key && key === payload.session_key) {
      if (pendingLiveTurns.current) {
        const pending = pendingLiveTurns.current.get(payload.event_id);
        if (!pending || (!TERMINAL.has(pending.status) && (terminal || pending.updated_at < payload.updated_at))) {
          pendingLiveTurns.current.set(payload.event_id, payload);
        }
      }
      setRuns(current => mergeTurn(current, payload));
      if (terminal) {
        void loadHistory(key);
        if (runs.active_has_more) void loadTurns(key, ++seqRef.current);
      }
    }
  }, ["session_turn_updated", "session_reset", "task_transitioned", "task_updated"], () => {
    void refetch();
    if (selectedRef.current) loadSession(selectedRef.current);
  });

  const resetSession = async () => {
    if (!selected) return;
    const ok = await confirm({ title: t("resetTitle"), message: t("resetMessage", { key: selected }),
      confirmLabel: t("reset"), destructive: true });
    if (!ok) return;
    const done = await runMutation(
      () => apiFetch(`/sessions/${encodeURIComponent(selected)}`, { method: "DELETE" }),
      { success: t("resetSuccess"), error: t("resetFailed") },
    );
    if (done) {
      void refetch();
      if (selected === selectedRef.current) loadSession(selected, true);
    }
  };

  const sessions = data?.sessions ?? [];
  const currentSelection = selected === selectedRef.current;
  const { turns, active_turns: active } = currentSelection ? runs : EMPTY_RUNS;
  const activeWork = active.filter(turn => turn.status !== "accepted");
  const queuedCount = active.length - activeWork.length;
  const task = boardTask && boardTask.id === taskId && boardTask.session_id === selected ? boardTask : null;
  const question = task && pendingTaskQuestion(task);
  const boardLink = task && `/kanban?task=${encodeURIComponent(task.id)}`;
  const expectedEmptyHistory = taskId && historyError === "not found";

  return (
    <div className="flex flex-col md:flex-row h-full gap-4">
      <div className="w-full md:w-72 md:shrink-0 flex flex-col md:border-r md:pr-4 max-h-72 md:max-h-none">
        <div className="flex gap-2 mb-3">
          <input value={search} onChange={(e) => { setSearch(e.target.value); setListOffset(0); }} placeholder={t("searchPlaceholder")}
            aria-label={t("searchPlaceholder")} className="border rounded px-3 py-1.5 flex-1 min-w-0" />
          <button onClick={refreshAll} aria-label={t("common:refresh")} title={t("common:refresh")}
            className="border rounded px-2 hover:bg-gray-100 shrink-0">
            <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto space-y-1">
          {loading && <div className="text-gray-400 text-sm px-3 py-2">{t("common:loading")}</div>}
          {error && !loading && <div className="text-red-500 text-sm px-3 py-2">
            {isAdmin === false || String(error).includes("403") ? t("common:adminOnly") : t("common:loadFailed", { error })}
          </div>}
          {!loading && !error && sessions.length === 0 && <div className="text-gray-400 text-sm px-3 py-2">{t("empty")}</div>}
          {sessions.map((session) => <button key={session.key} onClick={() => {
            if (selected === session.key) loadSession(session.key);
            else setParams({ session: session.key });
          }}
            className={`w-full text-left px-3 py-2 rounded text-sm ${selected === session.key ? "bg-blue-50 text-blue-700" : "hover:bg-gray-100"}`}>
            <div className="font-medium truncate">{session.key}</div>
            <div className="text-xs text-gray-500">{t("messageCount", { count: session.message_count,
              time: relativeTime(session.updated_at, t("unknownTime")) })}</div>
          </button>)}
        </div>
        {(data?.total ?? 0) > PAGE_SIZE && <div className="flex justify-between items-center pt-2 text-xs text-gray-500">
          <button disabled={listOffset === 0} onClick={() => setListOffset(Math.max(0, listOffset - PAGE_SIZE))}
            className="p-1 disabled:opacity-30" aria-label={t("common:previous")}><ChevronLeft size={16} /></button>
          <span>{listOffset + 1}-{Math.min(listOffset + sessions.length, data?.total ?? 0)} / {data?.total}</span>
          <button disabled={!data?.has_more} onClick={() => setListOffset(listOffset + PAGE_SIZE)}
            className="p-1 disabled:opacity-30" aria-label={t("common:next")}><ChevronRight size={16} /></button>
        </div>}
      </div>

      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        {selected && <div className="flex items-center gap-2 border-b pb-2 mb-2">
          <div className="min-w-0 flex-1"><div className="font-medium text-sm truncate">{selected}</div>
            <div className="text-xs text-gray-400">{t("turnCount", { count: turns.length })}</div></div>
          <button onClick={resetSession} disabled={isAdmin === false}
            className="flex items-center gap-1 text-xs border rounded px-2 py-1 text-red-600 hover:bg-red-50 disabled:opacity-40">
            <RotateCcw size={13} /> {t("reset")}
          </button>
        </div>}
        {task && boardLink && <div className={question
          ? "mb-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm"
          : "mb-2 flex flex-wrap items-center gap-x-3 text-sm"}>
          {question && <p role="status" className="mb-1 font-medium text-amber-900">{t("status.waiting_clarification")}</p>}
          {!question && task.status === "queued" && <span role="status" className="text-gray-600">
            {t(task.dispatch_after_ms ? "taskDispatchRetry" : "taskQueued")}
          </span>}
          <Link to={boardLink} className="font-medium text-blue-700 hover:underline">
            {t(question ? "answerOnBoard" : "viewTask")}
          </Link>
        </div>}
        {active.length > 0 && <div aria-label={t("activeTurns")} aria-live="polite"
          className="max-h-32 overflow-y-auto border border-blue-100 bg-blue-50 rounded-md px-3 py-2 mb-3 space-y-1 text-sm">
          {activeWork.map(turn => <div key={turn.event_id} className="flex flex-wrap gap-x-2 items-baseline">
            <span className="font-medium text-blue-900">{t(`status.${turn.status}`, { defaultValue: turn.status })}</span>
            {turn.current_tool && <span className="text-blue-800 break-all">{t("currentTool", { name: turn.current_tool })}</span>}
          </div>)}
          {queuedCount > 0 && <p className="text-blue-800">{t(runs.active_has_more ? "queuedAtLeast" : "queuedRuns", { count: queuedCount })}</p>}
          {queuedCount === 0 && runs.active_has_more && <p className="text-blue-800">{t("moreActiveRuns")}</p>}
        </div>}
        {currentSelection && turnError && <p className="mb-2 text-sm text-red-600">{t("turnsFailed")}</p>}
        <div className="flex-1 overflow-y-auto space-y-3 pr-1">
          {selected && currentSelection && hasOlder && <button onClick={loadOlder} disabled={historyLoading}
            className="mx-auto flex items-center gap-1 text-xs text-blue-600 hover:underline disabled:opacity-50">
            <History size={13} /> {historyLoading ? t("common:loading") : t("loadOlder")}
          </button>}
          {currentSelection && expectedEmptyHistory && <p className="mt-10 text-center text-sm text-gray-500">{t("taskHistoryEmpty")}</p>}
          {currentSelection && historyError && !expectedEmptyHistory && <div className="text-red-500 text-sm text-center mt-10">
            {String(historyError).includes("403") ? t("common:adminOnly") : t("historyFailed", { error: historyError })}
          </div>}
          {currentSelection && !historyError && messages.map((message, index) => message.internal ? (
            <details key={index} className="mx-auto w-full max-w-[90%] text-xs">
              <summary className="cursor-pointer text-gray-500 hover:text-gray-700 py-1">
                {message.role === "tool" ? t("toolResult", { name: message.name || t("unknownTool") }) : t("toolCall", { name: message.name || t("unknownTool") })}
              </summary>
              <div className="whitespace-pre-wrap break-words bg-gray-50 border rounded p-2 mt-1 font-mono">{message.content || t("emptyContent")}</div>
            </details>
          ) : <div key={index} className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}>
            <div className={`max-w-[85%] md:max-w-[75%] rounded-lg px-4 py-2 text-sm ${message.role === "user" ? "bg-blue-600 text-white" : "bg-gray-100 text-gray-800"}`}>
              <MarkdownContent content={message.content} />
            </div>
          </div>)}
          {!selected && <div className="text-gray-400 text-center mt-20">{t("selectHint")}</div>}
        </div>
        {selected && turns.length > 0 && <details className="border-t pt-2 mt-2 text-xs">
          <summary className="cursor-pointer text-gray-500">{t("turnLedger")}</summary>
          <div className="mt-2 max-h-40 overflow-y-auto space-y-1">{turns.map((turn) => {
            const asked = turn.status === "incomplete" && turn.error === "awaiting_clarification";
            return (
            <div key={turn.event_id} className="flex gap-2 items-start bg-gray-50 rounded p-2">
              <span className={`rounded px-1.5 ${turn.status === "completed" ? "bg-green-100 text-green-700" : TERMINAL.has(turn.status) && !asked ? "bg-red-100 text-red-700" : "bg-blue-100 text-blue-700"}`}>{asked ? t("clarificationAsked") : t(`status.${turn.status}`, { defaultValue: turn.status })}</span>
              <span className="flex-1 break-words min-w-0">{turn.current_tool || (!asked && turn.error) || turn.event_id}</span>
              <span className="text-gray-400 shrink-0">{dateTime(turn.created_at)}</span>
            </div>);
          })}</div>
        </details>}
      </div>
    </div>
  );
}

function MarkdownContent({ content }: { content: string }) {
  const parts = content.split(/(```[\s\S]*?```)/g);
  return <div className="space-y-2 break-words">{parts.filter(Boolean).map((part, index) => {
    if (part.startsWith("```") && part.endsWith("```")) {
      const body = part.slice(3, -3).replace(/^[^\n]*\n/, "");
      return <pre key={index} className="overflow-x-auto rounded bg-gray-900 text-gray-100 p-3 text-xs"><code>{body}</code></pre>;
    }
    return <div key={index} className="whitespace-pre-wrap">{part}</div>;
  })}</div>;
}
