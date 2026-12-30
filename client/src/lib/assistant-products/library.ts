import { useOrgSessionStore } from "@/stores/org-session-store";
import { flushProjectPersistence, useProjectsStore } from "@/stores/projects-store";
import { filesystemPickFiles, projectAssetsImport, projectAssetsUse, readTextFile } from "../agent-client";
import { orgArchiveDocument, orgDocumentSubmissionsMinePage, orgDownloadDocument, orgFetchDocument,
  orgListDocuments, orgNewDocumentVersion, orgPublishDocument, orgRemoveOwnSubmission, orgSubmitDocument } from "../org-client";
import { rebuildPersonalKnowledgeIndex, searchPersonalKnowledge } from "../personal-knowledge";
import { isPersonalProjectDocument } from "../project-files";
import { captureTeamProjectOperation, canEditTeamProject, teamProjectRequest, teamProjectUpload, type TeamProjectSnapshot } from "../team-project-client";
import { check, need, type Plan, type ProductTicket, type Navigation } from "./common";

async function pick(title:string) {
  const paths = await filesystemPickFiles({title,multiple:false,maxFiles:1});
  check(paths.length === 1,"未选择文件，操作已取消。");
  return paths[0];
}
async function read(id:string, generation:number, account:string) {
  const page = await orgFetchDocument(id,null,"0:19",generation,account);
  check(page.docId === id && typeof page.text === "string");
  return {id,text:page.text.slice(0,6000),partial:!!page.hasMore || page.text.length > 6000};
}
async function save(id:string, name:string, generation:number) {
  const path = await orgDownloadDocument(id,false,name,generation);
  return {id,message:path ? "文件已导出《" + name + "》 #" + id : "已取消导出。"};
}

async function projectFile(ticket:ProductTicket):Promise<Plan> {
  const {request:a,project,generation} = ticket;
  check(project && a.projectId);
  if (!ticket.team) {
    const store = useProjectsStore.getState();
    const row = store.projects.find(p => p.id === project.id && p.id === a.projectId && p.name === project.name && !p.originShared);
    check(row && !store.persistError && !store.persisting);
    if (a.operation === "projectImport") {
      check(!a.target);
      return {title:"添加个人项目资料",detail:"等待桌面选择文件 · 复制到《" + row.name + "》 #" + row.id + " · 仅本人可见",
        version:[row.id,row.createdAt],apply: async () => {
          const path = await pick("选择要添加到个人项目《" + row.name + "》的文件");
          check(useProjectsStore.getState().projects.includes(row));
          const [copy] = await projectAssetsImport(row.id,[path]);
          check(copy?.fileRevision && useProjectsStore.getState().projects.includes(row));
          store.addAsset(row.id,{...copy,localDocumentSource:true});
          await flushProjectPersistence();
          const saved = useProjectsStore.getState().projects.find(p => p.id === row.id)?.assets.find(d => d.path === copy.path);
          check(saved && saved.fileRevision === copy.fileRevision);
          return {message:"已添加项目资料《" + saved.name + "》 #" + saved.id,id:saved.id};
        }};
    }
    const asset = row.assets.find(d => d.id === a.target && !d.sourceSessionId && isPersonalProjectDocument(d));
    check(a.operation === "projectRead" && asset?.path && asset.fileRevision && /\.(txt|md|csv|json)$/i.test(asset.name),
      "请选择带有效版本的本机文本资料。其他格式请交给本人任务分析。");
    const [path] = await projectAssetsUse(row.id,[asset.path],undefined,{[asset.path]:asset.fileRevision});
    check(path);
    const text = await readTextFile(path,undefined,12_000);
    check(useProjectsStore.getState().projects.includes(row));
    return {result:{projectId:row.id,id:asset.id,name:asset.name,revision:asset.fileRevision,text}};
  }
  const identity = captureTeamProjectOperation();
  check(identity.expectedGeneration === generation);
  const row = await teamProjectRequest<TeamProjectSnapshot>("snapshot",project.id,undefined,undefined,identity);
  identity.assertCurrent();
  check(row.id === project.id && row.name === project.name);
  const asset = row.assets.find(d => d.id === a.target);
  const detail = "团队项目《" + row.name + "》 #" + row.id + (asset ? "\n" + asset.title + " V" + asset.version + " #" + asset.id : "");
  const version = [row.revision,row.role,asset];
  if (a.operation === "projectImport") {
    check(canEditTeamProject(row.role) && (!a.target || asset));
    return {title:asset ? "提交新的团队资料版本" : "添加团队项目资料", detail:detail + "\n等待桌面选择文件，选定后上传，全部项目成员可见。",version,
      apply:async () => {
        const path = await pick("上传至团队项目《" + row.name + "》 · 全体项目成员可见");
        const result = await teamProjectUpload(row.id,path,asset,identity);
        identity.assertCurrent();
        check(result.docId);
        return {id:result.docId,message:"团队资料 #" + result.docId + " · " + result.status};
      }};
  }
  check(asset);
  if (a.operation === "projectExport") return {title:"导出项目文件",detail:detail + "\n等待桌面选择保存位置",version,apply:() => save(asset.id,asset.title,generation)};
  const account = need(useOrgSessionStore.getState().session?.accountId);
  const text = await read(asset.id,generation,account);
  identity.assertCurrent();
  return {result:{projectId:a.projectId,version:asset.version,...text}};
}

