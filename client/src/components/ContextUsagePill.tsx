import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Info, X } from "lucide-react";
import { useAnchoredFloating } from "@/lib/use-anchored-floating";
import type { estimateSendCost } from "@/lib/token-estimate";
import { useContextUsage } from "@/lib/use-context-usage";
import type { ContextInfo } from "@/lib/types";

/**
 * Context-usage ring + popover for the Composer footer.
 * Reads runtime snapshots independently of the popover's visibility. Polls
 * during execution and refreshes on turn/model changes and window activation.
 */

/** Adaptive token formatting: ≥100万 → 万, else K. */
function fmtToken(t: number, useWan: boolean): string {
  if (useWan) {
    const wan = t / 10000;
    return `${Number.isInteger(wan) ? wan : wan.toFixed(1)}万`;
  }
  if (t >= 1000) return `${(t / 1000).toFixed(1)}K`;
  return String(t);
}

function fmtPercent(pct: number): string {
  if (pct > 0 && pct < 0.1) return "<0.1%";
  return `${Number(pct.toFixed(1))}%`;
}

interface CategoryRow {
  key: string;
  label: string;
  tokens: number;
  detail?: string;
}

function buildRows(ctx: ContextInfo): CategoryRow[] {
  const cats = ctx.usageCategories ?? [];
  const skills = cats.find((c) => c.label === "Skills");
  const workflows = cats.find((c) => c.label === "Workflows");
  const mcp = cats.find((c) => c.label === "MCP servers");
  const rows: CategoryRow[] = [
    { key: "system", label: "系统指令", tokens: ctx.systemPromptTokens, detail: "模型的系统提示词与行为规则" },
    { key: "tools", label: "工具", tokens: ctx.toolDefinitionsTokens, detail: "模型可调用工具的说明与参数定义，含协作工具" },
    { key: "messages", label: "对话记录", tokens: ctx.messageTokens, detail: "对话消息、工具返回和注入的上下文内容" },
    { key: "mcp", label: "连接器", tokens: mcp?.tokens ?? 0, detail: "已连接服务的目录与说明" },
    { key: "skills", label: "技能", tokens: (skills?.tokens ?? 0) + (workflows?.tokens ?? 0), detail: "可用技能与工作流的目录说明" },
  ];
  // 分类估算可能重叠。超出已用量时按比例缩放，保留小数以免改变色段的总宽度。
  // 分类合计不足已用量时，仅在进度条保留中性差额色段，保持总体用量准确。
  const known = rows.reduce((s, r) => s + r.tokens, 0);
  if (known > ctx.used) {
    const scale = ctx.used / known;
    for (const row of rows) row.tokens *= scale;
  }
  if (known < ctx.used) {
    rows.push({ key: "other", label: "未分类", tokens: ctx.used - known, detail: "总用量与已知分类估算之间的差额" });
  }
  return rows;
}

