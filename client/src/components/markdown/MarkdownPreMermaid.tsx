import { InlineButton } from "@/components/Button";
import { isTauri, invoke } from "@tauri-apps/api/core";
import { memo, useEffect, useId, useState, type ReactNode } from "react";
import { CodeBlockActions } from "./CodeBlockActions";
import { MarkdownPreviewImage } from "./MarkdownPreviewImage";
import { renderStandaloneMermaid } from "./mermaid-render";
import type { MarkdownConfig } from "./types";

type Props = {
  content?: string;
  complete?: boolean;
  language?: string;
  theme?: "light" | "dark";
  children?: ReactNode;
  onDownloadMermaid?: MarkdownConfig["onDownloadMermaid"];
  onPreviewMermaid?: MarkdownConfig["onPreviewMermaid"];
  codeBlockActions?: MarkdownConfig["codeBlockActions"];
  requestId?: string;
  onCodeBlockAction?: MarkdownConfig["onCodeBlockAction"];
  onApplyCode?: MarkdownConfig["onApplyCode"];
  expandThreshold?: number;
};

type DiagramInput = { code: string; theme: NonNullable<Props["theme"]> };
type DiagramResult = (DiagramInput & { svg: string }) | (DiagramInput & { error: string });

/**
 * Mermaid fenced block. While streaming (`complete === false`) we only show
 * the source so partial graphs never throw. On complete we lazy-load mermaid.
 */
