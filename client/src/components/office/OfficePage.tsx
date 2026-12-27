import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { OfficePreview, PageVisual } from '@/lib/office-preview';
import { useDevicePixelRatio } from '@/lib/use-device-pixel-ratio';
import type { FilePreviewEdit } from '@/lib/file-preview-edit';
import PresentationSlidePage from './PresentationSlidePage';

// Main pages start immediately. Bound work in the thumbnail rail even when
// several pages enter the prefetch area together or the display scale changes.
const queuedThumbnails = new Set<() => void>();
let paintingThumbnails = 0;
function scheduleThumbnail(paint: () => Promise<void>) {
  const start = () => {
    queuedThumbnails.delete(start);
    paintingThumbnails++;
    void paint().finally(() => {
      paintingThumbnails--;
      queuedThumbnails.values().next().value?.();
    });
  };
  if (paintingThumbnails < 2) start();
  else queuedThumbnails.add(start);
  return () => queuedThumbnails.delete(start);
}

export default function OfficePage({ model, index, width, height, thumbnail = false, onEscape, onSelectionText, fileEdit }: {
  model: OfficePreview; index: number; width: number; height?: number; thumbnail?: boolean; onEscape?: () => void; onSelectionText?: (text: string) => void;
  fileEdit?: FilePreviewEdit;
}) {
  const devicePixelRatio = useDevicePixelRatio(model.kind === 'pdf');
  const pdfWidth = model.kind === 'pdf' ? width : undefined;
  const pdfScale = model.kind === 'pdf' ? Math.min(2, devicePixelRatio) : undefined;
  // Paint belongs to this request even when navigating back to the same page
  // or zoom after an intervening canvas render.
  const request = useMemo(() => ({ model, index, pdfWidth, pdfScale }), [model, index, pdfWidth, pdfScale]);
  const [state, setState] = useState<{ request: typeof request; visual?: PageVisual; source?: string; error?: string } | null>(null);
  const [painted, setPainted] = useState<typeof request | null>(null);
  const [unavailableFrame, setUnavailableFrame] = useState<typeof request | null>(null);
  const ready = painted === request;
  const selectionCallback = useRef(onSelectionText); selectionCallback.current = onSelectionText;
  const canvas = useRef<HTMLCanvasElement>(null);
  const owner = useRef<typeof request | null>(null);
  useLayoutEffect(() => {
    owner.current = request;
    return () => { owner.current = null; };
  }, [request]);
  useEffect(() => {
    const { model, index, pdfWidth, pdfScale } = request;
    const controller = new AbortController(); let url: string | undefined;
    const current = () => !controller.signal.aborted && owner.current === request;
    const paint = async () => {
      try {
        const visual = await model.pageVisual(index);
        if (!current()) return;
        if (visual.svg) url = URL.createObjectURL(new Blob([visual.svg], { type: 'image/svg+xml' }));
        setState({ request, visual, source: url });
        if (pdfWidth !== undefined && pdfScale !== undefined && model.renderPdf && canvas.current) {
          const pixels = pdfWidth * pdfScale;
          if (thumbnail) await model.renderPdf(index, canvas.current, pixels, controller.signal, 'thumbnail');
          else await model.renderPdf(index, canvas.current, pixels, controller.signal);
          if (current()) setPainted(request);
        }
      } catch (error) {
        if (current()) setState({ request, error: String(error).replace(/^Error:\s*/, '') });
      }
    };
    const cancelQueued = thumbnail && model.kind === 'pdf' ? scheduleThumbnail(paint) : void paint();
    return () => { cancelQueued?.(); controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [request, thumbnail]);
  const current = state?.request === request ? state : null;
  const slideText = !thumbnail && fileEdit && model.kind === 'pptx' ? model.pages[index]?.slideText : undefined;
  const metadata = current?.visual ?? model.pages[index];
  const ratio = metadata ? metadata.height / metadata.width : 9 / 16;
  // Center failures in the visible stage, even for exceptionally tall or wide pages.
  const size = current?.error && !thumbnail ? { width: '100%', alignSelf: 'stretch' } : { width, height: height ?? width * ratio };
  return <div className={`office-page office-page--${model.kind}${thumbnail ? ' office-page--thumbnail' : ''}`} style={size} data-page-index={index} data-page-rendered={Boolean(ready && current?.visual)}>
    {current?.error ? <span className="office-page__error" role={thumbnail ? undefined : 'alert'}>{thumbnail ? '无法预览' : current.error}</span> : <>
      {model.kind === 'pdf' ? <canvas ref={canvas} style={{ visibility: ready ? undefined : 'hidden' }} role={thumbnail ? undefined : 'img'} aria-label={thumbnail ? undefined : `第 ${index + 1} 页 PDF`} />
        : current?.visual?.svg && slideText?.length && fileEdit && unavailableFrame !== request ? <PresentationSlidePage visual={current.visual} width={width} text={slideText} edit={fileEdit}
          label={`幻灯片 ${index + 1}：${model.pages[index].label}`} onEscape={onEscape}
          onReady={() => { if (owner.current === request) setPainted(request); }}
          onError={() => { if (owner.current === request) setUnavailableFrame(request); }} />
        : current?.source ? <img src={current.source} alt={thumbnail ? '' : `幻灯片 ${index + 1}：${model.pages[index].label}`} draggable={false}
          onLoad={() => { if (owner.current === request) setPainted(request); }} onError={() => { if (owner.current === request) setState({ request, error: '页面图像无法显示，请重新读取文件' }); }} />
        : current?.visual?.html ? <iframe srcDoc={current.visual.html} title={thumbnail ? `第 ${index + 1} 页缩略图` : `第 ${index + 1} 页 Word`} sandbox="allow-same-origin" tabIndex={-1}
          style={{ width: current.visual.width, height: current.visual.height, transform: `scale(${width / current.visual.width})` }}
          onLoad={e => { const frame = e.currentTarget; const doc = frame.contentDocument; if (!doc?.querySelector('section')) return;
            doc.addEventListener('mouseup', () => selectionCallback.current?.(doc.getSelection()?.toString() ?? ''));
            doc.addEventListener('keydown', event => { if (event.key === 'Escape') onEscape?.(); });
            void doc.fonts?.ready.then(() => { if (owner.current === request) setPainted(request); }); }} /> : null}
      {!ready && !thumbnail && <span className="office-page__loading" role="status">正在绘制页面…</span>}
    </>}
  </div>;
}
