import { InlineButton } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Copy, FileSpreadsheet, FileText, Maximize2, Minimize2, Minus, PanelLeft, Plus, Presentation, RotateCw, Search, Scan, X } from 'lucide-react';
import { copyShareText } from '@/lib/share';
import { floorDevicePixels, officeKind, OFFICE_LABELS, pdfRenderSize, searchExcerpt } from '@/lib/office-preview';
import type { OfficeKind, OfficePreview, SlideText } from '@/lib/office-preview';
import { textRange, type FilePreviewEdit, type FilePreviewSelection } from '@/lib/file-preview-edit';
import { loadOfficePreview } from '@/lib/office-preview-loaders';
import { useDevicePixelRatio } from '@/lib/use-device-pixel-ratio';
import { useModalFocus } from '@/lib/use-modal-focus';
import type { FilePreviewCopyHandler } from '../FilePreview';
import { FilePreviewMenu, type FilePreviewAction } from '../FilePreviewMenu';
import { Select } from '../Select';
import OfficePage from './OfficePage';
import SpreadsheetCanvas from './SpreadsheetCanvas';
import { FileSelectionFeedback } from '../FileSelectionFeedback';

export interface OfficeWorkbenchProps {
  filename: string; content: string; path?: string; active?: boolean;
  fileActions?: readonly FilePreviewAction[]; controls?: ReactNode; notices?: ReactNode; children?: ReactNode; embedded?: boolean;
  compactHeader?: boolean;
  hideCopyControl?: boolean;
  onCopyText?: FilePreviewCopyHandler; onReload?: () => void; sourceRevision?: string | number;
  reloadDisabled?: boolean;
  loadContent?: () => Promise<string>; fallback?: ReactNode; onSelectionText?: (text: string) => void;
  fileEdit?: FilePreviewEdit;
  editorPaperWidth?: number;
}
interface Match { page: number; excerpt: string; cell?: string; }
const SEARCH_RESULT_LIMIT = 500;

const PAGE_MARGIN = 24;
const EDITOR_PAPER_WIDTH = 816;
const EDITOR_ZOOM_LEVELS = [50, 75, 100, 125, 150, 200];
function pagedLayout(kind: Exclude<OfficeKind, 'sheet'>, page: OfficePreview['pages'][number], width: number, height: number, dpr: number) {
  const availableHeight = height - 2 * PAGE_MARGIN;
  const fit = Math.max(0.1, Math.min(1, (width - 2 * PAGE_MARGIN) / page.width, kind === 'pptx' ? availableHeight / page.height : 1));
  const pixels = Math.max(1, floorDevicePixels(fit * page.width * dpr));
  const pageWidth = Math.min(page.width, Math.max(page.width * 0.1, pixels / dpr));
  const zoom = pageWidth / page.width;
  let pageHeight = page.height * zoom;
  if (kind === 'pdf') {
    const scale = Math.min(2, dpr);
    const canvas = pdfRenderSize(page, pageWidth * scale);
    // Above the render cap the display and canvas can have different pixel grids.
    pageHeight = canvas.width === pixels && dpr <= 2
      ? canvas.height / scale : pageWidth * (canvas.height / canvas.width);
  }
  return { zoom, pageWidth, pageHeight };
}

// Move one portal host instead of remounting the canvas/editor when entering
// fullscreen. Selection, scroll positions and in-progress edits stay intact.
function WorkbenchSurface({ expanded, children }: { expanded: boolean; children: ReactNode }) {
  const inline = useRef<HTMLDivElement>(null);
  const [host] = useState(() => { const node = document.createElement('div'); node.style.display = 'contents'; return node; });
  useLayoutEffect(() => {
    const positions = Array.from(host.querySelectorAll<HTMLElement>('.office-workbench__viewport,.office-sheet__viewport,.office-workbench__navigation-scroll,.office-workbench__custom'))
      .map(node => ({ node, left: node.scrollLeft, top: node.scrollTop }));
    (expanded ? document.body : inline.current)?.append(host);
    for (const { node, left, top } of positions) { node.scrollLeft = left; node.scrollTop = top; }
  }, [expanded, host]);
  useLayoutEffect(() => () => host.remove(), [host]);
  return <><div className="office-workbench-mount" ref={inline} />{createPortal(children, host)}</>;
}

