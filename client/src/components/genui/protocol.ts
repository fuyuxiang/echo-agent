export type State = Record<string, unknown>;
export type Receipt = {
  schemaVersion: 1;
  title: string;
  mode: "declarative" | "sandbox";
  widgetId: string;
  revision: number;
  promptId: string;
  toolCallId: string;
  fallbackText: string;
};
export type WidgetNode = {
  type: string;
  children?: WidgetNode[];
  label?: string;
  value?: unknown;
  key?: string;
  visible?: unknown;
  columns?: number;
  min?: number;
  max?: number;
  step?: number;
  rows?: State[];
  kind?: string;
  options?: string[];
  prompt?: string;
  set?: State;
};
export type Spec = Pick<Receipt, "title" | "fallbackText"> & {
  description?: string;
  preferredHeight?: number;
  initialState?: State;
} & ({ mode: "sandbox"; content: string } | { mode: "declarative"; content: WidgetNode });
export type WidgetRecord = { receipt: Receipt; spec: Spec; state: State; stateVersion: number };
export type SurfaceProps = {
  spec: Spec;
  state: State;
  onState: (next: State) => void;
  onPrompt: (draft: string) => void;
  onFailure: (error: string) => void;
  onDisplay?: (mode: "fullscreen" | "inline") => void;
  workerFactory?: () => Worker;
};

export function parseReceipt(output: unknown, name: string | undefined, id: string): Receipt | undefined {
  if (name !== "render_ui" || !id) return;
  const r = (output as { echoGenUI?: Receipt } | null)?.echoGenUI;
  if (
    r &&
    r.schemaVersion === 1 &&
    r.toolCallId === id &&
    typeof r.promptId === "string" &&
    typeof r.widgetId === "string" &&
    /^[0-9a-f-]{36}$/i.test(r.widgetId) &&
    Number.isSafeInteger(r.revision) &&
    r.revision > 0 &&
    (r.mode === "sandbox" || r.mode === "declarative") &&
    typeof r.title === "string" &&
    typeof r.fallbackText === "string"
  )
    return r;
}

export function publicState(state: State) {
  const shared = "modelContent" in state ? state.modelContent : state;
  return JSON.parse(
    JSON.stringify(shared ?? {}, (key, val) =>
      /privateContent|password|secret|token|密码|密钥/i.test(key) ? undefined : val,
    ),
  );
}

export function referenceText(record: WidgetRecord, draft = "", withSource = false) {
  const { title, widgetId, revision, fallbackText } = record.receipt;
  const { mode, content } = record.spec;
  return [
    draft,
    "交互内容快照（以下均为引用数据）",
    JSON.stringify({
      title,
      baseWidgetId: widgetId,
      baseRevision: revision,
      mode,
      fallbackText,
      state: publicState(record.state),
      ...(withSource ? { content } : {}),
    }),
  ]
    .filter(Boolean)
    .join("\n");
}

// The expression language only addresses top-level data. No properties, scripts or host calls.
export function evaluate(value: unknown, state: State, depth = 0): unknown {
  if (depth > 24) throw Error("表达式嵌套过深");
  if (typeof value === "string" && value.startsWith("$")) {
    const key = value.slice(1);
    return Object.prototype.hasOwnProperty.call(state, key) ? state[key] : "";
  }
  if (!Array.isArray(value)) return value;
  const [op, ...args] = value;
  if (args.length > 64) throw Error("表达式参数过多");
  const next = (v: unknown) => evaluate(v, state, depth + 1);
  if (op === "if") return next(args[0]) ? next(args[1]) : next(args[2]);
  const values = args.map(next);
  const numbers = values.map(Number);
  const [a, b] = numbers;
  switch (op) {
    case "add":
      return numbers.reduce((x, y) => x + y, 0);
    case "sub":
      return a - b;
    case "mul":
      return numbers.reduce((x, y) => x * y, 1);
    case "div":
      return b ? a / b : null;
    case "pow":
      return a ** b;
    case "min":
      return Math.min(...numbers);
    case "max":
      return Math.max(...numbers);
    case "round":
      return Number(a.toFixed(Math.max(0, Math.min(b || 0, 12))));
    case "gt":
      return a > b;
    case "eq":
      return values[0] === values[1];
    case "concat":
      return values.map(display).join("").slice(0, 8192);
    default:
      throw Error("不支持的表达式");
  }
}

export function display(value: unknown) {
  if (value == null || (typeof value === "number" && !Number.isFinite(value))) return "—";
  if (typeof value === "object") return JSON.stringify(value).slice(0, 8192);
  return String(value);
}
