import { useEffect, useRef, useState } from "react";
import { formatProcessDuration } from "@/lib/execution-process";
import { WaitingIndicator } from "./WaitingIndicator";
import type { ChatMessage } from "@/stores/session-store";

const REQUEST_DURATION_MS = 1_500;

export function modelRetryLabel(retry: NonNullable<ChatMessage["modelRetry"]>, now: number) {
  const reconnecting = retry.kind === "chat_stream_interrupted" || (retry.kind === "http" && !retry.statusCode);
  const reason = retry.statusCode === 429 ? "模型请求受限"
    : reconnecting ? retry.statusCode === 504 ? "模型响应超时" : "模型连接中断"
      : retry.statusCode && retry.statusCode >= 500 ? "模型服务暂不可用"
        : retry.kind === "idle_timeout" ? "模型响应超时" : "模型响应异常";
  const seconds = Math.ceil(((retry.nextAttemptAt ?? now) - now) / 1000);
  const attempt = retry.maxRetries ? `${retry.attempt}/${retry.maxRetries}` : `第 ${retry.attempt} 次`;
  const action = reconnecting ? "重连" : "重试";
  return `${reason} · ${seconds > 0 ? `${seconds} 秒后${action}` : `正在${action}`}（${attempt}）`;
}

/**
 * The same compact status is used before output arrives and for replies
 * that stream text without a separate execution record.
 */
export function LoadingRow({ startedAt, writing = false, showElapsed = true, modelRetry }: {
  startedAt?: number;
  writing?: boolean;
  showElapsed?: boolean;
  modelRetry?: ChatMessage["modelRetry"];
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
  const phase = modelRetry ? modelRetryLabel(modelRetry, now) : writing ? "正在生成回复" : elapsed < REQUEST_DURATION_MS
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