function PageThumbnail({ model, index, selected, onSelect }: { model: OfficePreview; index: number; selected: boolean; onSelect: () => void }) {
  const ref = useRef<HTMLButtonElement>(null); const [visible, setVisible] = useState(false);
  useEffect(() => {
    const node = ref.current; if (!node) return;
    if (typeof IntersectionObserver === "undefined") { setVisible(true); return; }
    const observer = new IntersectionObserver(entries => {
      const nearby = entries[entries.length - 1]?.isIntersecting ?? false;
      setVisible(nearby);
      // PDF canvases retain a backing store and would repaint on every DPR
      // change. Release them outside the prefetch band, keeping the paper size.
      if (nearby && model.kind !== 'pdf') observer.disconnect();
    }, { root: node.closest('.office-workbench__navigation-scroll'), rootMargin: '180px 0px' });
    observer.observe(node); return () => observer?.disconnect();
  }, [model, index]);
  useEffect(() => { if (selected) ref.current?.scrollIntoView({ block: 'nearest' }); }, [selected]);
  return <InlineButton type="button" ref={ref} className={`office-thumbnail${selected ? ' office-thumbnail--selected' : ''}`} aria-label={`查看第 ${index + 1} 页：${model.pages[index].label}`} aria-current={selected ? 'page' : undefined} onClick={onSelect}>
    <span className="office-thumbnail__number">{index + 1}</span>
    <span className="office-thumbnail__paper">{visible ? <OfficePage model={model} index={index} width={116} thumbnail /> : <span style={{ display: 'block', width: 116, height: 116 * model.pages[index].height / model.pages[index].width }} />}</span>
    <span className="office-thumbnail__title">{model.pages[index].label}</span>
  </InlineButton>;
}

function SlideTextSelection({ text, edit, id }: { text: SlideText[]; edit: FilePreviewEdit; id: string }) {
  const surface = useRef<HTMLElement>(null);
  const resolveSelection = useCallback((range: Range): FilePreviewSelection | null => {
    const paragraph = range.startContainer.parentElement?.closest<HTMLElement>('[data-slide-paragraph]');
    if (!paragraph || !paragraph.contains(range.endContainer)) return null;
    const index = Number(paragraph.dataset.slideParagraph);
    const item = text[index];
    if (!item) return null;
    const selected = textRange(paragraph, range);
    return item.text.slice(selected.from, selected.to) === selected.text
      ? { ...selected, kind: 'slide', part: item.part, paragraph: item.paragraph }
      : null;
  }, [text]);
  return <section className="office-slide-text" ref={surface} id={id} aria-label="当前幻灯片文字" tabIndex={0}>
    {text.map((item, index) => <p key={item.paragraph} data-slide-paragraph={index}>{item.text}</p>)}
    <FileSelectionFeedback surface={surface} edit={edit} resolveSelection={resolveSelection} />
  </section>;
}

