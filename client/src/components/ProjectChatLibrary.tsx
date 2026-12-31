import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Download, FilePlus2, MessageSquareText, Search } from "lucide-react";
import { captureTeamProjectOperation, canEditTeamProject, teamProjectRequest, type TeamProjectSnapshot } from "@/lib/team-project-client";
import { type ChatFile, saveChatFile } from "@/lib/project-chat-files";
import { attachmentSizeLabel } from "@/lib/attachment-preview";
import { ChatImageDialog, ChatMessageFile } from "./ProjectChatFiles";
import { Button, IconButton, InlineButton } from "./Button";
import { Select } from "./Select";
import { Input } from "./ui/input";
import { ProjectFileDialog } from "./ProjectFileDialog";

type Target = {docId: string; familyId: string; version: number; removed?: boolean};
type Entry = ChatFile & { messageId: string; revision: number; createdAt: number; authorName: string;
  authorId: string; canPromote: boolean; promoted?: Target };
type Page = {items: Entry[]; total: number; nextCursor?: string};

export function FileBadge({name}: {name:string}) {
  const ext = name.split(".").pop()?.toUpperCase() ?? "";
  const kind = ext.startsWith("DOC") ? "DOC" : ext.startsWith("PPT") ? "PPT"
    : /^(XLSX?|CSV)$/.test(ext) ? "XLS" : ext.slice(0,4);
  return <span className="project-file-badge" data-kind={kind} aria-hidden="true"><b data-label={kind}/></span>;
}

export function FileSearch({query, setQuery, type, setType, label}: {
  query:string; setQuery:(q:string)=>void; type:string; setType:(s:string)=>void; label:string;
}) {
  return <>
    <label className="project-files-search"><Search size={16}/>
      <Input embedded type="search" aria-label={label} placeholder={label} maxLength={120}
        value={query} onChange={event => setQuery(event.target.value)}/>
    </label>
    <Select density="compact" aria-label="文件类型" value={type} onChange={e=>setType(e.target.value)}>
      <option value="">全部类型</option><option value="image">图片</option><option value="document">文档</option>
    </Select>
  </>;
}

function PromoteDialog({file, snapshot, onClose, onSaved}: {
  file: Entry; snapshot: TeamProjectSnapshot; onClose: () => void; onSaved: (id:string)=>void;
}) {
  const [name,setName] = useState(file.name);
  const [error,setError] = useState("");
  const [rename,setRename] = useState(false);
  const [busy,setBusy] = useState(false);
  const request = useRef<{name:string; id:string}>();
  const alive = useRef(true);
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false;};},[]);
  const promote = async () => {
    if (!request.current || request.current.name !== name) request.current = {name,id:crypto.randomUUID()};
    setBusy(true);
    setError("");
    try {
      const identity = captureTeamProjectOperation();
      const result = await teamProjectRequest<Target>("promoteChatFile", snapshot.id, {
        messageId:file.messageId, revision:file.revision, clientRequestId:request.current.id,
        ...(name !== file.name && {name:name.trim()}),
      }, file.id, identity);
      identity.assertCurrent();
      if (alive.current) onSaved(result.docId);
    } catch (err) {
      if (/同名|改名/.test(String(err))) setRename(true);
      setError(String(err).replace(/^Error: /,""));
    } finally { setBusy(false); }
  };
  return <ProjectFileDialog compact title="转为项目文档？" busy={busy} onClose={onClose} footer={<>
    <Button onClick={onClose} disabled={busy}>取消</Button>
    <Button variant="primary" loading={busy} disabled={!name.trim()} onClick={()=>void promote()}>确认转换</Button>
  </>}>
    <div className="project-file-confirm">
      <div className="project-library-row"><FileBadge name={file.name}/>
        <div><strong>{file.name}</strong><small>{file.authorName} · {new Date(file.createdAt).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false})} · {attachmentSizeLabel(file.size)}</small></div>
      </div>
      <p>将在「{snapshot.name}」的项目文档中保存一份副本，项目成员可查看，Echo 可在本项目中引用。</p>
      <small>原消息和附件会保留。撤回原消息不会删除这份副本。</small>
      {rename && <Input aria-label="另存文件名" value={name} disabled={busy} onChange={e=>setName(e.target.value)}/>}
      {error && <p role="alert">{error}</p>}
    </div>
  </ProjectFileDialog>;
}

