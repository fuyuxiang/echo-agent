import { useEffect, useRef, useState } from "react";
import { mirror } from "./mirror";
import type { SurfaceProps } from "./protocol";

const frameHtml =
  "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\"><style>*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui;overflow-wrap:anywhere}button,input,textarea,select{font:inherit;max-width:100%}button{cursor:pointer}svg,canvas{max-width:100%}button,input{accent-color:#138775}</style><body></body>";

export function Sandbox(props: SurfaceProps) {
  const ref = useRef<HTMLIFrameElement>(null);
  const current = useRef(props);
  current.current = props;
  const [loaded, setLoaded] = useState(false);
  const [ready, setReady] = useState(false);
  const [height, resize] = useState(props.spec.preferredHeight || 280);
  useEffect(() => {
    const frame = ref.current;
    const doc = frame?.contentDocument;
    if (!loaded || !doc || !frame) return;
    const { spec, state, workerFactory } = current.current;
    let worker: Worker;
    try {
      worker = workerFactory
        ? workerFactory()
        : new Worker(new URL("./guest.worker.ts", import.meta.url), { type: "module" });
    } catch {
      current.current.onFailure("此环境不支持隔离脚本");
      return;
    }
    const dark =
      getComputedStyle(frame).colorScheme === "dark" || document.documentElement.dataset.theme === "dark";
    doc.documentElement.style.colorScheme = dark ? "dark" : "light";
    let tick = 0,
      watchdog = 0,
      busy = false,
      explicitHeight = false,
      activated = false,
      closed = false;
    const queue: Record<string, unknown>[] = [];
    const fail = (error: string) => {
      closed = true;
      worker.terminate();
      clearTimeout(tick);
      clearTimeout(watchdog);
      current.current.onFailure(error);
    };
    const send = (event: Record<string, unknown>) => {
      if (closed) return;
      if (busy) {
        if (
          event.type === "input" &&
          queue[queue.length - 1]?.type === "input" &&
          queue[queue.length - 1].id === event.id
        )
          queue.pop();
        if (queue.length < 64) queue.push(event);
        return;
      }
      busy = true;
      activated = event.type === "click" && event.trusted === true;
      clearTimeout(tick);
      watchdog = window.setTimeout(() => fail("脚本运行超时，已停止"), event.type === "init" ? 6500 : 1500);
      worker.postMessage(event);
    };
    worker.onmessage = ({ data }) => {
      if (closed) return;
      clearTimeout(watchdog);
      if (data.error) {
        fail(data.error);
        return;
      }
      try {
        const result = data.frame;
        mirror(doc, doc.body, result.tree);
        setReady(true);
        if (result.state !== undefined) {
          if (
            !result.state ||
            typeof result.state !== "object" ||
            Array.isArray(result.state) ||
            new TextEncoder().encode(JSON.stringify(result.state)).length > 32768
          )
            throw Error("组件状态无效或超过 32 KiB");
          current.current.onState(result.state);
        }
        if (Number.isFinite(result.requestedHeight)) {
          explicitHeight = true;
          resize(Math.min(1200, Math.max(160, result.requestedHeight)));
        }
        if (activated && (result.requestedMode === "fullscreen" || result.requestedMode === "inline"))
          current.current.onDisplay?.(result.requestedMode);
        if (typeof result.draft === "string" && result.draft.trim())
          current.current.onPrompt(result.draft.slice(0, 2000));
        busy = false;
        if (queue.length) send(queue.shift()!);
        else if (result.next > 0)
          tick = window.setTimeout(() => send({ type: "tick" }), Math.max(32, result.next));
      } catch (e) {
        fail(String(e));
      }
    };
    worker.onerror = () => fail("无法启动隔离环境");
    function relay(e: Event) {
      const el = e.target as HTMLInputElement;
      const id = Number(el.getAttribute?.("data-echo-node"));
      if (!id) return;
      send({
        type: e.type,
        trusted: e.isTrusted,
        id,
        value: el.value,
        checked: el.checked,
        key: (e as KeyboardEvent).key,
        x: (e as MouseEvent).offsetX,
        y: (e as MouseEvent).offsetY,
      });
    }
    const events = ["input", "change", "click", "keydown", "keyup", "pointerdown", "pointerup"];
    events.forEach((name) => doc.addEventListener(name, relay, true));
    const observer = new ResizeObserver(() => {
      if (!spec.preferredHeight && !explicitHeight)
        resize(Math.min(820, Math.max(160, doc.body.scrollHeight + 8)));
    });
    observer.observe(doc.body);
    send({
      type: "init",
      html: spec.content,
      state,
      theme: dark ? "dark" : "light",
      width: frame.clientWidth,
    });
    return () => {
      closed = true;
      worker.terminate();
      clearTimeout(tick);
      clearTimeout(watchdog);
      observer.disconnect();
      events.forEach((name) => doc.removeEventListener(name, relay, true));
    };
  }, [loaded]);
  return (
    <>
      {!ready && <div role="status">正在启动交互内容…</div>}
      <iframe
        ref={ref}
        className="gui-frame"
        sandbox="allow-same-origin"
        title={props.spec.title}
        srcDoc={frameHtml}
        style={{ height, visibility: ready ? "visible" : "hidden" }}
        onLoad={() => setLoaded(true)}
      />
    </>
  );
}
