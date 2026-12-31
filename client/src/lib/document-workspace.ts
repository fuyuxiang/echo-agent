import { invoke } from '@tauri-apps/api/core';
import { createContext } from 'react';
import { normalizeDocument, type DocumentNode } from './document-model';
import { ARTIFACT_CATALOG_EVENT } from './artifact-catalog';
import type { DocumentExportReceipt } from './document-export';
import type { FilePreviewSelection } from './file-preview-edit';

export interface DocumentVersion { revision: number; savedAt: number; actor: string; document: DocumentNode }
export interface EditableDocument {
  id: string; sessionId: string; path: string; title: string; revision: number; exportedRevision: number;
  fileSha256: string; byteSize: number; document: DocumentNode; savedAt: number; actor: string;
  history: DocumentVersion[]; externalChange?: boolean;
}
export interface OpenDocument {
  document: EditableDocument | null; path: string; fileSha256: string; byteSize: number;
  sourceMissing?: boolean;
}
export interface DocumentComment {
  instruction: string;
  from: number;
  to: number;
  block: number;
}
export interface DocumentEditContext {
  sessionId: string;
  path: string;
  title: string;
  revision: number;
  selectedText: string;
  comment?: DocumentComment;
}
export const PendingDocumentFeedback = createContext<DocumentEditContext | null>(null);
export interface InlineDocumentRequest {
  context: DocumentEditContext;
}
export const InlineDocumentFeedback = createContext<{
  send: (context: DocumentEditContext, instruction: string) => Promise<boolean>;
  sendFile?: (path: string, content: string, selection: FilePreviewSelection, instruction: string) => Promise<void>;
  request: InlineDocumentRequest | null;
  running: boolean;
  disabled?: boolean;
} | null>(null);

