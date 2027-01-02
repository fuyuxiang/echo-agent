import { display, evaluate, type State, type WidgetNode, type SurfaceProps } from "./protocol";

type TableView = { query: string; page: number; sort: { key: string; sign: number } };
function Table({ rows, view, change }: { rows: State[]; view: unknown; change: (v: TableView) => void }) {
  const saved = view as Partial<TableView> | undefined;
  const query = typeof saved?.query === "string" ? saved.query : "";
  const page = Number.isSafeInteger(saved?.page) ? Math.max(0, saved!.page!) : 0;
  const sort = {
    key: typeof saved?.sort?.key === "string" ? saved.sort.key : "",
    sign: saved?.sort?.sign === -1 ? -1 : 1,
  };
  const go = (page: number) => change({ query, page, sort });
  const keys = Array.from(new Set(rows.flatMap((row) => Object.keys(row)))).slice(0, 64);
  const matching = rows.filter(
    (row) => !query || keys.some((key) => display(row[key]).toLowerCase().includes(query.toLowerCase())),
  );
  if (sort.key)
    matching.sort(
      (x, y) => sort.sign * display(x[sort.key]).localeCompare(display(y[sort.key]), "zh", { numeric: true }),
    );
  const offset = Math.min(page, Math.max(0, Math.ceil(matching.length / 10) - 1)) * 10;
  return (
    <div className="gui-table">
      <div className="gui-row">
        <input
          aria-label="筛选表格"
          type="search"
          placeholder="筛选…"
          value={query}
          onChange={(e) => {
            change({ query: e.target.value, page: 0, sort });
          }}
        />
        <small>{matching.length} 条</small>
      </div>
      <div style={{ overflow: "auto" }}>
        <table>
          <thead>
            <tr>
              {keys.map((k) => (
                <th key={k}>
                  <button
                    type="button"
                    onClick={() => {
                      change({ query, page: 0, sort: { key: k, sign: k === sort.key ? -sort.sign : 1 } });
                    }}
                  >
                    {k}
                    {sort.key === k ? (sort.sign === 1 ? " ↑" : " ↓") : " ↕"}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matching.slice(offset, offset + 10).map((row, i) => (
              <tr key={i}>
                {keys.map((k) => (
                  <td key={k}>{display(row[k])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {matching.length > 10 && (
        <div className="gui-row">
          <button disabled={!offset} onClick={() => go(offset / 10 - 1)}>
            上一页
          </button>
          <small>
            {offset / 10 + 1} / {Math.ceil(matching.length / 10)}
          </small>
          <button disabled={offset + 10 >= matching.length} onClick={() => go(offset / 10 + 1)}>
            下一页
          </button>
        </div>
      )}
    </div>
  );
}

function Chart({ rows, kind }: { rows: State[]; kind?: string }) {
  const points = rows
    .slice(0, 200)
    .map(({ label, value }) => ({ label: display(label), value: Number(value) }))
    .filter((d) => Number.isFinite(d.value));
  const max = Math.max(0, ...points.map((p) => p.value));
  const min = Math.min(0, ...points.map((p) => p.value));
  const x = (i: number) => 12 + ((i + 0.5) * 456) / points.length;
  const y = (n: number) => 165 - ((n - min) * 145) / (max - min || 1);
  const color = (i: number) => "hsl(" + ((168 + i * 67) % 360) + " 58% 43%)";
  const total = points.reduce((t, p) => t + Math.max(0, p.value), 0);
  let offset = 0;
  return (
    <div className="gui-chart">
      <svg viewBox="0 0 480 185" role="img" aria-label="数据图表">
        {kind !== "pie" && <line x1={6} x2={474} y1={y(0)} y2={y(0)} stroke="currentColor" opacity={0.25} />}
        {kind === "line" && (
          <polyline
            points={points.map((p, i) => [x(i), y(p.value)].join(",")).join(" ")}
            fill="none"
            stroke={color(0)}
            strokeWidth={2}
          />
        )}
        {points.map((p, i) => {
          const w = Math.min(64, 310 / points.length);
          const portion = (Math.max(0, p.value) / (total || 1)) * 100;
          const start = offset;
          offset += portion;
          return (
            <g key={i} fill={color(0)}>
              <title>
                {p.label} · {p.value}
              </title>
              {kind === "pie" ? (
                <circle
                  cx="240"
                  cy="92"
                  r="70"
                  pathLength="100"
                  fill="none"
                  stroke={color(i)}
                  strokeWidth="34"
                  strokeDasharray={[portion, 100 - portion].join(" ")}
                  strokeDashoffset={-start}
                  transform="rotate(-90 240 92)"
                />
              ) : kind === "line" ? (
                <circle cx={x(i)} cy={y(p.value)} r={3} />
              ) : (
                <rect
                  x={x(i) - w / 2}
                  y={Math.min(y(0), y(p.value))}
                  width={w}
                  height={Math.abs(y(0) - y(p.value))}
                  rx={2}
                />
              )}
            </g>
          );
        })}
      </svg>
      <div className="gui-row">
        {points.map((p, i) => (
          <span key={i}>
            <span style={{ color: color(kind === "pie" ? i : 0) }}>● </span>
            {p.label} {p.value}
          </span>
        ))}
      </div>
    </div>
  );
}

export function Declarative({ spec, state, onState, onPrompt }: SurfaceProps) {
  function render(node: WidgetNode, index: string): React.ReactNode {
    const { type, key = "", label, min, max, step } = node;
    const value = (v: unknown) => evaluate(v, state);
    if (node.visible !== undefined && !value(node.visible)) return null;
    const text = display(value(node.value ?? label ?? ""));
    const current = state[key] ?? value(node.value) ?? "";
    const set = (v: unknown) => onState({ ...state, [key]: v });
    switch (type) {
      case "card":
      case "column":
      case "grid":
      case "row":
        return (
          <div
            key={index}
            className={"gui-" + type}
            style={
              type === "grid"
                ? {
                    gridTemplateColumns:
                      "repeat(" + Math.min(6, Math.max(1, Number(node.columns) || 2)) + ",minmax(0,1fr))",
                  }
                : undefined
            }
          >
            {label && <strong>{label}</strong>}
            {node.children?.map((child, i) => render(child, index + "." + i))}
          </div>
        );
      case "title":
        return (
          <strong key={index} className="gui-title">
            {text}
          </strong>
        );
      case "text":
        return (
          <div key={index} style={{ whiteSpace: "pre-wrap" }}>
            {text}
          </div>
        );
      case "divider":
        return <hr key={index} />;
      case "badge":
        return (
          <span key={index} className="gui-badge">
            {text}
          </span>
        );
      case "metric":
        return (
          <div key={index} className="gui-metric">
            <small>{label}</small>
            <strong>{text}</strong>
          </div>
        );
      case "button":
        return (
          <button
            key={index}
            type="button"
            onClick={() => {
              if (node.set)
                onState({
                  ...state,
                  ...Object.fromEntries(Object.entries(node.set).map(([k, v]) => [k, value(v)])),
                });
              if (node.prompt) onPrompt(display(value(node.prompt)));
            }}
          >
            {label || text}
          </button>
        );
      case "chart":
      case "table": {
        const data = valueRows(node.rows, state);
        return (
          <div key={index}>
            {label && <strong>{label}</strong>}
            {type === "chart" ? (
              <Chart rows={data} kind={node.kind} />
            ) : (
              <Table
                rows={data}
                view={state["table:" + index]}
                change={(v) => onState({ ...state, ["table:" + index]: v })}
              />
            )}
          </div>
        );
      }
      case "checkbox":
        return (
          <label key={index} className="gui-row">
            <input type="checkbox" checked={!!current} onChange={(e) => set(e.target.checked)} />
            {label}
          </label>
        );
      case "input":
      case "slider":
      case "number":
      case "select":
      case "textarea":
        return (
          <label key={index} className="gui-field">
            <span>
              {label || key}
              {type === "slider" && <b> {display(current)}</b>}
            </span>
            {type === "select" ? (
              <select value={display(current)} onChange={(e) => set(e.target.value)}>
                <option value="">请选择</option>
                {node.options?.map((o) => (
                  <option key={o}>{o}</option>
                ))}
              </select>
            ) : type === "textarea" ? (
              <textarea value={display(current)} onChange={(e) => set(e.target.value)} />
            ) : (
              <input
                type={type === "slider" ? "range" : type === "number" ? "number" : "text"}
                min={min}
                max={max}
                step={step}
                value={display(current)}
                onChange={(e) =>
                  set(type === "input" || !e.target.value ? e.target.value : e.target.valueAsNumber)
                }
              />
            )}
          </label>
        );
      default:
        throw Error("未知组件");
    }
  }
  return spec.mode === "declarative" ? <div className="gui-surface">{render(spec.content, "0")}</div> : null;
}

function valueRows(rows: WidgetNode["rows"], state: State) {
  const data = typeof rows === "string" ? evaluate(rows, state) : rows;
  if (!Array.isArray(data)) throw Error("缺少数据行");
  return data.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, evaluate(v, state)])));
}
