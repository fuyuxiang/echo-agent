import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType } from 'docx';
import { PDFDocument } from 'pdf-lib';
import '../../src/styles/index.css';
import {ToolSidePanel} from '../../src/components/ToolSidePanel';
import {markdownToDocument} from '../../src/lib/document-model';
import type {EditableDocument,DocumentEditContext,InlineDocumentRequest} from '../../src/lib/document-workspace';
import * as documentWorkspace from '../../src/lib/document-workspace';
import type {SessionArtifact} from '../../src/lib/session-artifacts';
import type {DocumentNode} from '../../src/lib/document-model';
document.documentElement.setAttribute("data-theme",new URLSearchParams(location.search).get("theme") ?? "light");
const scenario=new URLSearchParams(location.search).get('scenario');
const missing=scenario==='missing-source';
const path=missing?'/review/缺少原件.docx':scenario?.startsWith('markdown')?'/review/文档说明.md':scenario==='inline'?'/review/选区修改.docx':'/review/家庭亲子作息表.docx';
let markdownContent=scenario==='markdown-simple'||scenario==='markdown-selection'?'# 可编辑说明\n\n**保留格式**与普通段落。':'# 原文阅读\n\n![架构示意](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGHkAAAAASUVORK5CYII=)\n\n公式 $x^2+1$\n\n```mermaid\ngraph LR; A-->B\n```';
const initial:EditableDocument={id:'review-doc',sessionId:'document-review',path,title:'家庭亲子作息表',revision:1,exportedRevision:1,fileSha256:'a'.repeat(64),byteSize:100,document:markdownToDocument('# 家庭亲子作息表\n\n让每天的安排清晰、从容。\n\n| 时间 | 儿童安排 | 家长安排 |\n| --- | --- | --- |\n| 6:30 | 起床、洗漱 | 准备早餐 |\n| 7:00 | 早餐、整理书包 | 陪伴用餐 |'),history:[],actor:'生成文档',savedAt:Date.now()};
const records:Record<string,EditableDocument>=JSON.parse(localStorage.getItem('document-review-records') ?? '{}');
if(!scenario?.startsWith('markdown'))records[path]??=initial;
if(missing)records[path]={...initial,revision:2,document:markdownToDocument('# 已从备份恢复的内容')};
const calls:{command:string;args:any}[]=[];
const commit=()=>localStorage.setItem('document-review-records',JSON.stringify(records));
const clone=<T,>(value:T):T=>JSON.parse(JSON.stringify(value));
const fileHash=(revision:number)=>revision.toString(16).padStart(64,'0');
const feedbackContext = documentWorkspace.PendingDocumentFeedback ?? React.createContext<DocumentEditContext|null>(null);
const inlineContext = documentWorkspace.InlineDocumentFeedback ?? React.createContext<React.ContextType<typeof documentWorkspace.InlineDocumentFeedback>>(null);
// The preview consumes actual DOCX bytes, independently of the editor's JSON.
// Keep enough formatting here to detect stale publication and lossy routing.
function wordBlocks(nodes:DocumentNode[]=[]):Array<Paragraph|Table> {
  const runs=(node:DocumentNode):TextRun[]=>node.type==='text'?[new TextRun({text:node.text ?? '',bold:node.marks?.some(m=>m.type==='bold'),italics:node.marks?.some(m=>m.type==='italic')})]:(node.content??[]).flatMap(runs);
  return nodes.map(node=>node.type==='table'?new Table({width:{size:100,type:WidthType.PERCENTAGE},rows:(node.content??[]).map(row=>new TableRow({children:(row.content??[]).map(cell=>new TableCell({children:wordBlocks(cell.content) as Paragraph[]}))}))}):new Paragraph({children:runs(node)}));
}
const review={calls,records,replaceMarkdown:(text:string)=>{markdownContent=text;},delayRestore:false,delayCopy:false,delayDraftSave:false,failPublication:false,failDraftSave:false,failOpen:false,
  finishFeedback:null as null|((text:string|null)=>void),
  releaseRestore:null as null|(()=>void),releaseCopy:null as null|(()=>void),releaseDraftSave:null as null|(()=>void),agentUpdate:(path:string,text:string,selectedText?:string,published=true)=>{
  const record=records[path];record.history.push({revision:record.revision,document:clone(record.document),actor:record.actor,savedAt:record.savedAt});
  const encoded=JSON.stringify(record.document);
  record.document=JSON.parse(selectedText ? encoded.replace(selectedText, text) : encoded.replaceAll('6:30',text).replaceAll('7:00',text));record.revision++;
  if(published){record.exportedRevision=record.revision;record.fileSha256=fileHash(record.revision);}
  record.actor='Agent 修改';record.savedAt=Date.now();commit();
}};
Object.assign(window,{documentReview:review,__TAURI_INTERNALS__:{transformCallback:()=>1,unregisterCallback:()=>{},invoke:async(command:string,args:any={})=>{
  calls.push({command,args});
  const record=records[args.path ?? path];
  if(command==='path_stat') {
    const exists=!(missing && args.path===path);
    return {path:args.path,absolute:args.path,exists,kind:exists?'file':'missing'};
  }
  if(command==='session_export_authorize') {
    if(missing && args.path===path)throw new Error('导出文件已移动、删除或内容已变化');
    return;
  }
  if(command==='read_file_base64'){
    if (args.path === '/review/导出恢复稿.pdf') {
      const pdf = await PDFDocument.create();
      pdf.addPage().drawText('Recovered editable document', { x: 64, y: 720 });
      return pdf.saveAsBase64();
    }
    return Packer.toBase64String(new Document({sections:[{children:wordBlocks(record?.document.content ?? initial.document.content)}]}));
  }
  if(command==='read_text_file')return markdownContent;
  if(command==='document_workspace_open') {
    if(review.failOpen)throw new Error('编辑工作区暂不可用');
    const sourceMissing=missing && args.path===path;
    if(sourceMissing && args.recoverMissingOnly!==true)throw new Error('恢复稿应仅请求缺失的原件');
    return clone({document:record ?? null,path:args.path,fileSha256:record?.fileSha256 ?? 'a'.repeat(64),byteSize:record?.byteSize ?? 100,sourceMissing});
  }
  if(command==='document_workspace_save'){
    if(review.delayDraftSave)await new Promise<void>(resolve=>{review.releaseDraftSave=()=>{review.releaseDraftSave=null;resolve();};});
    if(review.failDraftSave)throw new Error('编辑稿暂时不可写，修改仍保留在本地');
    if(record.revision!==args.expectedRevision)throw new Error('DOCUMENT_CONFLICT:文档已有新修改');
    record.history.push({revision:record.revision,document:clone(record.document),actor:record.actor,savedAt:record.savedAt});
    record.document=clone(args.document);record.revision++;record.savedAt=Date.now();record.actor='手动编辑';commit();return clone(record);
  }
  if(command==='document_workspace_publish'){if(review.failPublication)throw new Error('磁盘暂时不可写');if(record.revision!==args.expectedRevision)throw new Error('DOCUMENT_CONFLICT:文档已有新修改');record.exportedRevision=record.revision;record.fileSha256=fileHash(record.revision);commit();return clone(record);}
  if(command==='document_workspace_restore'){
    if(review.delayRestore)await new Promise<void>(resolve=>{review.releaseRestore=resolve;});
    if(record.revision!==args.expectedRevision)throw new Error('DOCUMENT_CONFLICT:文档已有新修改');
    const version=record.history.find(item=>item.revision===args.revision)!;const previous=clone(record.document);
    record.document=clone(version.document);record.history.push({revision:record.revision,document:previous,actor:record.actor,savedAt:record.savedAt});record.revision++;record.actor='恢复历史';commit();return clone(record);
  }
  if(command==='document_workspace_import'){
    if(typeof args.sourcePreview==='string' && args.sourcePreview!==markdownContent) {
      throw new Error('DOCUMENT_EXTERNAL_CHANGE:原文件已变化');
    }
    if(args.sourcePreview===undefined && (!record || args.expectedSha256!==record.fileSha256)) {
      throw new Error('DOCUMENT_EXTERNAL_CHANGE:原文件已变化');
    }
    if(review.delayCopy)await new Promise<void>(resolve=>{review.releaseCopy=()=>{review.releaseCopy=null;resolve();};});
    const next={...clone(record ?? initial),id:'copy',path:'/review/家庭亲子作息表-可编辑副本.docx',document:clone(args.document),revision:1,exportedRevision:1,history:[]};records[next.path]=next;commit();return clone(next);
  }
  if(command==='document_workspace_export') {
    if(missing && (args.path!==path || args.expectedRevision!==2 || args.recoveredCopy!==true))throw new Error('恢复稿导出参数不匹配');
    const destination = `/review/${missing?'导出恢复稿':'当前版本'}.${args.format}`;
    const sha256 = 'b'.repeat(64);
    if (args.format === 'docx' && record) {
      records[destination] = {
        ...clone(record), id: 'exported-copy', path: destination, fileSha256: sha256,
        revision: 1, exportedRevision: 1, history: [],
      };
    }
    return {path:destination,format:args.format,sha256,byteSize:100};
  }
  if(command==='plugin:event|listen')return 1;
  if(command==='plugin:event|unlisten')return;
  return [];
}},__TAURI_EVENT_PLUGIN_INTERNALS__:{unregisterListener:()=>{}}});
function Review(){
  const [artifact,setArtifact]=useState<SessionArtifact>({id:path,path,kind:missing?'document_export':'file',title:'家庭亲子作息表',toolCallId:missing?`document-export:${initial.fileSha256}`:'',status:'completed'});
  const [context,setContext]=useState<DocumentEditContext|null>(null);
  const [inlineRequest,setInlineRequest]=useState<InlineDocumentRequest|null>(null);
  const [running,setRunning]=useState(false);
  const [toast,setToast]=useState('');
  const [panelOpen,setPanelOpen]=useState(true);
  return <div className="app" style={{height:'100%',display:'flex',flexDirection:'row'}}>
    <main className="app__main" style={{position:'relative'}}><div className="chatview"><div className="chatview__main" style={{padding:32}}><h2>文档修订任务</h2><p>检查作息安排，并继续调整文档。</p>{context&&<div role="status" data-testid="document-context">正在修改：{context.title}{context.comment ? <button type="button" onClick={()=>{
      review.agentUpdate(context.path,'8:00',context.selectedText);setContext(null);
    }}>发送 1 条修改意见</button> : <textarea aria-label="修改要求" placeholder="描述你希望调整的内容"/>}</div>}{toast&&<div role="status">{toast}</div>}</div>
    {!panelOpen&&<button type="button" onClick={()=>setPanelOpen(true)}>打开文档工作区</button>}
    <feedbackContext.Provider value={context}>
      <inlineContext.Provider value={scenario==='inline' ? { request:inlineRequest, running, send:async (edit,instruction) => {
        calls.push({command:'inline_document_feedback',args:{edit,instruction}});
        setInlineRequest({context:edit});setRunning(true);
        return await new Promise<boolean>((resolve,reject)=>{
          review.finishFeedback=text=>{
            review.finishFeedback=null;
            setInlineRequest(null);setRunning(false);
            if(text===null){reject(new Error('模型连接中断，请重试'));return;}
            review.agentUpdate(edit.path,text,edit.selectedText,!review.failPublication);
            if(review.failPublication){reject(new Error('修改已保存到版本历史，暂时无法更新原 Word 文件：磁盘暂时不可写'));return;}
            resolve(true);
          };
        });
      } } : scenario==='markdown-selection' ? { request:null, running:false, send:async()=>false,
        sendFile:async (file,preview,selection,instruction)=>{
          if (file!==path || preview!==markdownContent || selection.kind!=='markdown'
              || preview.slice(selection.from,selection.to)!==selection.text) throw new Error('Markdown 选区未对应原文件');
          calls.push({command:'inline_file_feedback',args:{file,selection,instruction}});
          markdownContent=preview.slice(0,selection.from)+instruction+preview.slice(selection.to);
        },
      } : null}>
      <ToolSidePanel open={panelOpen} mode="artifacts" artifacts={[artifact]} previewPath={artifact.path} previewRequestId={1} cwd="/review" sessionId="document-review"
        onClose={()=>setPanelOpen(false)} onSelectTool={()=>{}} onSelectArtifact={next=>{setArtifact(next);setPanelOpen(true);}} onOpenArtifacts={()=>{}} onToast={setToast} onEditDocument={next=>{setContext(next);if(!next.comment)setPanelOpen(false);Object.assign(window,{documentEditContext:next});}}/>
      </inlineContext.Provider>
    </feedbackContext.Provider>
    </div></main></div>;
}
createRoot(document.getElementById('root')!).render(<Review/>);