export async function rewriteDocument(context: DocumentEditContext, instruction: string, modelId?: string): Promise<EditableDocument> {
  const comment = context.comment;
  return invoke<EditableDocument>('document_workspace_rewrite', {
    sessionId: context.sessionId,
    path: context.path,
    expectedRevision: context.revision,
    selection: comment ? { from: comment.from, to: comment.to, text: context.selectedText } : null,
    instruction,
    modelId: modelId ?? null,
  });
}
export interface DocumentSnapshot {
  opened: OpenDocument | null; record: EditableDocument | null; draft: DocumentNode | null;
  hasUnsavedChanges: boolean;
  phase: 'loading'|'ready'|'dirty'|'saving'|'conflict'|'error'; message: string; publishing: boolean;
  syncError: string;
  operation: 'restore'|'copy'|'reload'|null;
  failure: 'read'|'save'|null;
}
const sessions = new Map<string, DocumentSession>();
function changed(sessionId: string) {
  window.dispatchEvent(new CustomEvent(ARTIFACT_CATALOG_EVENT, {detail:{sessionId,source:'document-export'}}));
}
/** Save queues outlive the panel: switching files must not drop a pending edit. */
export class DocumentSession {
  private state: DocumentSnapshot = {opened:null,record:null,draft:null,hasUnsavedChanges:false,phase:'loading',message:'',publishing:false,syncError:'',operation:null,failure:null};
  private listeners = new Set<() => void>();
  private dirty = false;
  // A recovered draft may predate the native record. A read failure or a
  // temporarily missing original must never rebase it onto a newer revision.
  private draftRevision?: number;
  private conflict = '';
  private saveTimer?: ReturnType<typeof setTimeout>;
  private publishTimer?: ReturnType<typeof setTimeout>;
  private inflight: Promise<void> | null = null;
  private publication: Promise<void> | null = null;
  private refreshing = false;
  private disposed = false;
  private editEpoch = 0;
  private publishFailures = 0;
  private recoveryKey: string;
  constructor(readonly sessionId: string, readonly path: string, private readonly recoverMissingOnly = false) {
    this.recoveryKey = `echoagent.document-draft:${sessionId}:${path}`;
    void this.refresh();
  }
  subscribe = (listener: () => void) => {this.listeners.add(listener);return () => {this.listeners.delete(listener);};};
  snapshot = () => this.state;
  private update(patch: Partial<DocumentSnapshot>) {if(this.disposed)return;this.state={...this.state,...patch,hasUnsavedChanges:this.dirty,...(patch.phase && patch.phase!=='error'?{failure:null}:{})};this.listeners.forEach(listener=>listener());}
  private retainRecovery() {
    if (this.disposed || !this.state.record || !this.state.draft) return;
    try { localStorage.setItem(this.recoveryKey,JSON.stringify({revision:this.draftRevision,document:this.state.draft})); }
    catch { /* Native saves are still queued; failed saves stay visible in the panel. */ }
  }
  private clearRecovery() {try {localStorage.removeItem(this.recoveryKey);} catch { /* optional crash recovery */ }}
  private assertAvailable() {
    if (this.disposed) throw new Error('任务已删除');
    if (this.state.operation) throw new Error('正在处理文档，请稍候再试');
  }
  private assertWritable() {
    this.assertAvailable();
    if (this.recoverMissingOnly || this.state.opened?.sourceMissing) throw new Error('原件缺失，可导出已保存的编辑稿');
  }
  private markConflict(message: string, opened = this.state.opened) {
    this.clearTimers();
    this.conflict = message;
    this.update({phase:'conflict',message,opened});
  }
  private assertResolved() {
    if (this.conflict) throw new Error(this.conflict);
  }
  private clearTimers() {
    clearTimeout(this.saveTimer);this.saveTimer=undefined;
    clearTimeout(this.publishTimer);this.publishTimer=undefined;
  }
  private schedulePublish() {
    const record=this.state.record;
    if (this.disposed || this.state.opened?.sourceMissing || this.dirty || this.state.operation || this.conflict
      || this.publication || this.publishTimer || this.publishFailures>=3
      || !record || record.externalChange || record.revision<=record.exportedRevision) return;
    const delay=this.publishFailures ? [0,2000,5000][this.publishFailures] : 1200;
    this.publishTimer=setTimeout(()=>{this.publishTimer=undefined;void this.publish(true).catch(()=>{});},delay);
  }
  async refresh(discardLocal = false) {
    if (this.disposed || this.refreshing || this.inflight || this.publication || this.state.operation) return;
    this.refreshing=true;
    const epoch=this.editEpoch;
    if(discardLocal){this.clearTimers();this.update({operation:'reload'});}
    try {
      const opened=await invoke<OpenDocument>('document_workspace_open',{
        sessionId:this.sessionId,path:this.path,...(this.recoverMissingOnly?{recoverMissingOnly:true}:{}),
      });
      if(this.disposed)return;
      if (!opened || typeof opened.path!=='string') throw new Error('文档编辑能力暂不可用，请重新打开任务');
      const record=opened.document;
      // A read can return after a save or an exclusive operation started.
      // It must never roll the displayed source/revision back in time.
      const current = this.state.record;
      if ((!discardLocal && this.state.operation) || (record && current && (
        record.revision < current.revision
        || (record.revision === current.revision && record.exportedRevision < current.exportedRevision)
      ))) return;
      if (opened.sourceMissing) {
        // Only the native saved revision is readable/exportable without the
        // original. Keep newer in-memory edits parked until it returns.
        this.clearTimers();
        this.update({opened, record:this.dirty?this.state.record:record,
          draft:this.dirty?this.state.draft:record?.document ?? null, phase:this.conflict?'conflict':'ready', message:this.conflict, syncError:''});
        return;
      }
      if (this.dirty && (!discardLocal || epoch!==this.editEpoch)) {
        if (this.conflict || record?.revision!==this.draftRevision || discardLocal) this.markConflict(this.conflict || '文档已有新修改，你的编辑已保留。可以读取最新稿，或将你的修改另存为副本。',opened);
        else if(this.state.opened?.sourceMissing) this.update({opened,phase:'dirty'});
        return;
      }
      if (discardLocal && this.dirty && !record) throw new Error('未能读取最新稿，已保留本地修改。');
      this.dirty=false;
      this.draftRevision=record?.revision;
      this.conflict='';
      let draft=record?.document ?? null;
      if (!discardLocal && record) {
        try {
          const raw=localStorage.getItem(this.recoveryKey);
          if (raw) {
            const recovery=JSON.parse(raw) as {revision:number;document:unknown};
            const recovered=normalizeDocument(recovery.document);
            if (JSON.stringify(recovered)!==JSON.stringify(record.document)) {
              draft=recovered;this.dirty=true;this.draftRevision=recovery.revision;
              if (recovery.revision!==record.revision) this.conflict='已恢复上次未保存的编辑，但文档已有更新。请另存副本或读取最新稿。';
            } else this.clearRecovery();
          }
        } catch { /* A corrupt recovery never replaces the verified native source. */ }
      }
      if (discardLocal) this.clearRecovery();
      const synchronized=record && record.exportedRevision>=record.revision;
      if(synchronized)this.publishFailures=0;
      this.update({opened,record,draft,phase:this.conflict?'conflict':this.dirty?'dirty':'ready',message:this.conflict,syncError:synchronized?'':this.state.syncError});
    } catch(error) {
      const message=String(error).replace(/^Error:\s*/,'');
      if (this.conflict) this.update({failure:'read',message:this.conflict+' 读取失败：'+message});
      else this.update({phase:'error',failure:'read',message});
    }
    finally {
      this.refreshing=false;
      if(discardLocal)this.update({operation:null});
      if(this.dirty)this.scheduleSave();
      else this.schedulePublish();
    }
  }
  edit(document: DocumentNode) {
    if(this.disposed || this.recoverMissingOnly || this.state.opened?.sourceMissing)return;
    const draft=normalizeDocument(document);
    this.editEpoch+=1;
    this.publishFailures=0;
    if (!this.dirty) this.draftRevision=this.state.record?.revision;
    this.dirty=true;
    this.update({draft,phase:this.conflict?'conflict':'dirty',message:this.conflict});
    this.retainRecovery();
    this.scheduleSave();
  }
  private scheduleSave() {
    this.clearTimers();
    if(this.disposed || this.state.opened?.sourceMissing || this.state.operation || this.conflict)return;
    this.saveTimer=setTimeout(()=>{this.saveTimer=undefined;void this.flush().catch(()=>{});},500);
  }
  async flush(): Promise<void> {
    this.assertWritable();
    return this.savePending();
  }
  private async savePending(): Promise<void> {
    clearTimeout(this.saveTimer);
    this.saveTimer=undefined;
    if(this.disposed)throw new Error("任务已删除");
    this.assertResolved();
    if (this.inflight) {await this.inflight;if(this.dirty)return this.savePending();return;}
    this.inflight=(async()=>{
      try {
        while(this.dirty && this.state.record && this.state.draft) {
          const draft=this.state.draft, expectedRevision=this.draftRevision;
          if (expectedRevision!==this.state.record.revision) throw new Error('DOCUMENT_CONFLICT:草稿与文档版本不一致，请另存副本或读取最新稿。');
          this.update({phase:'saving'});
          const record=await invoke<EditableDocument>('document_workspace_save',{sessionId:this.sessionId,path:this.state.record.path,expectedRevision,document:draft});
          if(this.disposed)throw new Error('任务已删除');
          if (!record?.revision) throw new Error('编辑稿未得到保存确认');
          this.dirty=this.state.draft!==draft;
          this.draftRevision=record.revision;
          this.update({record,phase:this.dirty?'dirty':'ready',message:''});
          if (this.dirty) this.retainRecovery();else this.clearRecovery();
        }
        this.schedulePublish();
      } catch(error) {
        const message=String(error).replace(/^Error:\s*/,'');
        if(message.includes('DOCUMENT_CONFLICT:'))this.markConflict(message.replace('DOCUMENT_CONFLICT:',''));
        else this.update({phase:'error',failure:'save',message});
        this.retainRecovery();throw error;
      }
    })();
    try {await this.inflight;} finally {this.inflight=null;}
  }
  async publish(automatic = false): Promise<void> {
    this.assertWritable();
    if(!automatic)this.publishFailures=0;
    await this.flush();clearTimeout(this.publishTimer);this.publishTimer=undefined;
    this.assertWritable();
    this.assertResolved();
    if (this.publication) {await this.publication;if(this.state.record && this.state.record.revision>this.state.record.exportedRevision)return this.publish(automatic);return;}
    const record=this.state.record;if(!record)throw new Error('请先创建可编辑副本');
    if(record.externalChange)throw new Error('Word 文件已在其他位置修改，请将编辑稿另存为副本');
    if(record.exportedRevision>=record.revision){this.update({syncError:''});return;}
    this.update({publishing:true});
    this.publication=(async()=>{
      try {
        const updated=await invoke<EditableDocument>('document_workspace_publish',{sessionId:this.sessionId,path:record.path,expectedRevision:record.revision});
        if(this.disposed)return;
        if (!updated?.revision) throw new Error('Word 文件未得到更新确认');
        this.publishFailures=0;
        if ((this.state.record?.revision ?? 0)<=updated.revision) this.update({record:updated});
        this.update({syncError:''});
        changed(this.sessionId);
      } catch(error) {
        this.publishFailures+=1;
        const message=String(error).replace(/^Error:\s*/,'');
        this.update({syncError:message.replace('DOCUMENT_EXTERNAL_CHANGE:','').replace('DOCUMENT_CONFLICT:',''),
          ...(message.includes('DOCUMENT_EXTERNAL_CHANGE:') && this.state.record ? {record:{...this.state.record,externalChange:true}} : {})});
        throw error;
      }
      finally {this.update({publishing:false});}
    })();
    try {await this.publication;} finally {this.publication=null;this.schedulePublish();}
  }
  async restore(revision:number) {
    this.assertWritable();this.clearTimers();this.update({operation:'restore'});
    try {
      await this.publication?.catch(()=>{});
      await this.savePending();
      if(this.disposed)throw new Error('任务已删除');
      const current=this.state.record;if(!current)return;
      const epoch=this.editEpoch;
      const record=await invoke<EditableDocument>('document_workspace_restore',{sessionId:this.sessionId,path:current.path,expectedRevision:current.revision,revision});
      if(this.disposed)throw new Error('任务已删除');
      if(epoch!==this.editEpoch){
        const message='历史版本已恢复，恢复期间的新输入已保留。请读取最新稿核对，或将你的修改另存为副本。';
        this.markConflict(message);this.retainRecovery();throw new Error(message);
      }
      this.dirty=false;this.clearRecovery();this.update({record,draft:record.document,phase:'ready',message:'',syncError:''});
    } finally {this.update({operation:null});if(this.dirty)this.scheduleSave();}
    await this.publish();
  }
  async export(format:'docx'|'pdf', savedRevision?:number) {
    this.assertAvailable();
    if ((this.state.opened?.sourceMissing || savedRevision!==undefined) && this.state.failure==='read') throw new Error(this.state.message);
    if (!this.state.opened?.sourceMissing && savedRevision===undefined) await this.flush();
    const opened=this.state.opened;
    const record=opened?.sourceMissing?opened.document:this.state.record;
    if(!record)throw new Error('找不到可导出的编辑稿');
    const receipt=await invoke<DocumentExportReceipt|null>('document_workspace_export',{
      sessionId:this.sessionId,path:record.path,expectedRevision:savedRevision ?? record.revision,format,
      ...(savedRevision===undefined ? {} : {recoveredCopy:true}),
    });
    if(receipt)changed(this.sessionId);return receipt;
  }
  dispose() {this.disposed=true;this.dirty=false;this.clearTimers();this.clearRecovery();this.listeners.clear();}
  async copy(document:DocumentNode, sourcePreview?:string) {
    this.assertWritable();this.clearTimers();this.update({operation:'copy'});
    const epoch=this.editEpoch;
    try {
      await this.inflight?.catch(()=>{});
      if(sourcePreview===undefined && !this.state.record)throw new Error('请重新读取原件后创建副本');
      const source=sourcePreview===undefined
        ? {expectedSha256:(await invoke<OpenDocument>('document_workspace_open',{sessionId:this.sessionId,path:this.path})).fileSha256}
        : {sourcePreview};
      if(this.disposed)throw new Error('任务已删除');
      const record=await invoke<EditableDocument>('document_workspace_import',{
        sessionId:this.sessionId,path:this.path,...source,document:normalizeDocument(document),
      });
      if(this.disposed)throw new Error('任务已删除');
      changed(this.sessionId);
      if(epoch!==this.editEpoch)throw new Error(`副本已保存到 ${record.path}。创建期间的新输入仍保留在当前文档中，请核对后继续。`);
      this.dirty=false;this.clearRecovery();
      if (this.conflict) {
        this.conflict='';
        this.draftRevision=this.state.record?.revision;
        this.update({phase:'ready',draft:this.state.record?.document ?? null,message:''});
      }
      return record;
    } finally {this.update({operation:null});if(this.dirty)this.scheduleSave();else this.schedulePublish();}
  }
}
export function documentSession(sessionId:string,path:string,recoverMissingOnly=false) {
  const key=JSON.stringify([sessionId,path,recoverMissingOnly]);let session=sessions.get(key);
  if(!session){session=new DocumentSession(sessionId,path,recoverMissingOnly);sessions.set(key,session);}
  return session;
}
const documentEditInstructions = '请使用 echoagent-office 的 office_document_read 读取最新可编辑稿，再使用 office_document_update 修订原文档。保留未要求修改的内容、表格和格式；使用读取到的 expectedRevision，遇到版本冲突先重新读取并尊重用户的新修改。不要用 shell 或重新生成另一份文件替代本次修订。';

