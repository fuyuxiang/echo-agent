import type { ToolCallContent } from "./types";

const MAX_LIVE_INFO_RESULT_CHARS = 65_536;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Native live-information results can arrive only in MCP rawOutput. */
export function liveInfoToolContent(raw: unknown): ToolCallContent[] | undefined {
  const result = record(raw);
  const name = result?.tool_name;
  if (result?.type !== "MCP" || result.server_name !== "echoagent-live-info"
    || (name !== "weather_forecast" && name !== "search_web"
      && name !== "echoagent-live-info__weather_forecast" && name !== "echoagent-live-info__search_web")
    || result.is_error === true) return;
  const text = record(result.output)?.OkayOutput;
  if (typeof text === "string" && text.trim() && text.length <= MAX_LIVE_INFO_RESULT_CHARS) {
    return [{ type: "text", text }];
  }
}

function textField(value: unknown, limit = 100): string | undefined {
  return typeof value === "string" ? value.trim().slice(0, limit) || undefined : undefined;
}

function celsius(value: unknown): string | undefined {
  const text = typeof value === "number" ? String(value) : textField(value);
  return text && /^-?\d{1,3}(?:\.\d{1,2})?$/.test(text) ? `${text}°C` : undefined;
}

const conditions: Readonly<Record<string, string>> = {
  sunny: "晴", clear: "晴", "partly cloudy": "局部多云", cloudy: "多云",
  overcast: "阴", mist: "薄雾", fog: "雾", "light rain": "小雨",
  "moderate rain": "中雨", "heavy rain": "大雨", "light snow": "小雪",
};

function parseLiveInfo(text: string): Record<string, unknown> | undefined {
  if (text.length > MAX_LIVE_INFO_RESULT_CHARS || !text.trimStart().startsWith("{")) return;
  try { return record(JSON.parse(text)); }
  catch { return; }
}

export function formatWeatherResult(text: string): { location?: string; current?: string; forecasts: string[]; source?: string } | undefined {
  const value = parseLiveInfo(text);
  if (!value || !(typeof value.requested_location === "string" || typeof value.resolved_location === "string")) return;

  const current = record(value.current);
  const condition = textField(current?.description);
  const observation = [
    condition && (Object.prototype.hasOwnProperty.call(conditions, condition.toLowerCase()) ? conditions[condition.toLowerCase()] : condition),
    celsius(current?.temperature_celsius),
  ].filter(Boolean).join(" · ");
  const forecasts = Array.isArray(value.forecast) ? value.forecast.slice(0, 3).flatMap(day => {
    const item = record(day);
    const date = textField(item?.date);
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    const low = celsius(item?.minimum_celsius);
    const high = celsius(item?.maximum_celsius);
    if (!low && !high) return [];
    return [`${date} · ${low && high ? `${low} 至 ${high}` : low ? `最低 ${low}` : `最高 ${high}`}`];
  }) : [];
  if (!observation && !forecasts.length) return;
  return {
    location: textField(value.resolved_location) ?? textField(value.requested_location),
    current: observation || undefined,
    forecasts,
    source: textField(value.source),
  };
}

export function formatWebSearchResult(text: string) {
  const value = parseLiveInfo(text);
  if (typeof value?.query !== "string" || !Array.isArray(value.results)) return;
  return {
    query: textField(value.query, 200),
    sources: value.results.slice(0, 10).flatMap(entry => {
      const item = record(entry);
      const title = textField(item?.title, 200);
      const href = textField(item?.url, 2_048);
      if (!title || !href) return [];
      try {
        const link = new URL(href);
        if (!["http:", "https:"].includes(link.protocol) || link.username || link.password) return [];
        return [{ title, href: link.href, host: link.hostname, snippet: textField(item?.snippet, 300) }];
      } catch { return []; }
    }),
  };
}
