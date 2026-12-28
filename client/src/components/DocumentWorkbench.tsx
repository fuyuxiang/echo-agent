import { InlineButton } from "@/components/Button";
import { Select } from "@/components/Select";
import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { Bold, Italic, Underline, List, ListOrdered, AlignLeft, AlignCenter, AlignRight, Undo2, Redo2, Table2, Download, History, Sparkles, Pencil, Check, Copy, Plus, Trash2, RotateCw, FileText, Type } from 'lucide-react';
import { DocumentCanvas } from './DocumentCanvas';
import { DocumentSelectionFeedback, type DocumentFeedbackFailure, type DocumentSelection } from './DocumentSelectionFeedback';
import { FilePreview } from './FilePreview';
import { ActionMenuItem, ActionMenu } from './ActionMenu';
import { documentSession, InlineDocumentFeedback, PendingDocumentFeedback, type DocumentEditContext, type DocumentSnapshot } from '@/lib/document-workspace';
import { friendlyError } from '@/lib/error-format';
import { markdownToDocument, markdownDocumentLimitations, normalizeDocument, documentText } from '@/lib/document-model';
import { documentEditorExtensions, editorSelectionText, matchesDocumentComment } from '@/lib/document-editor-schema';
import { importDocxDocument } from '@/lib/docx-document';
import { readZipFromBase64, makeDocZipReader } from '@/lib/zip-reader';
import { copyShareText } from '@/lib/share';
import { registerDocumentArtifact } from '@/lib/artifact-catalog';
import type { DocumentExportReceipt } from '@/lib/document-export';
import { useSessionsStore } from '@/stores/sessions-store';
import type { SessionArtifact } from '@/lib/session-artifacts';
import OfficeWorkbench from './office/OfficeWorkbench';
import { FilePreviewMenu, type FilePreviewAction } from './FilePreviewMenu';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { FilePreviewEdit } from '@/lib/file-preview-edit';
import { normalizeWordParagraph, resolvedWordLayout, wordPageAttributes } from '@/lib/word-layout';

function WordParagraphControls({ editor }: { editor: Editor }) {
  const kind = editor.isActive('heading') ? 'heading' : 'paragraph';
  const format = normalizeWordParagraph(editor.getAttributes(kind).wordFormat);
  const fields = [
    { name: 'fontSize', label: '字号', unit: '磅', options: [10.5, 11, 12, 14, 16, 18, 20, 22] },
    { name: 'lineSpacing', label: '行距', unit: '倍', options: [1, 1.15, 1.25, 1.5, 2] },
    { name: 'firstLineChars', label: '首行缩进', unit: '字', options: [0, 1, 2, 3, 4] },
  ] as const;
  return fields.map(({ name, label, unit, options }) => {
    const value = format[name];
    const sizes: number[] = [...options];
    if (value !== undefined && !sizes.includes(value)) sizes.push(value);
    return <Select key={name} density="compact" aria-label={label} value={value ?? ''} onChange={event => {
      const selected = event.target.value;
      editor.chain().focus().command(({ tr }) => {
        const { from, to } = tr.selection;
        tr.doc.nodesBetween(from, to, (node, position) => {
          if (node.type.name !== 'paragraph' && node.type.name !== 'heading') return;
          const wordFormat = normalizeWordParagraph(node.attrs.wordFormat);
          if (selected === '') delete wordFormat[name];
          else wordFormat[name] = Number(selected);
          if (name === 'lineSpacing') delete wordFormat.lineHeightPt;
          if (name === 'firstLineChars') delete wordFormat.firstLineIndent;
          tr.setNodeMarkup(position, undefined, { ...node.attrs, wordFormat });
          return false;
        });
        return true;
      }).run();
    }}>
      <option value="">{label} · 按样式</option>
      {sizes.sort((a, b) => a - b).map(size => <option key={size} value={size}>{size} {unit}</option>)}
    </Select>;
  });
}

