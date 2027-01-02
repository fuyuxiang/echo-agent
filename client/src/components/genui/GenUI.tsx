import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { Copy, Download, Maximize2, Minimize2, PanelRight, RotateCcw, RefreshCw } from "lucide-react";
import { exportTextFile } from "@/lib/agent-client";
import { registerDocumentArtifact } from "@/lib/artifact-catalog";
import type { SaveProjectArtifact } from "../DeliveryCards";
import { Surface } from "./Surface";
import { offlineHtml } from "./export";
import { referenceText, type WidgetRecord, type Receipt, type State } from "./protocol";
import "./genui.css";

type Props = {
  sessionId: string;
  receipt: Receipt;
  cwd?: string;
  onOpenWorkspace?: () => void;
  onQuote?: (text: string) => void;
  onSaveProject?: SaveProjectArtifact;
};
type Mode = "inline" | "wide";
// During a move to/from the workspace React unmounts the old surface first.
// Serialize the flush and the next load, without caching any private record.
const writes = new Map<string, Promise<void>>();

export function GenUI({ sessionId, receipt, cwd, onQuote, onSaveProject, onOpenWorkspace }: Props) {
  const [record, setRecord] = useState<WidgetRecord>();
  const [visible, setVisible] = useState(typeof IntersectionObserver === "undefined");
  const [initialized, initialize] = useState(visible);
  const [mode, setMode] = useState<Mode>("inline");
  const [error, fail] = useState("");
  const [notice, notify] = useState("");
  const [draft, suggest] = useState("");
  const [generation, restart] = useState(0);
  const [load, refresh] = useState(0);
  const [busy, working] = useState(false);
  const [stopped, stop] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const latest = useRef<WidgetRecord | undefined>(undefined);
  const key = JSON.stringify([sessionId, receipt.widgetId, receipt.revision]);
  const timer = useRef<number | undefined>(undefined);
  const saveError = useRef("");
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined" || !dialog.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) initialize(true);
        setVisible(entry.isIntersecting);
      },
      { rootMargin: "480px" },
    );
    observer.observe(dialog.current);
    return () => observer.disconnect();
  }, []);
  const persist = () => {
    clearTimeout(timer.current);
    const snapshot = latest.current;
    if (!snapshot) return;
    const pending = (writes.get(key) ?? Promise.resolve())
      .then(async () => {
        const current = latest.current;
        if (!current || saveError.current) return;
        const result = await invoke<WidgetRecord>("session_genui", {
          sessionId,
          receipt,
          update: [current.stateVersion, snapshot.state],
        });
        if (latest.current) latest.current = { ...latest.current, stateVersion: result.stateVersion };
        if (latest.current?.state === snapshot.state) notify("已保存");
      })
      .catch((e) => {
        saveError.current = String(e);
        notify(saveError.current);
      });
    writes.set(key, pending);
    void pending.then(() => {
      if (writes.get(key) === pending) writes.delete(key);
    });
  };
  useEffect(() => {
    if (!initialized) return;
    let active = true;
    const flush = () => {
      if (timer.current != null) {
        persist();
        timer.current = undefined;
      }
    };
    window.addEventListener("pagehide", flush);
    void (writes.get(key) ?? Promise.resolve())
      .then(() => invoke<WidgetRecord>("session_genui", { sessionId, receipt }))
      .then((data) => {
        if (!active) return;
        latest.current = data;
        saveError.current = "";
        setRecord(data);
      })
      .catch((e) => {
        if (active) fail(String(e));
      });
    return () => {
      active = false;
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [sessionId, receipt.widgetId, receipt.revision, load, initialized]);

  function update(state: State) {
    const current = latest.current;
    if (!current) return;
    if (new TextEncoder().encode(JSON.stringify(state)).length > 32768) {
      fail("交互状态超过 32 KiB");
      return;
    }
    latest.current = { ...current, state };
    setRecord(latest.current);
    if (saveError.current) return;
    clearTimeout(timer.current);
    notify("保存中…");
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      persist();
    }, 250);
  }
  function display(next: Mode) {
    dialog.current?.close?.();
    if (next === "wide") dialog.current?.showModal?.();
    else dialog.current?.show?.();
    setMode(next);
  }
  function reload() {
    stop(false);
    setRecord(undefined);
    fail("");
    notify("");
    suggest("");
    refresh((i) => i + 1);
  }
  function quote(withSource = false, request = "") {
    if (!latest.current || !onQuote) return;
    onQuote(referenceText(latest.current, request, withSource));
    suggest("");
    display("inline");
  }
  async function download(project = false) {
    if (!latest.current || busy) return;
    working(true);
    try {
      const content = await offlineHtml(latest.current);
      const name = receipt.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim() || "Echo";
      const path = await exportTextFile(name + ".html", content, "html");
      if (!path) return;
      const bytes = new TextEncoder().encode(content);
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (x) =>
        x.toString(16).padStart(2, "0"),
      ).join("");
      const artifact = registerDocumentArtifact(
        { format: "html", path, sha256: hash, byteSize: bytes.length },
        sessionId,
        receipt.title,
        cwd || "",
      );
      notify("已导出 HTML");
      if (project) onSaveProject?.(artifact);
    } catch (e) {
      notify(String(e));
    } finally {
      working(false);
    }
  }
  const valid = record && !error;
  return (
    <dialog
      open
      ref={dialog}
      className={"gui gui-" + mode}
      aria-label={receipt.title}
      onCancel={(e) => {
        e.preventDefault();
        display("inline");
      }}
    >
      <header>
        <div>
          <strong>{receipt.title}</strong>
          <small>交互内容 · v{receipt.revision}</small>
        </div>
        <nav>
          <button title="重新加载" aria-label="重新加载" onClick={reload}>
            <RefreshCw />
          </button>
          {record && (
            <button
              title="重置为初始状态"
              aria-label="重置"
              onClick={() => {
                update(record.spec.initialState || {});
                fail("");
                suggest("");
                stop(false);
                restart((i) => i + 1);
              }}
            >
              <RotateCcw />
            </button>
          )}
          {record && (
            <button
              title="复制源码"
              aria-label="复制源码"
              onClick={() =>
                void navigator.clipboard
                  .writeText(
                    record.spec.mode === "sandbox"
                      ? record.spec.content
                      : JSON.stringify(record.spec, null, 2),
                  )
                  .then(
                    () => notify("已复制源码"),
                    () => notify("复制失败"),
                  )
              }
            >
              <Copy />
            </button>
          )}
          {valid && (
            <button
              title="导出独立 HTML（包含当前状态）"
              aria-label="导出 HTML"
              disabled={busy}
              onClick={() => void download()}
            >
              <Download />
            </button>
          )}
          {onOpenWorkspace && mode !== "wide" && (
            <button title="在工作区打开" aria-label="在工作区打开" onClick={onOpenWorkspace}>
              <PanelRight />
            </button>
          )}
          <button
            title={mode === "wide" ? "还原" : "全屏查看"}
            aria-label={mode === "wide" ? "还原" : "全屏查看"}
            onClick={() => display(mode === "wide" ? "inline" : "wide")}
          >
            {mode === "wide" ? <Minimize2 /> : <Maximize2 />}
          </button>
        </nav>
      </header>
      <section>
        {record?.spec.description && <p>{record.spec.description}</p>}
        {error ? (
          <div role="alert">
            {receipt.fallbackText}
            <p>交互内容暂不可用 · {error}</p>
          </div>
        ) : stopped ? (
          <p>已停止运行 · {receipt.fallbackText}</p>
        ) : record ? (
          visible || record.spec.mode === "declarative" || mode !== "inline" ? (
            <Surface
              key={generation}
              spec={record.spec}
              state={record.state}
              onState={update}
              onPrompt={suggest}
              onDisplay={(mode) => display(mode === "fullscreen" ? "wide" : "inline")}
              onFailure={fail}
            />
          ) : (
            <div style={{ height: record.spec.preferredHeight || 280 }} />
          )
        ) : (
          <span role="status">正在读取交互内容…</span>
        )}
      </section>
      {draft && onQuote && (
        <aside>
          <p>组件建议提问　{draft}</p>
          <button onClick={() => quote(false, draft)}>加入引用</button>
          <button onClick={() => suggest("")}>忽略</button>
        </aside>
      )}
      <footer>
        {valid && record.spec.mode === "sandbox" && (
          <button onClick={() => stop(!stopped)}>{stopped ? "恢复运行" : "停止运行"}</button>
        )}
        {valid && onQuote && (
          <button title="将可分享参数加入输入区，发送后模型才能读取" onClick={() => quote()}>
            引用当前参数
          </button>
        )}
        {record && onQuote && (
          <button title="将组件源码和可分享参数加入输入区" onClick={() => quote(true)}>
            引用并修改
          </button>
        )}
        {valid && onSaveProject && (
          <button disabled={busy} onClick={() => void download(true)}>
            保存到项目
          </button>
        )}
        <small role="status">{notice}</small>
      </footer>
    </dialog>
  );
}