export const MarkdownPreMermaid = memo(function MarkdownPreMermaid({
  content = "",
  complete = true,
  language = "mermaid",
  theme = "light",
  children,
  onDownloadMermaid,
  onPreviewMermaid,
  codeBlockActions,
  requestId,
  onCodeBlockAction,
}: Props) {
  const reactId = useId().replace(/:/g, "");
  const [mode, setMode] = useState<"diagram" | "code">("diagram");
  const [previewOpen, setPreviewOpen] = useState(false);
  const [rendered, setRendered] = useState<DiagramResult | null>(null);
  const [objectUrl, setObjectUrl] = useState<{ svg: string; url: string } | null>(null);
  const [rendering, setRendering] = useState(false);
  const [downloadStatus, setDownloadStatus] = useState<{ diagram: DiagramResult; message: string } | null>(null);
  const [downloading, setDownloading] = useState<DiagramResult | null>(null);

  const code = content || "";
  const current = complete && mode === "diagram" && rendered?.code === code && rendered.theme === theme ? rendered : null;
  const diagram = current && "svg" in current ? current : null;
  const svg = diagram?.svg ?? null;
  const svgUrl = objectUrl?.svg === svg ? objectUrl.url : null;
  const error = current && "error" in current ? current.error : null;
  const downloadMessage = downloadStatus?.diagram === diagram ? downloadStatus.message : null;

  useEffect(() => {
    if (!complete || mode !== "diagram" || !code.trim()) {
      setRendered(null);
      setRendering(false);
      return;
    }

    let cancelled = false;
    setRendering(true);
    setRendered(null);
    setDownloadStatus(null);

    (async () => {
      try {
        const id = `md-mermaid-${reactId}-${Date.now()}`;
        const standaloneSvg = await renderStandaloneMermaid(id, code, theme);
        if (!cancelled) {
          setRendered({ code, theme, svg: standaloneSvg });
        }
      } catch (err) {
        if (!cancelled) {
          setRendered({ code, theme, error: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        if (!cancelled) setRendering(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [complete, mode, code, theme, reactId]);

  // Render generated SVG through the browser's image decoder instead of
  // injecting it into the application DOM. Even though Mermaid runs in
  // `strict` mode, model-authored diagrams are untrusted input and future
  // Mermaid regressions must not turn SVG markup into executable WebView DOM.
  useEffect(() => {
    if (!svg || typeof URL.createObjectURL !== "function") {
      setObjectUrl(null);
      return;
    }
    const nextUrl = URL.createObjectURL(
      new Blob([svg], { type: "image/svg+xml;charset=utf-8" }),
    );
    setObjectUrl({ svg, url: nextUrl });
    return () => URL.revokeObjectURL(nextUrl);
  }, [svg]);

  const handleDownload = async () => {
    if (!diagram || downloading) return;
    const { svg, code } = diagram;
    setDownloading(diagram);
    setDownloadStatus(null);
    const report = (message: string) => setDownloadStatus({ diagram, message });
    try {
      if (onDownloadMermaid) {
        await onDownloadMermaid(svg, code);
        report("已提交下载");
        return;
      }
      if (isTauri()) {
        const savedPath = await invoke<string | null>("export_text_file", {
          suggestedName: "diagram.svg",
          extension: "svg",
          content: svg,
        });
        report(savedPath ? `已保存：${savedPath}` : "已取消保存");
        return;
      }
      const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = "diagram.svg";
        document.body.appendChild(link);
        try {
          link.click();
        } finally {
          link.remove();
        }
        report("已发起下载");
      } finally {
        // The browser may only start reading the Blob after the click returns.
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
    } catch (downloadError) {
      report(`下载失败：${String(downloadError).replace(/^Error:\s*/, "")}`);
    } finally {
      setDownloading(null);
    }
  };

  const showSource = !complete || mode === "code" || !!error;
  const viewBox = svg?.match(/\bviewBox\s*=\s*["']([^"']+)["']/i)?.[1]
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  const intrinsicSize = viewBox?.length === 4
    && Number.isFinite(viewBox[2]) && viewBox[2] > 0
    && Number.isFinite(viewBox[3]) && viewBox[3] > 0
    ? { width: viewBox[2], height: viewBox[3] }
    : undefined;
  const openPreview = () => {
    if (!svg || !svgUrl) return;
    if (onPreviewMermaid) onPreviewMermaid(svg, code);
    else setPreviewOpen(true);
  };

  return (
    <div className="md-code-wrapper md-mermaid-wrapper">
      <div className="md-code-container">
        <div className="md-code-header">
          <strong className="md-code-lang">mermaid</strong>
          <div className="md-mermaid-toolbar">
            {mode === "diagram" && svgUrl ? (
              <InlineButton
                type="button"
                className="md-code-action"
                onClick={(event) => {
                  event.currentTarget.focus();
                  openPreview();
                }}
                title="放大预览图表"
              >
                <span className="md-code-action-label">放大</span>
              </InlineButton>
            ) : null}
            {complete ? (
              <InlineButton
                type="button"
                className="md-code-action"
                onClick={() => setMode((m) => (m === "diagram" ? "code" : "diagram"))}
                title={mode === "diagram" ? "查看源码" : "查看图表"}
              >
                <span className="md-code-action-label">
                  {mode === "diagram" ? "源码" : "图表"}
                </span>
              </InlineButton>
            ) : (
              <span className="md-mermaid-pending">生成中…</span>
            )}
            {svg ? (
              <InlineButton
                type="button"
                className="md-code-action"
                onClick={() => void handleDownload()}
                disabled={Boolean(downloading)}
                title="下载 SVG"
              >
                <span className="md-code-action-label">{downloading === diagram ? "保存中…" : "下载"}</span>
              </InlineButton>
            ) : null}
            <CodeBlockActions
              code={code}
              language={language}
              actions={codeBlockActions}
              requestId={requestId}
              onAction={onCodeBlockAction}
              copyIconOnly
            />
          </div>
        </div>
        {downloadMessage ? <div className="md-mermaid-download-status" role="status" title={downloadMessage}>{downloadMessage}</div> : null}

        {showSource ? (
          <pre className="md-code-pre md-mermaid-source">
            {children ?? <code className="language-mermaid">{code}</code>}
            {error ? <div className="md-mermaid-error" role="alert">图表暂时无法显示，已保留只读源码，可复制检查，或让助手修正后重新生成图表。<br />{error}</div> : null}
          </pre>
        ) : rendering ? (
          <div className="md-mermaid-loading">正在渲染图表…</div>
        ) : svg && svgUrl ? (
          <div className="md-mermaid-diagram">
            <MarkdownPreviewImage
              src={svgUrl}
              alt="Mermaid 图表"
              previewTitle="图表预览"
              previewLabel="放大预览图表"
              intrinsicSize={intrinsicSize}
              onPreview={onPreviewMermaid ? () => onPreviewMermaid(svg, code) : undefined}
              previewOpen={previewOpen}
              onPreviewOpenChange={setPreviewOpen}
            />
          </div>
        ) : (
          <pre className="md-code-pre">
            <code className="language-mermaid">{code}</code>
          </pre>
        )}
      </div>
    </div>
  );
});