export function documentEditPrompt(context:DocumentEditContext,instruction:string) {
  const comment = context.comment;
  const request = comment && instruction.trim() !== comment.instruction
    ? [comment.instruction, instruction.trim()].filter(Boolean).join('\n\n') : instruction;
  return `${request}\n\n当前修改的文档：${context.title}\n文档路径：${context.path}\n发起修改时版本：${context.revision}\n${comment ? `修改意见定位：${JSON.stringify(comment)}\n请只在文档顶层第 ${comment.block} 块起始的选区内按意见修改。\n` : ''}${context.selectedText?`用户选中的内容：\n${context.selectedText}\n`:''}${documentEditInstructions}`;
}

/** Older messages store the document context in the original Runtime prompt. */
export function documentEditFromPrompt(sessionId: string, prompt: string | undefined): DocumentEditContext | undefined {
  if (!prompt?.endsWith(documentEditInstructions)) return;
  const context = prompt.slice(0, -documentEditInstructions.length);
  const heading = '\n\n当前修改的文档：';
  let start = context.lastIndexOf(heading);
  while (start >= 0) {
    const fields = /^\n\n当前修改的文档：([^\n]*)\n文档路径：([^\n]+)\n发起修改时版本：(\d+)\n(?:修改意见定位：([^\n]+)\n请只在文档顶层第 \d+ 块起始的选区内按意见修改。\n)?(?:用户选中的内容：\n([\s\S]+)\n)?$/.exec(context.slice(start));
    const revision = Number(fields?.[3]);
    if (fields && Number.isSafeInteger(revision) && revision > 0) {
      let comment: DocumentComment | undefined;
      if (fields[4]) {
        try {
          const value: DocumentComment = JSON.parse(fields[4]);
          if (!value || typeof value.instruction !== 'string' || !value.instruction.trim() || value.instruction.length > 2000 ||
              !Number.isSafeInteger(value.from) || !Number.isSafeInteger(value.to) || !Number.isSafeInteger(value.block) ||
              value.from < 1 || value.to <= value.from || value.block < 1 || !fields[5]) return;
          comment = value;
        } catch { return; }
      }
      return { sessionId, title: fields[1], path: fields[2], revision, selectedText: fields[5] ?? '', ...(comment && { comment }) };
    }
    start = start === 0 ? -1 : context.lastIndexOf(heading, start - 1);
  }
}