export default function OfficeWorkbench({ filename, content, path, active = true, fileActions = [], controls, notices, children, onCopyText, onReload, sourceRevision, loadContent, fallback, onSelectionText, embedded = false, compactHeader = false, reloadDisabled = false, hideCopyControl = false, fileEdit, editorPaperWidth = EDITOR_PAPER_WIDTH }: OfficeWorkbenchProps) {
  const kind = officeKind(filename) ?? 'docx';
  const [refresh, setRefresh] = useState(0);
  const customView = children != null;
  const identity = useMemo(() => ({}), [filename, content, sourceRevision, refresh, customView]);
  const copyIdentity = useMemo(() => ({}), [identity, active]);
  const currentCopyIdentity = useRef(copyIdentity); currentCopyIdentity.current = copyIdentity;
  const loader = useRef(loadContent); loader.current = loadContent;
  const [state, setState] = useState<{ identity: object; model?: OfficePreview; error?: string }>({ identity });
  const [page, setPage] = useState(0), [manualZoom, setManualZoom] = useState<number | null>(null);
  const [navigation, setNavigation] = useState(true), [expanded, setExpanded] = useState(false), [searchOpen, setSearchOpen] = useState(false);
  const [selectSlideText, setSelectSlideText] = useState(false);
  const [query, setQuery] = useState(''), [matches, setMatches] = useState<Match[]>([]), [searching, setSearching] = useState(false), [searchError, setSearchError] = useState('');
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [sheetTarget, setSheetTarget] = useState<{ page: number; address: string; request: number }>();
  const [editedCell, setEditedCell] = useState<{ sheet: string; address: string; request: number }>();
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  const [dimensions, setDimensions] = useState({ width: 900, height: 620, outerWidth: 900, outerHeight: 620, shell: 900 });
  const expandButton = useRef<HTMLButtonElement>(null);
  const navigationToggle = useRef<HTMLButtonElement>(null);
  const navigationId = useId();
  const slideTextId = useId();
  const root = useModalFocus<HTMLDivElement>(expanded && active, () => setExpanded(false), undefined, () => expandButton.current);
  const viewport = useRef<HTMLDivElement>(null), searchInput = useRef<HTMLInputElement>(null);
  const ownerActive = useRef(active); ownerActive.current = active;
  useEffect(() => { ownerActive.current = active; return () => { ownerActive.current = false; }; }, [active]);
  useEffect(() => { setCopyStatus('idle'); }, [copyIdentity]);
  const model = state.identity === identity ? state.model : undefined;
  const error = state.identity === identity ? state.error : undefined;
  useEffect(() => {
    if (customView) return;
    const controller = new AbortController(); let document: OfficePreview | undefined;
    setState({ identity }); setCopyStatus('idle');
    void (async () => {
      const bytes = await loader.current?.() ?? content;
      const loaded = await loadOfficePreview(filename, bytes, controller.signal);
      if (controller.signal.aborted) { loaded.dispose(); return; }
      document = loaded; setState({ identity, model: loaded }); setPage(p => Math.min(p, loaded.pages.length - 1));
    })().catch(error => { if (!controller.signal.aborted) setState({ identity, error: String(error).replace(/^Error:\s*/, '') }); });
    return () => { controller.abort(); document?.dispose(); };
  }, [identity]);
  const readingContent = fileEdit ? undefined : content;
  useEffect(() => { setPage(0); setManualZoom(null); setQuery(''); setMatches([]); setSheetTarget(undefined); setEditedCell(undefined); setSelectSlideText(false); }, [filename, readingContent]);
  useEffect(() => { setSheetTarget(undefined); }, [model]);
  useLayoutEffect(() => {
    const node = viewport.current, shell = root.current;
    if (!node || !shell) return;
    const measure = (entries?: ResizeObserverEntry[]) => {
      const entry = entries?.find(item => item.target === node);
      const shellWidth = shell.clientWidth;
      if (entries && !entry) {
        setDimensions(prev => prev.shell === shellWidth ? prev : { ...prev, shell: shellWidth });
        return;
      }
      // Both the viewport and the occupied scrollbar can be fractional. Use
      // the browser's content box directly once the first observation arrives.
      const border = entry?.borderBoxSize?.[0];
      const content = entry?.contentBoxSize?.[0];
      const rect = border ? undefined : node.getBoundingClientRect();
      const outerWidth = border?.inlineSize ?? (rect?.width || node.offsetWidth);
      const outerHeight = border?.blockSize ?? (rect?.height || node.offsetHeight);
      const width = content?.inlineSize ?? entry?.contentRect.width ?? Math.min(outerWidth, node.clientWidth);
      const height = content?.blockSize ?? entry?.contentRect.height ?? Math.min(outerHeight, node.clientHeight);
      setDimensions(prev => prev.width === width && prev.height === height && prev.outerWidth === outerWidth
        && prev.outerHeight === outerHeight && prev.shell === shellWidth ? prev
        : { width, height, outerWidth, outerHeight, shell: shellWidth });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      const resize = () => measure();
      window.addEventListener('resize', resize);
      return () => window.removeEventListener('resize', resize);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    observer.observe(shell);
    return () => observer.disconnect();
  }, [expanded, customView, Boolean(model)]);
  useEffect(() => { if (dimensions.shell < 600) setNavigation(false); }, [dimensions.shell < 600]);
  useEffect(() => { if (!active) setExpanded(false); }, [active]);
  useEffect(() => { if (searchOpen) searchInput.current?.focus(); }, [searchOpen, expanded]);
  useEffect(() => {
    const controller = new AbortController(); const text = query.trim();
    setMatches([]); setSearchError(''); setSearchTruncated(false);
    if (!model || !text) { setSearching(false); return () => controller.abort(); }
    setSearching(true);
    const timer = setTimeout(() => { void (async () => {
      const found: Match[] = []; let truncated = false, scanned = 0;
      pages: for (let index = 0; index < model.pages.length; index++) {
        if (controller.signal.aborted) return;
        if (model.kind === 'sheet' && model.sheets) {
          const sheet = model.sheets[index];
          for (const cell of sheet.cells.values()) {
            if (controller.signal.aborted) return;
            const excerpt = searchExcerpt(`${cell.address} ${cell.text}${cell.formula ? ` =${cell.formula}` : ''}`, text);
            if (excerpt) found.push({ page: index, cell: cell.address, excerpt });
            if (found.length > SEARCH_RESULT_LIMIT) { found.pop(); truncated = true; break pages; }
            if (++scanned % 1000 === 0) await new Promise(resolve => setTimeout(resolve, 0));
          }
        } else {
          const excerpt = searchExcerpt(await model.pageText(index), text);
          if (excerpt) found.push({ page: index, excerpt });
        }
      }
      if (!controller.signal.aborted) { setMatches(found); setSearchTruncated(truncated); setSearching(false); }
    })().catch(() => { if (!controller.signal.aborted) { setSearchError('暂时无法搜索此文档'); setSearching(false); } }); }, 180);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [model, query]);
  useEffect(() => { if (copyStatus !== 'copied' && copyStatus !== 'failed') return; const timer = setTimeout(() => setCopyStatus('idle'), 2400); return () => clearTimeout(timer); }, [copyStatus]);
  const metadata = model?.pages[page];
  const sheet = model?.kind === 'sheet' ? model.sheets?.[page] : undefined;
  const sheetWidth = useMemo(() => {
    if (!sheet) return 0;
    // The virtual grid pads every sheet to at least twelve columns. Fitting
    // that padding makes even a small table unnecessarily hard to read.
    let last = 0;
    sheet.cells.forEach(cell => {
      if (cell.text || cell.formula) last = Math.max(last, cell.column);
    });
    for (const range of sheet.merges) last = Math.max(last, range.right);
    return sheet.columnWidths.slice(0, last).reduce((n, width) => n + width, 46);
  }, [sheet]);
  // Fit compact tables in the side panel. Large workbooks retain readable
  // glyphs, horizontal scrolling and the user's explicit zoom setting.
  const sheetFit = sheetWidth > 0 && dimensions.width > 48
    ? Math.max(0.75, Math.min(1, (dimensions.width - 14) / sheetWidth)) : 1;
  const devicePixelRatio = useDevicePixelRatio(kind !== 'sheet' && !customView && Boolean(model));
  // Only the outer box decides whether to reserve a scrollbar. At the
  // threshold, let the gutter use part of the margin before shrinking text.
  let stableGutter = false;
  let paged;
  if (kind !== 'sheet' && metadata && manualZoom === null) {
    const { width, height, outerWidth, outerHeight } = dimensions;
    const outer = pagedLayout(kind, metadata, outerWidth, outerHeight, devicePixelRatio);
    stableGutter = outer.pageHeight + 2 * PAGE_MARGIN > outerHeight;
    const widthAtFullHeight = (outerHeight - 2 * PAGE_MARGIN) / metadata.height * metadata.width;
    const fitWidth = stableGutter
      ? Math.max(width, Math.min(outerWidth, width + PAGE_MARGIN, widthAtFullHeight + 2 * PAGE_MARGIN))
      : width;
    paged = fitWidth === outerWidth && height === outerHeight
      ? outer : pagedLayout(kind, metadata, fitWidth, height, devicePixelRatio);
  }
  const editorFit = Math.max(0.1, Math.min(1, (dimensions.width - 2 * PAGE_MARGIN) / editorPaperWidth));
  const zoom = manualZoom ?? (customView ? editorFit : paged?.zoom ?? (kind === 'sheet' ? sheetFit : 1));
  const editorPaperStyle = { '--document-paper-width': `${editorPaperWidth}px`, '--document-paper-zoom': zoom,
    '--document-badge-zoom': 1 / zoom } as React.CSSProperties;
  const pageWidth = paged?.pageWidth ?? (metadata ? metadata.width * zoom : 0);
  const pageHeight = paged?.pageHeight ?? (metadata ? metadata.height * zoom : 0);
  const compactMargins = paged && pageWidth <= dimensions.width && pageWidth + 2 * PAGE_MARGIN > dimensions.width;
  const total = model?.pages.length ?? 0;
  const changePage = (value: number) => { if (total) setPage(Math.max(0, Math.min(total - 1, value))); };
  const changeZoom = (value: number) => setManualZoom(Math.min(2.5, Math.max(0.1, value)));
  const closeNarrowNavigation = () => {
    if (dimensions.shell >= 600) return;
    navigationToggle.current?.focus({ preventScroll: true });
    setNavigation(false);
  };
  const selectMatch = (match: Match) => {
    changePage(match.page);
    if (match.cell) setSheetTarget(previous => ({ page: match.page, address: match.cell!, request: (previous?.request ?? 0) + 1 }));
    else viewport.current?.scrollTo(0, 0);
    closeNarrowNavigation();
  };
  const copy = async () => {
    if (!model || !active || copyStatus === 'copying') return;
    const owner = copyIdentity; setCopyStatus('copying');
    try {
      const texts = [];
      for (let index = 0; index < model.pages.length; index++) { texts.push(await model.pageText(index)); if (currentCopyIdentity.current !== owner || !ownerActive.current) return; }
      const result = await (onCopyText ?? copyShareText)(texts.join('\n\n'));
      if (currentCopyIdentity.current === owner && ownerActive.current) setCopyStatus(result === false ? 'failed' : 'copied');
    } catch { if (currentCopyIdentity.current === owner && ownerActive.current) setCopyStatus('failed'); }
  };
  const Icon = kind === 'pptx' ? Presentation : kind === 'sheet' ? FileSpreadsheet : FileText;
  const title = filename.split(/[\\/]/).pop() || filename;
  const showNavigation = navigation && !customView && (model || searchOpen);
  const slideText = fileEdit && model?.kind === 'pptx' ? model.pages[page]?.slideText : undefined;
  const sheetEdit: FilePreviewEdit | undefined = fileEdit && kind === 'sheet' ? {
    ...fileEdit,
    submit: async (selection, instruction) => {
      await fileEdit.submit(selection, instruction);
      if (selection.kind === 'sheet') setEditedCell({ sheet: selection.sheet, address: selection.address, request: Date.now() });
    },
  } : undefined;
  const cellTarget = sheetTarget?.page === page ? sheetTarget : editedCell?.sheet === sheet?.name ? editedCell : undefined;
  const showFileHeader = (!embedded && !compactHeader) || expanded;
  const reload = () => onReload ? onReload() : setRefresh(value => value + 1);
  const selectNavigationPage = (index: number) => {
    changePage(index);
    closeNarrowNavigation();
  };
  const fullscreenButton = <InlineButton ref={expandButton} type="button" aria-label={expanded ? customView ? '返回对话' : '退出全屏预览' : '全屏预览'} data-modal-initial-focus={expanded || undefined} onClick={() => setExpanded(value => !value)}>
    {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}{expanded && customView && '返回对话'}
  </InlineButton>;
  const zoomPercent = Math.round(zoom * 100);
  const editorZoom = customView && <Select className="office-workbench__editor-zoom" density="compact" aria-label="文档缩放"
    value={manualZoom === null ? 'fit' : String(zoomPercent)}
    onChange={event => {
      if (event.target.value === 'fit') setManualZoom(null);
      else changeZoom(Number(event.target.value) / 100);
    }}>
    <option value="fit">{manualZoom === null ? `适合宽度 · ${zoomPercent}%` : '适合宽度'}</option>
    {EDITOR_ZOOM_LEVELS.map(percent => <option key={percent} value={percent}>{percent}%</option>)}
    {manualZoom !== null && !EDITOR_ZOOM_LEVELS.includes(zoomPercent) && <option value={zoomPercent}>{zoomPercent}%</option>}
  </Select>;
  const fileMenu = <FilePreviewMenu fileKey={path ?? filename}
    actions={[
      ...fileActions,
      ...(slideText?.length ? [{ label: selectSlideText ? '返回幻灯片选字' : '在文字列表中修改', icon: FileText, onSelect: () => setSelectSlideText(value => !value) }] : []),
      ...(!customView || onReload ? [{ label: compactHeader ? '重新读取文件' : '重新读取文档', icon: RotateCw, onSelect: reload, disabled: reloadDisabled }] : []),
    ]}
    layer={embedded ? 'calc(var(--echo-layer-dialog-local) + 3)' : expanded ? 'var(--echo-layer-dialog-popover)' : undefined} />;
  const workbench = <div ref={root} tabIndex={-1} className={`office-workbench office-workbench--${kind}${customView ? ' office-workbench--editing' : ''}${expanded ? ' office-workbench--expanded' : ''}${embedded ? ' office-workbench--embedded' : ''}`} aria-label={`${title} 文档工作台`} role={expanded ? 'dialog' : 'region'} aria-modal={expanded ? true : undefined}
    onKeyDown={event => {
      if (event.target instanceof HTMLElement && event.target.closest('input,textarea,select,[contenteditable="true"]')) return;
      if (event.key === 'PageDown' || event.key === 'PageUp') { event.preventDefault(); changePage(page + (event.key === 'PageDown' ? 1 : -1)); }
    }}>
    {showFileHeader && <header className="office-workbench__header">
      <span className="office-workbench__file-icon"><Icon size={19} aria-hidden /></span>
      <div className="office-workbench__file"><strong data-tip-overflow={title}>{title}</strong>{!customView && <span>{OFFICE_LABELS[kind]}{controls || fileEdit ? '' : ' · 只读预览'}</span>}</div>
      <div className="office-workbench__file-actions">
        {editorZoom}
        {fileMenu}
        {fullscreenButton}
      </div>
    </header>}
    {(!customView || !showFileHeader) && <div className={`office-workbench__toolbar${controls && !customView ? ' office-workbench__toolbar--document' : ''}`} role="toolbar" aria-label="文档查看工具">
      {!customView && <><InlineButton ref={navigationToggle} type="button" aria-label={kind === 'sheet' ? '切换工作表导航' : '切换页面缩略图'} title={kind === 'sheet' ? '工作表导航' : '页面缩略图'} aria-pressed={Boolean(showNavigation)} aria-controls={showNavigation ? navigationId : undefined} onClick={() => setNavigation(v => !v)}><PanelLeft size={17} /></InlineButton><span className="office-workbench__separator" />
        <InlineButton type="button" aria-label={kind === 'sheet' ? '上一个工作表' : '上一页'} disabled={!total || page === 0} onClick={() => changePage(page - 1)}><ChevronLeft size={17} /></InlineButton>
        <span className="office-workbench__page-count" aria-live="polite">{total ? `${page + 1} / ${total}` : '—'}</span>
        <InlineButton type="button" aria-label={kind === 'sheet' ? '下一个工作表' : '下一页'} disabled={!total || page + 1 >= total} onClick={() => changePage(page + 1)}><ChevronRight size={17} /></InlineButton>
        <span className="office-workbench__separator" /><InlineButton type="button" aria-label="搜索文档" title="搜索文档" aria-pressed={searchOpen} onClick={() => { setSearchOpen(value => !value); setNavigation(true); }}><Search size={16} /></InlineButton>
        {!controls && !hideCopyControl && <InlineButton type="button" aria-label="复制文档文本" title="复制文本" disabled={!model || copyStatus === 'copying'} onClick={() => void copy()}><Copy size={16} /></InlineButton>}</>}
      {controls && <div className="office-workbench__controls">{controls}</div>}
      <span className="office-workbench__toolbar-spacer" />
      <span className="office-workbench__copy-status" role="status">{copyStatus === 'copying' ? '正在复制…' : copyStatus === 'copied' ? '已复制文本' : copyStatus === 'failed' ? '复制失败，请重试' : ''}</span>
      {!showFileHeader && <>{editorZoom}{compactHeader && fileMenu}{fullscreenButton}</>}
    </div>}
    {notices && <div className="office-workbench__notices">{notices}</div>}
    <div className="office-workbench__body">
      {showNavigation && <aside id={navigationId} className="office-workbench__navigation" aria-label={kind === 'sheet' ? '工作表导航' : '文档页面导航'}>
        <div className="office-workbench__navigation-head"><strong>{query.trim() ? '搜索结果' : kind === 'sheet' ? '工作表' : kind === 'pptx' ? '幻灯片' : '页面'}</strong><span>{query.trim() ? `${matches.length}${searchTruncated ? '+' : ''}` : total}</span></div>
        {searchOpen && <div className="office-workbench__search"><Search size={14} /><Input embedded ref={searchInput} aria-label="搜索文档内容" placeholder="搜索文档内容" value={query} onChange={event => setQuery(event.target.value)} /><InlineButton type="button" aria-label="关闭文档搜索" onClick={() => { setSearchOpen(false); setQuery(''); }}><X size={13} /></InlineButton></div>}
        <div className="office-workbench__navigation-scroll">
          {query.trim() ? <>{searching ? <p role="status">正在搜索…</p> : searchError ? <p role="status">{searchError}</p> : matches.length ? <>{matches.map(match => <InlineButton className="office-search-result" type="button" key={`${match.page}:${match.cell ?? ''}`} aria-current={page === match.page && (!match.cell || sheetTarget?.address === match.cell && sheetTarget.page === match.page) ? 'page' : undefined} onClick={() => selectMatch(match)}><strong>{kind === 'sheet' ? `${model?.pages[match.page].label} · ${match.cell}` : `第 ${match.page + 1} 页`}</strong><span>{match.excerpt}</span></InlineButton>)}{searchTruncated && <p role="status">仅显示前 {SEARCH_RESULT_LIMIT} 条结果，请输入更具体的关键词。</p>}</> : <p role="status">没有找到匹配内容</p>}</>
            : model?.pages.map((item, index) => kind === 'sheet' ? <InlineButton type="button" key={index} className="office-sheet-tab-nav" aria-current={page === index ? 'page' : undefined} onClick={() => selectNavigationPage(index)}><FileSpreadsheet size={15} /><span>{item.label}</span></InlineButton>
              : <PageThumbnail key={index} model={model} index={index} selected={page === index} onSelect={() => selectNavigationPage(index)} />)}
        </div>
      </aside>}
      <main className={`office-workbench__viewport${stableGutter ? ' office-workbench__viewport--stable-gutter' : ''}`} ref={viewport} aria-label="文档画布">
        {customView ? <div className="office-workbench__custom" style={editorPaperStyle}>{children}</div> : error ? <div className="office-workbench__empty" role="alert"><FileText size={30} /><strong>暂时无法显示版式预览</strong><p>{error}</p><InlineButton type="button" onClick={reload}>重试预览</InlineButton>{fallback && <details><summary>查看可读取的内容</summary>{fallback}</details>}</div>
          : !model ? <div className="office-workbench__empty" role="status"><span className="office-workbench__spinner" /><strong>正在打开{OFFICE_LABELS[kind]}…</strong><p>正在读取页面与原始格式</p></div>
          : model.kind === 'sheet' && model.sheets ? <SpreadsheetCanvas key={page} sheet={model.sheets[page]} zoom={zoom} target={cellTarget} fileEdit={sheetEdit} />
          : metadata ? <div className={`office-workbench__stage${selectSlideText && slideText?.length ? ' office-workbench__stage--text' : ''}`} style={compactMargins ? { paddingInline: 0 } : undefined}>
            {selectSlideText && slideText?.length && fileEdit ? <SlideTextSelection text={slideText} edit={fileEdit} id={slideTextId} /> : null}
            <OfficePage model={model} index={page} width={pageWidth} height={pageHeight} onEscape={() => setExpanded(false)} onSelectionText={onSelectionText}
              fileEdit={selectSlideText ? undefined : fileEdit} />
          </div> : null}
      </main>
    </div>
    {model?.kind === 'sheet' && <div className="office-workbench__sheet-tabs" role="tablist" aria-label="工作表">{model.pages.map((sheet, i) => <InlineButton type="button" key={i} role="tab" aria-selected={page === i} onClick={() => changePage(i)}>{sheet.label}</InlineButton>)}</div>}
    {!customView && <footer className="office-workbench__footer">
      <span className="office-workbench__document-status" title={model?.notes.join(' ')}>{model?.notes.length ? model.notes[0] : total ? `${total} ${kind === 'sheet' ? '个工作表' : '页'}${kind === 'pptx' ? ` · ${Math.abs((metadata?.width ?? 1280) / (metadata?.height ?? 720) - 16/9) < .02 ? '16:9' : Math.abs((metadata?.width ?? 1280) / (metadata?.height ?? 720) - 4/3) < .02 ? '4:3' : '自定义画布'}` : ''}` : OFFICE_LABELS[kind]}</span>
      {total > 0 && <label className="office-workbench__page-jump"><span>{kind === 'sheet' ? '工作表' : '页码'}</span><Input embedded type="number" aria-label={kind === 'sheet' ? '跳转到工作表' : '跳转到页码'} min={1} max={total} value={page + 1} onChange={e => { const n = Number(e.target.value); if (Number.isInteger(n) && n > 0) changePage(n - 1); }} /><span>/ {total}</span></label>}
      <div className="office-workbench__zoom"><InlineButton type="button" aria-label="缩小文档" disabled={zoom <= 0.1} onClick={() => changeZoom(zoom - 0.1)}><Minus size={14} /></InlineButton><input type="range" aria-label="文档缩放" min={10} max={250} step={5} value={Math.round(zoom * 100)} onChange={e => changeZoom(Number(e.target.value) / 100)} /><InlineButton type="button" aria-label="放大文档" disabled={zoom >= 2.5} onClick={() => changeZoom(zoom + 0.1)}><Plus size={14} /></InlineButton><span>{Math.round(zoom * 100)}%</span><InlineButton type="button" aria-label={kind === 'pptx' ? '适合窗口' : kind === 'sheet' ? '实际大小' : '适合宽度'} title={kind === 'pptx' ? '适合窗口' : kind === 'sheet' ? '实际大小' : '适合宽度'} onClick={() => setManualZoom(null)}><Scan size={15} /></InlineButton></div>
    </footer>}
  </div>;
  return <WorkbenchSurface expanded={expanded}>{workbench}</WorkbenchSurface>;
}
