// This file is imported as text. It runs entirely inside QuickJS.
(function setup({ html, state, theme, width }) {
  const { parseHTML, Event, HTMLCanvasElement, HTMLSelectElement } = globalThis.dom;
  const window = parseHTML(
    /<html[\s>]/i.test(html) ? html : "<html><head></head><body>" + html + "</body></html>",
  );
  const { document } = window;
  let next = 0,
    timers = new Map(),
    changed = false,
    draft,
    requestedHeight,
    requestedMode,
    nodes = new Map();
  const ids = new WeakMap(),
    canvases = new WeakMap();
  const schedule = (fn, ms, loop, args) => {
    const delay = Math.max(16, Number(ms) || 0);
    timers.set(++next, { fn, delay, time: Date.now() + delay, loop, args });
    return next;
  };
  const echo = {
    theme,
    width,
    widgetState: state,
    getWidgetState() {
      return echo.widgetState;
    },
    getTheme() {
      return echo.theme;
    },
    async setWidgetState(value) {
      echo.widgetState = value;
      changed = true;
    },
    sendFollowUpMessage(text) {
      draft = String(text?.prompt || text).slice(0, 2000);
    },
    async requestFollowUp(text) {
      echo.sendFollowUpMessage(text);
    },
    async requestFullscreen() {
      requestedMode = "fullscreen";
    },
    requestDisplayMode(mode) {
      requestedMode = mode?.mode || mode;
    },
    requestResize(height) {
      requestedHeight = Number(height);
    },
    notifyIntrinsicHeight(height) {
      echo.requestResize(height);
    },
  };
  const noop = () => {};
  Object.assign(globalThis, {
    window,
    document,
    Event,
    echo,
    innerWidth: width,
    console: { log: noop, info: noop, warn: noop, error: noop, debug: noop },
    setTimeout: (f, ms, ...args) => schedule(f, ms, false, args),
    setInterval: (f, ms, ...args) => schedule(f, ms, true, args),
    requestAnimationFrame: (f) => schedule(() => f(Date.now()), 16, false, []),
    clearInterval: (id) => timers.delete(id),
    clearTimeout: (id) => timers.delete(id),
    cancelAnimationFrame: (id) => timers.delete(id),
  });
  HTMLCanvasElement.prototype.getContext = function (kind) {
    if (kind !== "2d") return null;
    if (canvases.has(this)) return canvases.get(this).context;
    const ops = [];
    const canvas = this;
    const context = new Proxy(
      { canvas, measureText: (t) => ({ width: String(t).length * 8 }) },
      {
        set(obj, key, value) {
          obj[key] = value;
          ops.push([key, value]);
          return true;
        },
        get(obj, key) {
          return key in obj
            ? obj[key]
            : (...args) => {
                if (
                  key === "clearRect" &&
                  args[0] === 0 &&
                  args[1] === 0 &&
                  args[2] >= canvas.width &&
                  args[3] >= canvas.height
                )
                  ops.length = 0;
                ops.push([key, ...args]);
              };
        },
      },
    );
    canvases.set(canvas, { ops, context });
    return context;
  };
  const select = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  if (select && !select.set)
    Object.defineProperty(HTMLSelectElement.prototype, "value", {
      ...select,
      set(value) {
        for (const item of this.options) item.selected = item.value === value;
      },
    });
  function snapshot(node, depth = 0) {
    if (node.nodeType === 3) return node.data;
    if (node.nodeType !== 1 || node.localName === "script") return null;
    if (depth > 48 || nodes.size >= 3000) throw Error("组件节点过多");
    if (!ids.has(node)) ids.set(node, ++next);
    const id = ids.get(node);
    nodes.set(id, node);
    return {
      id,
      tag: node.localName,
      attrs: Array.from(node.attributes, (a) => [a.name, a.value]),
      children: Array.from(node.childNodes, (n) => snapshot(n, depth + 1)).filter((n) => n !== null),
      value: node.value,
      checked: node.checked,
      ops: canvases.get(node)?.ops,
    };
  }
  globalThis.__frame = function (event) {
    if (event.type === "tick") {
      const now = Date.now();
      for (const [id, t] of Array.from(timers))
        if (t.time <= now) {
          if (t.loop) t.time = now + t.delay;
          else timers.delete(id);
          t.fn(...t.args);
        }
    } else if (event.id) {
      const el = nodes.get(event.id);
      if (el) {
        if (event.value !== undefined) el.value = event.value;
        if (event.checked !== undefined) el.checked = event.checked;
        const e = new Event(event.type, { bubbles: true, cancelable: true });
        Object.assign(e, {
          key: event.key,
          offsetX: event.x,
          offsetY: event.y,
          clientX: event.x,
          clientY: event.y,
        });
        el.dispatchEvent(e);
        for (let n = el; n; n = n.parentElement) {
          const inline = n.getAttribute("on" + event.type);
          if (inline) Function("event", inline).call(n, e);
        }
      }
    }
    nodes.clear();
    const tree = snapshot(document.documentElement);
    const result = JSON.stringify({
      tree,
      next: timers.size
        ? Math.max(32, Math.min(...Array.from(timers.values(), (t) => t.time - Date.now())))
        : 0,
      state: changed ? echo.widgetState : undefined,
      draft,
      requestedHeight,
      requestedMode,
    });
    changed = false;
    draft = requestedHeight = requestedMode = undefined;
    return result;
  };
  for (const el of document.querySelectorAll("[id]")) if (!(el.id in globalThis)) globalThis[el.id] = el;
  for (const script of document.querySelectorAll("script")) {
    if (!script.src && (!script.type || /javascript|module/.test(script.type))) (0, eval)(script.textContent);
  }
  document.dispatchEvent(new Event("DOMContentLoaded"));
  window.dispatchEvent(new Event("load"));
});