export function ContextUsagePill({ sessionId, active = false, onRefreshSignal, estimate, showPlaceholder = false }: { sessionId?: string; active?: boolean; onRefreshSignal?: unknown; estimate?: ReturnType<typeof estimateSendCost>; showPlaceholder?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const { ctx, usage } = useContextUsage(sessionId, active, open, onRefreshSignal);
  const { style } = useAnchoredFloating(triggerRef, popoverRef, open, { align: "end", width: 280 });
  const close = () => { setOpen(false); triggerRef.current?.focus(); };

  useEffect(() => {
    setOpen(false);
  }, [sessionId]);

  useEffect(() => {
    if (!open) return;
    popoverRef.current?.focus();
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !popoverRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); triggerRef.current?.focus(); } };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!ctx?.total && !estimate && !showPlaceholder) return null;

  const pct = ctx?.usagePct ?? 0;
  const useWan = (ctx?.total ?? 0) >= 1_000_000;
  const rows = ctx ? buildRows(ctx).map((row) => ({
    ...row,
    percent: (row.tokens / ctx.total) * 100,
  })) : [];
  const cacheHit =
    usage && usage.inputTokens > 0
      ? `${((usage.cachedReadTokens / usage.inputTokens) * 100).toFixed(1)}%`
      : "—";

  // Ring SVG params
  const r = 7;
  const c = 2 * Math.PI * r;
  const offset = c - (Math.min(pct, 100) / 100) * c;

  return (
    <div className="context-usage" ref={ref}>
      <button
        type="button"
        ref={triggerRef}
        aria-label={ctx ? `上下文已使用 ${pct}%` : estimate ? "上下文与用量详情" : "上下文用量暂不可用"}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={"context-usage__pill" + (open ? " context-usage__pill--open" : "") + (pct >= 60 || estimate?.severity !== "ok" && estimate ? " context-usage__pill--attention" : "")}
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}
        title={ctx ? `${pct}% · ${fmtToken(ctx.used, useWan)} / ${fmtToken(ctx.total, useWan)} 上下文已使用` : estimate ? `本地估算：约 ${estimate.newTokens} token，非计费结果` : sessionId ? "尚未获得此会话的上下文用量" : "发送首条消息后显示上下文用量"}
      >
        {ctx || !estimate ? <svg width="18" height="18" viewBox="0 0 18 18" className="context-usage__ring" aria-hidden="true">
          <circle cx="9" cy="9" r={r} fill="none" className="context-usage__ring-track" />
          {ctx && <circle
            cx="9" cy="9" r={r} fill="none"
            className="context-usage__ring-progress"
            strokeDasharray={c}
            strokeDashoffset={offset}
          />}
        </svg> : <Info size={15} />}
        {pct >= 60 && <span className="context-usage__pill-text">{pct}%</span>}
      </button>
      {open && createPortal(
        <div style={style} ref={popoverRef} role="dialog" aria-label="上下文详情" tabIndex={-1} className="context-usage__popover" onClick={(e) => e.stopPropagation()}>
          <div className="context-usage__popover-header">
            <span className="context-usage__popover-title">上下文用量</span>
            <button type="button" className="context-usage__close" aria-label="关闭上下文用量" onClick={close}><X size={15} /></button>
          </div>
          {!ctx && !estimate && <p className="context-usage__estimate">{sessionId ? "尚未获得此会话的上下文用量。取得数据后会自动更新。" : "发送首条消息后显示此会话的上下文用量。"}</p>}
          {!ctx && estimate && <p className="context-usage__estimate">本次输入约 {estimate.newTokens.toLocaleString()} token。仅为本地估算，非计费结果。</p>}
          {ctx && <><div className="context-usage__summary">
            <strong className="context-usage__percent">{fmtPercent((ctx.used / ctx.total) * 100)}</strong>
            <span className="context-usage__popover-summary">已使用 {fmtToken(ctx.used, useWan)} / {fmtToken(ctx.total, useWan)}</span>
          </div>
          <div className="context-usage__bar" aria-hidden="true">
            {rows.filter((row) => row.percent > 0).map((row) => (
              <span
                key={row.key}
                className={`context-usage__bar-segment context-usage__color--${row.key}`}
                style={{ width: `${row.percent}%` }}
              />
            ))}
          </div>
          <ul className="context-usage__rows">
            {rows.filter((r) => r.key !== "other").map((r) => (
              <li key={r.key} className="context-usage__row" title={r.detail}>
                <span className={`context-usage__swatch context-usage__color--${r.key}`} />
                <span className="context-usage__row-label">
                  {r.label}
                </span>
                <span className="context-usage__row-value">
                  {fmtPercent(r.percent)}
                </span>
              </li>
            ))}
          </ul>
          <div className="context-usage__footer"><span>平均缓存命中率</span><span className="context-usage__footer-value">{cacheHit}</span></div>
          </>}
        </div>, document.body
      )}
    </div>
  );
}