export interface DocumentWorkbenchProps {
  path: string; sessionId: string; cwd?: string; content?: string;
  active?: boolean;
  compactHeader?: boolean;
  onToast?: (message:string)=>void;
  onAskAgent?: (context:DocumentEditContext)=>void;
  onOpenArtifact?: (artifact:SessionArtifact)=>void;
  onEditModeChange?: (editing:boolean)=>void;
  onSourceMissingChange?: (missing:boolean)=>void;
  onReload?: ()=>void;
  sourceRevision?: number;
  agentDisabled?: boolean;
  previewActions?: readonly FilePreviewAction[];
  fileEdit?: FilePreviewEdit;
}

function documentStatus(state:DocumentSnapshot):string {
  if(state.operation==='restore')return '正在恢复历史版本…';
  if(state.operation==='copy')return '正在创建副本…';
  if(state.operation==='reload')return '正在读取最新稿…';
  if(state.phase==='loading')return '正在读取编辑稿…';
  if(state.phase==='saving')return '正在保存编辑稿…';
  if(state.phase==='dirty')return '正在保存修改…';
  if(state.phase==='conflict')return '存在版本冲突';
  if(state.phase==='error') {
    if(state.failure==='save')return '编辑稿保存失败 · 修改已保留';
    return state.record?'读取最新稿失败 · 当前内容已保留':'原件内容预览 · 编辑工作区不可用';
  }
  if(!state.record)return '原件内容预览';
  if(state.publishing)return '正在更新 Word…';
  if(state.syncError)return '编辑稿已保存 · Word 同步失败';
  return state.record.revision===state.record.exportedRevision?'已保存 · Word 已同步':'编辑稿已保存 · Word 待同步';
}