export function ProjectChatLibrary({snapshot, mainOnly, active, onCount, onLocate, onSaved, refresh}: {
  snapshot:TeamProjectSnapshot; mainOnly:boolean; active:boolean; onCount:(n:number|undefined)=>void;
  onLocate:(id:string)=>void; onSaved:(id:string)=>void; refresh:()=>Promise<void>;
}) {
  const [query,setQuery]=useState(""), [type,setType]=useState(""), [member,setMember]=useState("");
  const [attempt,retry]=useState(0);
  const [list,setList]=useState<Page & {key:string}>();
  const [error,setError]=useState("");
  const [cursor,setCursor]=useState<string>();
  const [pending,setPending]=useState(false);
  const [selected,select]=useState<string>();
  const [picture,show]=useState<{id:string;src:string}>();
  const enabled = snapshot.projectChatFileList === true;
  const filter = JSON.stringify([snapshot.id,snapshot.revision,snapshot.role,query,type,member,enabled,attempt]);
  const current = list?.key === filter ? list : undefined;
  const page = current ? cursor : undefined;
  useEffect(()=>{
    if (!enabled) { onCount(undefined); return; }
    let live = true;
    if (!page) { setCursor(undefined); onCount(undefined); }
    setPending(true); setError("");
    const timer = window.setTimeout(async ()=>{
      try {
        const identity = captureTeamProjectOperation();
        const next=await teamProjectRequest<Page>("listChatFiles",snapshot.id,{
          limit:30, ...(query.trim() && {q:query.trim()}), ...(type && {type}), ...(member && {memberId:member}), ...(page && {cursor:page}),
        },undefined,identity);
        identity.assertCurrent();
        if (!live) return;
        setList(old=>({...next,key:filter,items:page && old?.key===filter ? [...old.items,...next.items] : next.items}));
        onCount(next.total);
      } catch (err) {
        if (live) {setError(String(err)); setList(undefined); onCount(undefined);}
      } finally { if(live) setPending(false); }
    },query && !page ? 220 : 0);
    return ()=>{live=false;window.clearTimeout(timer);};
  },[filter,page,enabled,onCount,member,query,snapshot.id,type]);
  useEffect(()=>{if(!active){select(undefined);show(undefined);}},[active,filter]);
  const canPromote=(f:Entry)=>mainOnly && snapshot.projectChatFilePromotion && canEditTeamProject(snapshot.role) && f.canPromote;
  const chosen = current?.items.find(f=>f.id===selected && canPromote(f));
  const image = current?.items.find(f=>f.id===picture?.id);
  if (!enabled) return <p>请升级组织服务后查看群聊文件。</p>;
  return <>
    <div className="project-files-toolbar">
      <FileSearch {...{query,setQuery,type,setType}} label="搜索文件名或发送人"/>
      <Select density="compact" aria-label="发送人" value={member} onChange={e=>setMember(e.target.value)}>
        <option value="">全部成员</option>
        {snapshot.members.filter(m=>m.status==="active").map(m=><option key={m.userId} value={m.userId}>{m.displayName}</option>)}
      </Select>
    </div>
    <div className="project-files-list">
      {error && <p role="alert">{error} <InlineButton onClick={()=>retry(n=>n+1)}>重试</InlineButton></p>}
      {current?.items.map(file=><article key={file.id} className="project-library-row">
        {file.mime.startsWith("image/") ? <ChatMessageFile projectId={snapshot.id} file={file}
          preview={(f,src)=>show({id:f.id,src})}/> : <FileBadge name={file.name}/>}
        <div><strong title={file.name}>{file.name}</strong>
          <small>{file.authorName} · {new Date(file.createdAt).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false})} · {attachmentSizeLabel(file.size)}</small>
        </div>
        <div className="project-library-actions">
          {file.promoted && !file.promoted.removed
            ? <InlineButton className="project-file-promoted" onClick={()=>onSaved(file.promoted!.docId)}><CheckCircle2 size={14}/>已转为文档</InlineButton>
            : canPromote(file) && <Button size="compact" aria-label={"转为项目文档 "+file.name} onClick={()=>select(file.id)}>
                <FilePlus2 size={16}/><span>转为项目文档</span></Button>}
          <IconButton label={"定位原消息 "+file.name} onClick={()=>onLocate(file.messageId)}><MessageSquareText size={16}/></IconButton>
          <IconButton label={"下载 "+file.name} onClick={()=>void saveChatFile(snapshot.id,file).catch(e=>setError(String(e)))}><Download size={16}/></IconButton>
        </div>
      </article>)}
      {pending && <p role="status">正在读取群聊文件…</p>}
      {current?.nextCursor && !pending && <Button onClick={()=>setCursor(current.nextCursor)}>加载更多</Button>}
      {current && !current.total && (query || type || member ? <p>没有匹配的文件 <InlineButton onClick={()=>{setQuery("");setMember("");setType("");}}>清空筛选</InlineButton></p>
        : <p>暂无群聊文件。在群里发送图片或文档后可在这里查看。</p>)}
    </div>
    <small>{mainOnly ? "群聊文件随消息保存。需要长期保留的文件，可以转为项目文档。" : "请升级组织服务后再转为项目文档。"}</small>
    {active && chosen && <PromoteDialog file={chosen} snapshot={snapshot} onClose={()=>select(undefined)}
      onSaved={id=>{ select(undefined);retry(n=>n+1);onSaved(id);void refresh(); }}/>}
    {active && image && picture && <ChatImageDialog name={image.name} src={picture.src} onClose={()=>show(undefined)}/>}
  </>;
}
