import { useEffect, useRef, useState } from "react";
import { automationRunResult, type AutomationRunResult } from "@/lib/agent-client";
import type { AutomationRunRecord } from "@/lib/types";
import { runBusy } from "./task-presentation";

/** One occurrence owns every request, timer and result, even in a reused chat. */
export function useRunPreview(run?: AutomationRunRecord) {
  const id = run?.id;
  const sessionId = run?.sessionId;
  const finishedAt = run?.finishedAt;
  const busy = Boolean(run && runBusy(run));
  const [reload, setReload] = useState(0);
  const owner = JSON.stringify([id, sessionId, run?.promptId]);
  const version = JSON.stringify([owner, run?.status, finishedAt, busy, run?.completionPending, reload]);
  const [snapshot, setSnapshot] = useState<{
    owner?: string; version?: string; result: AutomationRunResult | null; error: string;
  }>({ result: null, error: "" });
  const previous = useRef<{ owner?: string; busy: boolean }>({ busy: false });

  useEffect(() => {
    const wasBusy = previous.current.owner === owner && previous.current.busy;
    previous.current = { owner, busy };
    let active = true;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finished = Date.parse(finishedAt ?? "");
    // A terminal event can precede the final disk flush. Reconcile that brief
    // handoff without polling old historical records indefinitely.
    let finalReads = !busy && (wasBusy || Number.isFinite(finished) && Date.now() - finished < 10_000) ? 2 : 0;
    if (!id || !sessionId) {
      setSnapshot({ owner, version, result: null, error: "" });
      return;
    }
    setSnapshot(current => ({
      owner, result: current.owner === owner ? current.result : null, error: "",
    }));

    const schedule = () => {
      if (!active || !busy && finalReads <= 0) return;
      const wait = busy ? 2_000 : 750;
      timer = setTimeout(() => {
        if (document.visibilityState === "hidden") { schedule(); return; }
        if (!busy) finalReads--;
        void read();
      }, wait);
    };
    const read = async () => {
      if (!active || inFlight) return;
      clearTimeout(timer);
      inFlight = true;
      try {
        const result = await automationRunResult(id);
        if (active) setSnapshot(current => {
          if (current.version === version && !current.error
            && current.result?.text === result.text && current.result.truncated === result.truncated
            && JSON.stringify(current.result.progress) === JSON.stringify(result.progress)) return current;
          return { owner, version, result, error: "" };
        });
      } catch (error) {
        if (active) setSnapshot(current => ({ owner, version,
          result: current.owner === owner ? current.result : null,
          error: String(error).replace(/^Error:\s*/, "") }));
      } finally {
        inFlight = false;
        schedule();
      }
    };
    const refreshVisible = () => { if (document.visibilityState !== "hidden") void read(); };
    window.addEventListener("focus", refreshVisible);
    document.addEventListener("visibilitychange", refreshVisible);
    void read();
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener("focus", refreshVisible);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [id, sessionId, owner, version, busy, finishedAt]);

  const sameRun = snapshot.owner === owner;
  return {
    result: sameRun ? snapshot.result : null,
    error: snapshot.version === version ? snapshot.error : "",
    loading: Boolean(id && sessionId && snapshot.version !== version),
    terminalResultLoaded: Boolean(run && !busy && !run.completionPending &&
      (!sessionId || (snapshot.version === version && snapshot.result && !snapshot.error))),
    retry: () => setReload(value => value + 1),
  };
}
