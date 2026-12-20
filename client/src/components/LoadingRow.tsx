import { useEffect, useRef, useState } from "react";
import { formatProcessDuration } from "@/lib/execution-process";
import { WaitingIndicator } from "./WaitingIndicator";

const REQUEST_DURATION_MS = 1_500;

/**
 * The same compact status is used before output arrives and for replies
 * that stream text without a separate execution record.
 */
export function LoadingRow({ startedAt, writing = false, showElapsed = true }: {
  startedAt?: number;
  writing?: boolean;
  showElapsed?: boolean;
}) {
  const origin = useRef(Date.now());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const update = () => {
      if (document.visibilityState === "hidden") return;
      setNow(Date.now());
    };
    const timer = window.setInterval(update, 500);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  const elapsed = Math.max(0, now - (startedAt ?? origin.current));
  const phase = writing ? "正在生成回复" : elapsed < REQUEST_DURATION_MS
    ? "正在请求模型"
    : "正在等待模型响应";

  return (
    <div className={`msg-progress-row ${writing ? "msg__writing" : "msg__loading"}`}>
      <WaitingIndicator />
      <span className="msg__loading-main" role="status">{phase}</span>
      {showElapsed && <span className="execution-process__meta">已用时 {formatProcessDuration(elapsed, { spaced: true })}</span>}
    </div>
  );
}