export default function DocumentWorkbench({path,sessionId,cwd,content,active=true,compactHeader=false,onToast,onAskAgent,onOpenArtifact,onEditModeChange,onSourceMissingChange,onReload,sourceRevision,agentDisabled,previewActions,fileEdit}:DocumentWorkbenchProps) {
  const recoverMissingOnly=content===undefined;
  const session=useMemo(()=>documentSession(sessionId,path,recoverMissingOnly),[sessionId,path,recoverMissingOnly]);
  const state=useSyncExternalStore(session.subscribe,session.snapshot,session.snapshot);
  const [editing,setEditing]=useState(false),[busy,setBusy]=useState(false),[showHistory,setShowHistory]=useState(false);
  const [showFormat,setShowFormat]=useState(false),[showOriginal,setShowOriginal]=useState(false);
  const [stalePreview,setStalePreview]=useState(false);
  const [agentHighlight,setAgentHighlight]=useState<{from:number;to:number}|null>(null);
  const pendingFeedback=useContext(PendingDocumentFeedback);
  const inlineFeedback=useContext(InlineDocumentFeedback);
  const [,transaction]=useState(0);
  const selection=useRef('');
  const viewEpoch=useRef(0);
  useLayoutEffect(()=>{viewEpoch.current++;return()=>{viewEpoch.current++;};},[session,active]);
  // A hidden view cannot navigate, but its pending action must still unlock
  // this document after completion, including when the panel has reopened.
  const actions=useMemo(()=>({pending:0,mounted:false}),[session]);
  useLayoutEffect(()=>{actions.mounted=true;setBusy(actions.pending>0);return()=>{actions.mounted=false;};},[actions]);
  const limitationsId=useId();
  const markdown=/\.(md|markdown|mdown|mdx)$/i.test(path);
  const locked=busy || Boolean(state.operation);
  const sourceMissing=recoverMissingOnly || state.opened?.sourceMissing===true;
  useLayoutEffect(()=>{onSourceMissingChange?.(sourceMissing);},[onSourceMissingChange,sourceMissing]);
  const record=sourceMissing ? (state.failure==='read'?null:state.opened?.document) : state.record;
  const request=inlineFeedback?.request;
  const inlineRequest=request && request.context.path===record?.path ? request : null;
  const applying=Boolean(inlineRequest && inlineFeedback?.running);
  const feedbackDisabled=inlineFeedback ? inlineFeedback.disabled : agentDisabled;
  const editingDocument=!sourceMissing && (markdown ? editing : Boolean(record) && !showOriginal && !record?.externalChange);
  const seenRevision = useRef(sourceRevision);
  useEffect(() => {
    if (seenRevision.current === sourceRevision || !active || locked ||
        state.hasUnsavedChanges || state.phase === 'conflict' || state.phase === 'loading') return;
    seenRevision.current = sourceRevision;
    // Existing editable drafts use the normal external-change/conflict path.
    if (record) void session.refresh();
    else onReload?.();
  }, [active, locked, record, state.hasUnsavedChanges, state.phase, onReload, sourceRevision, session]);
  const initial=useMemo(()=>{
    if (content===undefined) return null;
    try {
      if (markdown) {
        const limitations=markdownDocumentLimitations(content);
        if (new TextEncoder().encode(content).length>256*1024) limitations.push('仅供阅读的截断内容');
        return {document:markdownToDocument(content),limitations};
      }
      return importDocxDocument(makeDocZipReader(readZipFromBase64(content)));
    } catch {return null;}
  },[path,content,markdown]);
  const model=sourceMissing ? record?.document : state.draft ?? initial?.document;
  const editor=useEditor({
    extensions:documentEditorExtensions(),
    content:model ?? {type:'doc',content:[{type:'paragraph'}]},
    editable:false,
    editorProps:{attributes:{class:'document-paper document-editor', 'aria-label':'文档编辑区',role:'textbox','aria-multiline':'true'}},
    onUpdate:({editor:current})=>{if(!current.isEditable || !session.snapshot().record)return;setAgentHighlight(null);try {session.edit(normalizeDocument(current.getJSON()));}catch(error){const previous=session.snapshot().draft;if(previous)current.commands.setContent(previous,{emitUpdate:false});onToast?.(String(error));}},
    onSelectionUpdate:({editor:current})=>{selection.current=editorSelectionText(current.state.doc,current.state.selection.from,current.state.selection.to).slice(0,8000);transaction(value=>value+1);},
    onTransaction:()=>transaction(value=>value+1),
  },[session]);
  const writable=active && editingDocument && Boolean(record) && !locked && !applying && (markdown || state.phase!=='conflict');
  useLayoutEffect(()=>{editor?.setEditable(writable, false);},[editor,writable]);
  const displayedRevision=useRef<{session:typeof session; revision:number} | null>(null);
  useEffect(()=>{
    if(!editor || !state.draft)return;
    const previous=displayedRevision.current;
    if (record) displayedRevision.current={session,revision:record.revision};
    if(JSON.stringify(normalizeDocument(editor.getJSON()))===JSON.stringify(state.draft))return;
    const next=editor.schema.nodeFromJSON(state.draft);
    const previousContent=editor.state.doc.content;
    const start=previousContent.findDiffStart(next.content);
    const end=previousContent.findDiffEnd(next.content);
    editor.commands.setContent(next,{emitUpdate:false});
    setAgentHighlight(!markdown && previous?.session===session && record?.actor==='Agent 修改' &&
      record.revision>previous.revision && start!==null && end && end.b>start ? {from:start,to:end.b} : null);
  },[editor,markdown,record,session,state.draft]);
  useEffect(()=>{
    if(!agentHighlight)return;
    const timer=setTimeout(()=>setAgentHighlight(null),1500);
    return ()=>clearTimeout(timer);
  },[agentHighlight]);
  useEffect(()=>{onEditModeChange?.(active && editingDocument);return()=>onEditModeChange?.(false);},[active,editingDocument,onEditModeChange]);
  useEffect(()=>{
    if(!active)return;
    void session.refresh();
    const interval=setInterval(()=>{if(document.visibilityState!=='hidden')void session.refresh();},2500);
    const refresh=()=>{void session.refresh();};window.addEventListener('focus',refresh);
    let disposed=false,unlisten:(()=>void)|undefined;
    void listen<{sessionId:string;path:string}>('document-workspace-changed',event=>{if(event.payload.sessionId===sessionId && event.payload.path===state.record?.path)refresh();}).then(stop=>{if(disposed)stop();else unlisten=stop;}).catch(()=>{});
    return()=>{clearInterval(interval);window.removeEventListener('focus',refresh);disposed=true;unlisten?.();};
  },[active,session,sessionId,state.record?.path]);
  // DocumentSession owns durable saves. Only the initiating view may navigate,
  // inject composer context, or report a transient result after they finish.
  const run=async(action:(isCurrent:()=>boolean)=>Promise<unknown>,reportError=(error:unknown)=>onToast?.(String(error).replace(/^Error:\s*/,'')))=>{
    if(!active)return;
    const epoch=viewEpoch.current,isCurrent=()=>actions.mounted && viewEpoch.current===epoch;
    actions.pending++;
    setBusy(true);
    try{await action(isCurrent);}catch(error){if(isCurrent())reportError(error);}
    finally{actions.pending--;if(actions.mounted)setBusy(actions.pending>0);}
  };
  const openExport=(receipt:DocumentExportReceipt, documentTitle:string, navigate:boolean)=>{
    const title=useSessionsStore.getState().independent.find(item=>item.sessionId===sessionId)?.title ?? documentTitle;
    const artifact=registerDocumentArtifact(receipt,sessionId,title,cwd ?? '');
    if(navigate)onOpenArtifact?.(artifact);
  };
  const exportDocument=(format:'docx'|'pdf')=>run(async isCurrent=>{
    if(!record)return;
    const receipt=sourceMissing ? await session.export(format,record.revision) : await session.export(format);
    if(!receipt)return;
    if(isCurrent())onToast?.(receipt.editableSourceWarning ?? (sourceMissing?'已导出恢复的编辑稿':'已导出当前版本'));
    if(sourceMissing || format==='docx')openExport(receipt,record.title,isCurrent());
  });
  const createCopy=()=>run(async isCurrent=>{
    if(!model)return;
    try {
      const record=await session.copy(model,state.record?undefined:content);
      openExport({path:record.path,format:'docx',sha256:record.fileSha256,byteSize:record.byteSize},record.title,isCurrent());
      if(isCurrent())onToast?.('已创建可编辑副本，原件已保留');
    } catch(error) {
      if(isCurrent() && !state.record && String(error).includes('DOCUMENT_EXTERNAL_CHANGE:')) {
        setStalePreview(true);
        return;
      }
      throw error;
    }
  });
  const askAgent=()=>run(async isCurrent=>{
    await session.flush();if(!isCurrent())return;const record=session.snapshot().record;if(!record)return;
    if(record.externalChange)throw new Error('原 Word 文件已有外部修改，请先另存为副本');
    onAskAgent?.({sessionId,path:record.path,title:record.title,revision:record.revision,selectedText:selection.current});
    setEditing(false);
  });
  const submitFeedback=async (selected:DocumentSelection,instruction:string,syncAfterRevision?:number) => {
    let failure: DocumentFeedbackFailure | undefined;
    let submittedRevision: number | undefined;
    await run(async isCurrent=>{
      if (syncAfterRevision!==undefined) {
        await session.refresh();
        const latest=session.snapshot().record;
        if (!latest || latest.revision<=syncAfterRevision) throw new Error('修改后的版本暂不可读');
        await session.publish();
        return;
      }
      await session.flush();
      if (!isCurrent() || !(inlineFeedback || onAskAgent)) return;
      const snapshot=session.snapshot();
      const current=snapshot.record;
      if (!current || current.externalChange || snapshot.opened?.sourceMissing) throw new Error('文档已变化，请重新打开文档后再添加意见');
      const {selectedText,...anchor}=selected;
      if (!matchesDocumentComment(current.document,anchor,selectedText)) throw new Error('选中的文字已变化，请重新选择后再提交');
      submittedRevision=current.revision;
      const context:DocumentEditContext={sessionId,path:current.path,title:current.title,revision:current.revision,selectedText,comment:{...anchor,instruction}};
      editor?.commands.setTextSelection(selected.to);
      if (inlineFeedback) {
        setAgentHighlight(null);
        try {
          if (!await inlineFeedback.send(context,instruction)) throw new Error('当前无法提交修改，请重试');
        } finally {
          await session.refresh();
        }
      } else {
        onAskAgent?.(context);
      }
    },error=>{
      // The native edit commits a version before it publishes the Word file.
      // Once that version exists, retry publication without repeating the rewrite.
      const savedDraft=String(error).replace(/^Error:\s*/,'').startsWith('修改已保存到版本历史，暂时无法更新原 Word 文件');
      const syncRevision=syncAfterRevision ?? (savedDraft ? submittedRevision : undefined);
      failure=syncRevision===undefined ? {message:friendlyError(error)} : {message:'文字已修改，Word 文件尚未同步',syncAfterRevision:syncRevision};
    });
    return failure;
  };
  const status=sourceMissing ? `原件缺失 · 已恢复编辑稿${record ? ` · 版本 ${record.revision}` : ''}` : documentStatus(state);
  const retryRead=state.failure==='read'||!state.record;
  const editingWorkspaceUnavailable=!record && state.phase==='error';
  const copyHint = initial?.limitations.length
    ? `此文件包含${initial.limitations.join('、')}，暂不能完整转换为可编辑 Word 副本。`
    : !model && markdown && !sourceMissing ? '当前内容无法转换为可编辑 Word 副本。' : undefined;
  const copyDisabled = !model || locked || state.phase === 'loading' || editingWorkspaceUnavailable
    || Boolean(initial?.limitations.length) || stalePreview || !state.opened;
  const copyAction: FilePreviewAction = {
    label: '创建可编辑副本',
    icon: Pencil,
    disabled: copyDisabled,
    describedBy: copyHint ? limitationsId : undefined,
    onSelect: () => void createCopy(),
  };
  const filename = path.split(/[\\/]/).pop() ?? path;
  const workbenchNotices = <>
    {!markdown && !sourceMissing && state.operation==='restore' && <p role="status" className="document-workbench__hint">正在恢复历史版本…</p>}
    {sourceMissing && <div className="document-workbench__notice">
      <p>当前显示已保存的编辑稿。可另存为 Word 或 PDF，原路径不会被写入。</p>
      {onReload && <InlineButton type="button" disabled={locked} onClick={onReload}>重新检查原件</InlineButton>}
    </div>}
    {!record && !sourceMissing && copyHint && <p id={limitationsId} className="document-workbench__hint">{copyHint}</p>}
    {!record && stalePreview && <div className="document-workbench__notice" role="alert">
      <p>原文件已变化或预览未包含完整内容，请重新读取后再创建副本。</p>
      {onReload && <InlineButton type="button" onClick={onReload}>重新读取文件</InlineButton>}
    </div>}
    {!sourceMissing && (state.message||state.record?.externalChange) && <div className="document-workbench__notice" role="alert">
      <p>{state.message || 'Word 文件已在其他位置修改。编辑稿已保留，请另存为副本，避免覆盖外部修改。'}</p>
      {editingWorkspaceUnavailable && <p>仍可阅读和复制原件内容。</p>}
      {state.phase==='conflict' && <InlineButton type="button" disabled={locked} onClick={()=>void run(()=>session.refresh(true))}>放弃本地改动，读取最新稿</InlineButton>}
      {(state.phase==='conflict'||state.record?.externalChange) && <InlineButton type="button" disabled={locked} onClick={()=>void createCopy()}>将我的修改另存为副本</InlineButton>}
      {state.phase==='error' && <InlineButton type="button" disabled={locked} onClick={()=>void run(()=>retryRead?session.refresh():session.flush())}>{retryRead?(state.record?'重试读取':'重试加载编辑工作区'):'重试保存'}</InlineButton>}
      {!state.record && !stalePreview && onReload && <InlineButton type="button" disabled={locked} onClick={onReload}>重新读取原件</InlineButton>}
    </div>}
    {!sourceMissing && state.syncError && !state.record?.externalChange && <div className="document-workbench__notice" role="alert">
      <p>编辑稿已保留，Word 文件尚未更新：{state.syncError}</p>
      <InlineButton type="button" disabled={locked||state.publishing||state.phase==='conflict'} onClick={()=>void run(()=>session.publish())}>重试同步 Word</InlineButton>
    </div>}
    {showHistory && record && <div className="document-workbench__history" aria-label="文档版本列表">
      <p>{sourceMissing?'原件缺失时可查看历史版本记录。':'恢复历史会创建新版本，当前版本仍会保留。'}</p>
      {[record,...[...record.history].reverse()].map(version=>{
        const current=version.revision===record.revision;
        const time=new Date(version.savedAt);
        return <div key={version.revision} aria-current={current?'true':undefined}>
          <span className="document-workbench__version"><strong>版本 {version.revision}{current?' · 当前版本':''}</strong>
            <span>{version.actor} · <time dateTime={time.toISOString()}>{time.toLocaleString()}</time></span></span>
          {!current && !sourceMissing && <InlineButton type="button" disabled={locked||applying||state.phase==='conflict'} onClick={()=>void run(()=>session.restore(version.revision))}>恢复此版本</InlineButton>}
        </div>;
      })}
    </div>}
  </>;
  if (markdown && !sourceMissing && !record && content !== undefined) {
    const fileActions = [...(previewActions ?? []), copyAction];
    if (onReload) fileActions.push({ label: '重新读取文件', icon: RotateCw, onSelect: onReload, disabled: locked });
    return <section className="document-workbench document-workbench--markdown-preview" aria-label="文档工作区">
      <FilePreview filename={filename} path={path} content={content} compactHeader fileEdit={fileEdit}
        fileActions={fileActions}
        notices={<>
          {state.operation === 'copy' && <p className="document-workbench__hint" role="status">正在创建副本…</p>}
          {workbenchNotices}
        </>} />
    </section>;
  }
  if(!model && sourceMissing)return <div className="document-workbench">
    {state.phase==='loading' ? <p role="status">正在读取已恢复的编辑稿…</p> : <p role="alert">{state.message || '原文件已移动或删除，没有可打开的已保存编辑稿。'}</p>}
    {state.phase!=='loading' && onReload && <InlineButton type="button" onClick={onReload}>重新检查原件</InlineButton>}
  </div>;
  if(!model)return <section className="document-workbench document-workbench--unified" aria-label="文档工作区"><OfficeWorkbench filename={filename} path={path} content={content ?? ''} active={active} compactHeader={compactHeader} fileActions={previewActions} onReload={onReload}
    notices={<p className="document-workbench__hint">此文档暂不支持内容编辑，可继续查看原件版式。</p>}/></section>;
  const workbenchActions = (
    <div className="document-workbench__actions">
      <span className="document-workbench__status" role="status">{status}</span>
      {record ? <>
        {!sourceMissing && <>
          <InlineButton type="button" disabled={locked} aria-pressed={editing} onClick={()=>setEditing(value=>!value)}>{editing?<Check size={14}/>:<Pencil size={14}/>}{editing?'完成编辑':'编辑'}</InlineButton>
          {onAskAgent && <InlineButton type="button" disabled={locked||agentDisabled||state.phase==='conflict'} onMouseDown={event=>event.preventDefault()} onClick={()=>void askAgent()}><Sparkles size={14}/>让 Agent 修改{selection.current?'选中内容':''}</InlineButton>}
          <InlineButton type="button" disabled={locked||state.publishing||state.phase==='conflict'||record.externalChange} onClick={()=>void run(()=>session.publish())}>{state.syncError?'重试更新 Word':'保存到 Word'}</InlineButton>
        </>}
        <ActionMenu busy={locked||state.phase==='conflict'} label="导出文档" menuLabel="文档导出格式" menuZIndex="var(--echo-layer-dialog-popover)" trigger={<Download size={15}/>}>
          {({close})=><>{(['docx','pdf'] as const).map(format=><ActionMenuItem type="button" role="menuitem" disabled={locked||state.phase==='conflict'} className="topbar-actions__item" key={format} onClick={()=>{close(true);void exportDocument(format);}}>另存为 {format==='docx'?'Word':'PDF'}</ActionMenuItem>)}</>}
        </ActionMenu>
        <InlineButton type="button" aria-label="文档修改历史" aria-expanded={showHistory} onClick={()=>setShowHistory(value=>!value)}><History size={15}/></InlineButton>
      </> : null}
      <InlineButton type="button" aria-label="复制文本" onClick={()=>{if(!active)return;const epoch=viewEpoch.current;void copyShareText(documentText(model)).then(ok=>{if(actions.mounted && viewEpoch.current===epoch)onToast?.(ok?'已复制文件内容':'复制失败');});}}><Copy size={14}/></InlineButton>
    </div>
  );
  const editingCanvas = <>
    {editingDocument && editor && (markdown || showFormat) && <fieldset disabled={!writable} className="document-workbench__format" role="toolbar" aria-label="文档格式">
      <Select density="compact" aria-label="段落样式" value={editor.isActive('heading',{level:1})?'1':editor.isActive('heading',{level:2})?'2':editor.isActive('heading',{level:3})?'3':'0'} onChange={event=>{const level=Number(event.target.value);if(level)editor.chain().focus().toggleHeading({level:level as 1|2|3}).run();else editor.chain().focus().setParagraph().run();}}><option value="0">正文</option><option value="1">标题 1</option><option value="2">标题 2</option><option value="3">标题 3</option></Select>
      {!markdown && <WordParagraphControls editor={editor}/>}
      {[
        ['加粗',Bold,()=>editor.chain().focus().toggleBold().run(),editor.isActive('bold')],
        ['斜体',Italic,()=>editor.chain().focus().toggleItalic().run(),editor.isActive('italic')],
        ['下划线',Underline,()=>editor.chain().focus().toggleUnderline().run(),editor.isActive('underline')],
        ['无序列表',List,()=>editor.chain().focus().toggleBulletList().run(),editor.isActive('bulletList')],
        ['有序列表',ListOrdered,()=>editor.chain().focus().toggleOrderedList().run(),editor.isActive('orderedList')],
        ['左对齐',AlignLeft,()=>editor.chain().focus().setTextAlign('left').run(),editor.isActive({textAlign:'left'})],
        ['居中对齐',AlignCenter,()=>editor.chain().focus().setTextAlign('center').run(),editor.isActive({textAlign:'center'})],
        ['右对齐',AlignRight,()=>editor.chain().focus().setTextAlign('right').run(),editor.isActive({textAlign:'right'})],
      ].map(([label,Icon,action,active])=>{const ButtonIcon=Icon as typeof Bold;return <InlineButton type="button" key={String(label)} aria-label={String(label)} data-tip={String(label)} aria-pressed={Boolean(active)} onMouseDown={event=>event.preventDefault()} onClick={()=>{(action as ()=>void)();transaction(value=>value+1);}}><ButtonIcon size={15}/></InlineButton>;})}
      <InlineButton type="button" aria-label="撤销编辑" data-tip="撤销" disabled={!editor.can().undo()} onClick={()=>editor.chain().focus().undo().run()}><Undo2 size={15}/></InlineButton>
      <InlineButton type="button" aria-label="重做编辑" data-tip="重做" disabled={!editor.can().redo()} onClick={()=>editor.chain().focus().redo().run()}><Redo2 size={15}/></InlineButton>
      <InlineButton type="button" aria-label="插入表格" data-tip="插入表格" onClick={()=>editor.chain().focus().insertTable({rows:3,cols:3,withHeaderRow:true}).run()}><Table2 size={15}/></InlineButton>
      {editor.isActive('table') && <ActionMenu busy={locked} label="表格操作" menuLabel="表格编辑操作" menuZIndex="var(--echo-layer-dialog-popover)" trigger={<Plus size={15}/>}>
        {({close})=><>{[['在下方添加行',()=>editor.chain().focus().addRowAfter().run()],['在右侧添加列',()=>editor.chain().focus().addColumnAfter().run()],['删除当前行',()=>editor.chain().focus().deleteRow().run()],['删除当前列',()=>editor.chain().focus().deleteColumn().run()],['删除整个表格',()=>editor.chain().focus().deleteTable().run()]].map(([label,action])=><ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" key={String(label)} onClick={()=>{close();(action as ()=>void)();}}>{String(label).startsWith('删除')?<Trash2 size={14}/>:<Plus size={14}/>}{String(label)}</ActionMenuItem>)}</>}
      </ActionMenu>}
    </fieldset>}
    <div className="document-workbench__canvas" {...(!markdown && editingDocument ? wordPageAttributes(model) : {})} aria-busy={applying || undefined} onMouseUp={()=>{if(!editingDocument){const selected=window.getSelection();selection.current=selected?.anchorNode && selected.focusNode && selected.rangeCount && selected.getRangeAt(0).commonAncestorContainer.parentElement?.closest('.document-workbench__canvas')?selected.toString().slice(0,8000):'';transaction(value=>value+1);}}}>
      {editingDocument?<EditorContent editor={editor}/>:<DocumentCanvas document={model} word={!markdown}/>}
    </div>
    {!markdown && editingDocument && editor && record && <DocumentSelectionFeedback editor={editor} active={active}
      documentId={record.path} revision={record.revision} highlight={agentHighlight}
      submittingDirectly={Boolean(inlineFeedback)} request={applying ? inlineRequest?.context : null}
      canComment={Boolean((inlineFeedback || onAskAgent) && !feedbackDisabled && !pendingFeedback?.comment && writable)} onSubmit={submitFeedback} />}
    {sourceMissing && <small className="document-workbench__footnote">内容与基础格式实时呈现。Word 的分页和复杂排版以导出文件为准。</small>}
  </>;
  if (!markdown && content !== undefined && !sourceMissing) {
    const pendingDraft = state.hasUnsavedChanges || Boolean(record && record.revision !== record.exportedRevision);
    const fileActions: FilePreviewAction[] = [...(previewActions ?? [])];
    if (record) {
      if (!record.externalChange) fileActions.push({ label: showOriginal ? '返回可编辑文稿' : '查看原始版式', icon: FileText,
        disabled: locked, onSelect: () => setShowOriginal(value => !value) });
      if (editingDocument) fileActions.push({ label: showFormat ? '隐藏格式工具' : '显示格式工具', icon: Type, onSelect: () => setShowFormat(value => !value) });
      fileActions.push({ label: '文档修改历史', icon: History, onSelect: () => setShowHistory(value => !value) },
        { label: '另存为 Word', icon: Download, disabled: locked || state.phase==='conflict', onSelect: () => void exportDocument('docx') },
        { label: '另存为 PDF', icon: Download, disabled: locked || state.phase==='conflict', onSelect: () => void exportDocument('pdf') });
    } else {
      fileActions.push(copyAction);
    }
    return <section className="document-workbench document-workbench--unified" aria-label="文档工作区">
      <OfficeWorkbench filename={filename} path={path} content={content} active={active} compactHeader={compactHeader}
        notices={workbenchNotices} fileActions={fileActions} onReload={onReload} hideCopyControl
        editorPaperWidth={resolvedWordLayout(model).page.width * 4 / 3}
        reloadDisabled={locked || applying || state.hasUnsavedChanges}
        sourceRevision={`${record?.fileSha256 ?? ''}:${state.opened?.fileSha256 ?? ''}`}
        loadContent={async () => {
          const data = await invoke<string>('read_file_base64', { path: state.opened?.path ?? path, maxBytes: 8 * 1024 * 1024 });
          return typeof data === 'string' && data ? `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${data}` : content;
        }}
        fallback={<DocumentCanvas document={model} word/>} onSelectionText={text=>{selection.current=text.slice(0,8000);transaction(value=>value+1);}}
      >{editingDocument || !showOriginal && pendingDraft ? editingCanvas : undefined}</OfficeWorkbench>
    </section>;
  }
  return <section className="document-workbench" aria-label="文档工作区">
    {compactHeader ? <div className="workspace-document-tools">
      {workbenchActions}
      <FilePreviewMenu fileKey={path} actions={[...(previewActions ?? []), ...(onReload ? [
        { label: "重新读取文件", icon: RotateCw, onSelect: onReload, disabled: locked || editingDocument || state.hasUnsavedChanges },
      ] : [])]} />
    </div> : workbenchActions}
    {workbenchNotices}{editingCanvas}
  </section>;
}