export async function refreshDocumentEdit(context: DocumentEditContext): Promise<DocumentEditContext> {
  await documentSession(context.sessionId, context.path).flush();
  const opened = await invoke<OpenDocument>('document_workspace_open', { sessionId: context.sessionId, path: context.path });
  const document = opened?.document;
  if (!document || opened.sourceMissing || document.externalChange) {
    throw new Error('文档当前无法编辑，请在工作区打开文档并检查状态后重试。');
  }
  if (context.comment) {
    const { matchesDocumentComment } = await import('./document-editor-schema');
    if (!matchesDocumentComment(document.document, context.comment, context.selectedText)) {
      throw new Error('文档意见对应的文字已变化，请重新选择内容后发送。');
    }
  } else if (context.selectedText && document.revision !== context.revision) {
    const { documentSelectionText } = await import('./document-editor-schema');
    // Word preview selections can insert blank lines at table boundaries.
    // Historical selections can also contain tabs. Compare once in the same
    // representation so duplicated passages remain ambiguous.
    const comparable = (text: string) => text.replace(/(?:\r\n?|\n|\t)+/g, '\n');
    const text = comparable(documentSelectionText(document.document));
    const selected = comparable(context.selectedText);
    const offset = text.indexOf(selected);
    if (offset < 0 || text.indexOf(selected, offset + 1) >= 0) {
      throw new Error('文档已更新，请在文档中重新选择内容后发送。');
    }
  }
  return { ...context, path: opened.path, title: document.title, revision: document.revision };
}

export function forgetDocumentSessions(sessionId:string) {
  for(const [key,session] of sessions)if(session.sessionId===sessionId){session.dispose();sessions.delete(key);}
  try {for(let index=localStorage.length-1;index>=0;index--){const key=localStorage.key(index);if(key?.startsWith(`echoagent.document-draft:${sessionId}:`))localStorage.removeItem(key);}}catch{/* Native task deletion already removed durable sources. */}
}