export async function libraryAction(ticket:ProductTicket, _navigation?:Navigation):Promise<Plan> {
  const {request:a,generation} = ticket;
  if (a.operation.startsWith("project")) return projectFile(ticket);
  check(!ticket.project && !a.projectId);
  if (a.operation === "personalKnowledge") {
    const output = await searchPersonalKnowledge(need(a.text),8);
    check(output,"本机知识库暂不可用。");
    return {result:{mode:output.retrievalMode,items:output.items.map(({title,snippet,startLine,endLine}) =>
      ({title,snippet:snippet?.slice(0,500),startLine,endLine}))}};
  }
  if (a.operation === "reindexKnowledge") return {title:"重建个人知识索引",detail:"仅重新索引已授权的个人资料。",version:1,apply:async () => {
    const status = await rebuildPersonalKnowledgeIndex();
    check(status);
    return {message:"个人知识库 " + status.state + " · " + status.fileCount + " 个文件"};
  }};
  const identity = captureTeamProjectOperation();
  const org = useOrgSessionStore.getState().session;
  check(identity.expectedGeneration === generation && org?.loggedIn && org.accountId);
  const account = org.accountId;
  const scopes = org.bootstrap?.scopes ?? [];
  const page = Number(a.value ?? "1");
  check(Number.isSafeInteger(page) && page > 0 && page <= 10000);
  if (a.operation === "libraryScopes") return {result:{scopes:scopes.map(({id,name,kind})=>({id,name,kind}))}};
  if (a.operation === "librarySubmissions" || a.operation === "libraryWithdraw") {
    const list = await orgDocumentSubmissionsMinePage(page,30,generation);
    identity.assertCurrent();
    if (a.operation === "librarySubmissions") return {result:{page,total:list.total,submissions:list.items.map(v =>
      ({id:v.submissionId ?? v.id,title:v.title,state:v.state,scope:v.scopeName}))}};
    const item = list.items.find(v => (v.submissionId ?? v.id) === need(a.target));
    check(item?.state === "pending");
    return {title:"撤回本人提交",detail:item.scopeName + " · " + item.title + " #" + a.target,version:item,apply:async () => {
      identity.assertCurrent();
      check((await orgRemoveOwnSubmission(need(a.target),generation)).removed);
      return {message:"已撤回 #" + a.target};
    }};
  }
  const scope = scopes.find(s => s.id === need(a.scopeId));
  check(scope,"请先列出当前账号有权访问的知识范围。");
  if (a.operation === "libraryUpload") return {title:"提交知识资料",detail:scope.name + " #" + scope.id + " · " + scope.kind + "\n等待桌面选择上传文件。",version:scope,
    apply:async () => {
      const path = await pick("提交至《" + scope.name + "》 · " + scope.kind);
      identity.assertCurrent();
      const result = await orgSubmitDocument(path,scope.id,undefined,undefined,undefined,generation);
      const id = result.docId || result.submissionId;
      check(id);
      return {id,message:"已提交资料 #" + id + " · " + result.state};
    }};
  const list = await orgListDocuments(scope.id,a.text,page,30,generation);
  identity.assertCurrent();
  check(list.items.every(item => item.scopeId === scope.id));
  if (a.operation === "libraryDocuments") return {result:{scope:scope.name,page,total:list.total,
    documents:list.items.map(({id,title,status,updatedAt,ftsStatus,byteSize})=>({id,title,status,updatedAt,ftsStatus,byteSize}))}};
  const item = list.items.find(v => v.id === a.target);
  check(item,"资料不可用，请重新查询并带上相同范围、检索词和页码。");
  const detail = item.title + " #" + item.id + " · " + new Date(item.updatedAt).toISOString();
  const version = [item,scope];
  switch(a.operation) {
    case "libraryRead":
      return {result:{scope:scope.name,title:item.title,...await read(item.id,generation,account)}};
    case "libraryCompare": {
      const other = list.items.find(v => v.id === a.resourceId && v.id !== item.id);
      check(other);
      return {result:{scope:scope.name,left:await read(item.id,generation,account),right:await read(other.id,generation,account)}};
    }
    case "libraryExport": return {title:"导出知识资料",detail:scope.name + " · " + detail + "\n等待桌面选择保存位置",version,apply:() => save(item.id,item.title,generation)};
    case "libraryPublish": {
      const destination = scopes.find(v => v.id === a.resourceId && v.kind !== "personal");
      check(scope.kind === "personal" && destination);
      return {title:"发布个人知识资料",detail:scope.name + " → " + destination.name + " #" + destination.id + "\n" + detail + "\n审核通过后，接收范围内的成员可见。",
        version:[...version,destination],apply:async () => {
          identity.assertCurrent();
          const result = await orgPublishDocument(item.id,destination.id,generation);
          const id = result.docId || result.submissionId;
          check(id);
          return {id,state:result.state,message:"发布请求 #" + id + " · " + result.state};
        }};
    }
    case "libraryArchive": {
      check(scope.kind === "personal" && item.ownerId === org.bootstrap?.user.id);
      return {title:"归档个人知识资料",detail:scope.name + " · " + detail,version,apply:async () => {
        identity.assertCurrent(); check((await orgArchiveDocument(item.id,generation)).archived);
        return {message:"已归档 #" + item.id};
      }};
    }
    case "libraryVersion": return {title:"提交资料新版本",detail:scope.name + " · " + detail + "\n等待桌面选择文件。",version,apply:async () => {
      const path = await pick("更新《" + scope.name + "》中的 " + item.title);
      identity.assertCurrent();
      const result=await orgNewDocumentVersion(item.id,path,generation);
      check(result.docId);
      return {message:"资料 #" + result.docId + " V" + result.version + " · " + result.status};
    }};
    default: throw new Error("无效的资料操作");
  }
}
