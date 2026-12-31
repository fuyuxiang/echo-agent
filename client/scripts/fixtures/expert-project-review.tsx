// Isolated UI acceptance data; never imported by the production application.
import React from "react";
import { assignmentReview } from "./project-assignment-review";
import { createRoot } from "react-dom/client";
import "../../src/styles/index.css";
import { ThemeProvider } from "../../src/components/ThemeProvider";
import { AssistantsPanel } from "../../src/components/AssistantsPanel";
import { ProjectsPanel } from "../../src/components/ProjectsPanel";
import { ChatView } from "../../src/components/ChatView";
import { ProjectTaskGroup } from "../../src/components/ProjectDetailView";
import { InputAddMenu } from "../../src/components/InputAddMenu";
import { ModelCatalogContext } from "../../src/lib/model-management";
import { useProjectsStore, type ProjectMeta } from "../../src/stores/projects-store";
import { useOrgSessionStore } from "../../src/stores/org-session-store";
import { useSessionsStore } from "../../src/stores/sessions-store";
import { useSessionStore } from "../../src/stores/session-store";
import { useKnowledgeStore } from "../../src/stores/knowledge-store";
import type { TeamProjectSnapshot } from "../../src/lib/team-project-client";
import type { ProjectChatDraft, ProjectChatExpert, ProjectChatMessage } from "../../src/lib/project-conversation";

const params = new URLSearchParams(location.search);
const theme = params.get("theme") ?? "light";
localStorage.setItem("echoagent.theme", theme); document.documentElement.dataset.theme = theme;
const models = [{ id:"personal-model",label:"通用模型",source:"personal" as const,providerLabel:"个人连接" },{ id:"organization/model",label:"组织推理模型",source:"organization" as const,providerLabel:"组织连接" }];
let settings = { model:"personal-model",skills:["writing"],tools:["read_file"],disallowedTools:[],discoverSkills:true,inheritSkills:true,mcpServers:["docs"],mcpInheritance:"all" };
const expert = {name:"业务分析师",description:"整理需求、分析数据并形成可评审的交付文档",scope:"user",path:"/review/agents/analyst.md",raw:"---\nname: 业务分析师\n---\n根据项目背景分析问题，给出有依据的建议。",modelTags:["reasoning"]};
const pickerExperts = [
  { name: "汇报 PPT 制作", scope: "bundled", desktopBuiltin: true, path: "/review/agents/presentation.md", raw: "" },
  { name: "会议安排与纪要", scope: "bundled", desktopBuiltin: true, path: "/review/agents/meeting.md", raw: "" },
];
const pickerSkills = [
  { name: "echo-document-check", displayName: "文档检查", description: "核对 Word 的目录和交付要求", enabled: true, desktopBuiltin: true, scope: "bundled", path: "/review/skills/document-check" },
  { name: "echo-pdf-processing", displayName: "PDF 处理", description: "按指定页码合并或整理 PDF", enabled: true, desktopBuiltin: true, scope: "bundled", path: "/review/skills/pdf-processing" },
];
const project:ProjectMeta = {id:"review-local-project",name:"产品需求梳理",instructions:"梳理用户需求，完成可评审的方案。",createdAt:new Date().toISOString(),cwd:"/review/workspace",defaultModelId:models[0].id,connectors:[],experts:[],skills:[],plans:[],tasks:[{id:"local-task",title:"梳理需求",status:"pending",scope:"personal",source:"manual"}],assets:[{id:"local-file",name:"需求说明.md",kind:"file",path:"/review/reference.md"}],members:["保留原有本机备注"],conversations:[]};
const shared:TeamProjectSnapshot = {id:"00000000-0000-4000-8000-000000000001",name:project.name,goal:project.instructions!,scopeId:"scope",ownerId:"a",revision:1,updatedAt:Date.now(),role:"admin",members:[{userId:"a",username:"owner",displayName:"项目负责人",role:"admin",status:"active"}],tasks:[],decisions:[],assets:[],runs:[],events:[]};
const remote:TeamProjectSnapshot = {...structuredClone(shared),id:"00000000-0000-4000-8000-000000000002",name:"客户交付",role:params.has("remoteAdmin") ? "admin" : "viewer"};
shared.comments=[]; remote.comments=[];
const workspaceReview=params.get("surface")==="workspace";
const taskReview=params.get("surface")==="project-task";
const assignment = params.get("surface") === "assignment" ? assignmentReview(project, shared) : undefined;
const scopeReview=params.has("discussionScopes") || !!assignment;
if (taskReview) {
 shared.assets.push({id:"task-group-file",familyId:"task-group-family",title:"核对资料.md",version:1,status:"ready",ftsStatus:"ready",
  byteSize:50,currentDocumentId:"task-group-file",updatedAt:Date.now()});
}
const projectMessages: ProjectChatMessage[] = workspaceReview || scopeReview ? [{
 id: "review-project-topic", sequence: 1, createdAt: Date.now() - 2000, text: "本轮验收使用项目需求说明中的三项关键场景。",
 author: { id: "self", name: "我", kind: "human" },
}] : [];
const projectExperts: ProjectChatExpert[] = [];
const projectReceipts = new Set<string>();
const groupMessages:ProjectChatMessage[] = [];
const groupImages = new Map<string, ArrayBuffer>();
if (taskReview && params.has("chatFiles")) {
 shared.members.push({userId:"b",username:"lin",displayName:"林夏",role:"collaborator",status:"active"},
  {userId:"c",username:"zhou",displayName:"周屿",role:"collaborator",status:"active"});
 groupMessages.push(
  {id:"review-refund",sequence:2,createdAt:Date.now()-180000,author:{id:"b",name:"林夏",kind:"human"},text:"上次评审时，客服提到退款中和已退款的订单很容易看混。"},
  {id:"review-filter",sequence:3,createdAt:Date.now()-120000,author:{id:"c",name:"周屿",kind:"human"},text:"能把这两种状态分开筛选吗？核对订单时会快一些。"},
  {id:"review-confirm",sequence:4,createdAt:Date.now()-60000,author:{id:"a",name:"项目负责人",kind:"human"},text:"可以，我整理一下，发张截图给大家确认。"}
 );
}
const handoff = params.has("handoff");
if (handoff) {
  project.name=shared.name="123";
  const stats=document.createElement("canvas");
  stats.width=420; stats.height=110;
  const context=stats.getContext("2d")!;
  context.fillStyle="#eff4ff"; context.fillRect(0,0,420,110);
  context.fillStyle="#233258"; context.font="bold 22px system-ui";
  context.fillText("周末活动  /  到场 468 人",22,44);
  context.fillStyle="#2658ed"; context.fillRect(22,65,340,14);
  groupImages.set("stats",Uint8Array.from(atob(stats.toDataURL().split(",")[1]),c=>c.charCodeAt(0)).buffer);
  Object.assign(shared,{projectTaskChatFiles:true,projectTaskReplyFiles:true,projectChatFileList:true,projectChatFilePromotion:true,
    executionLeases:true,assignmentBatches:true,reviewDocuments:true});
  const stamp=Date.now();
  groupMessages.push({id:"recap",sequence:5,revision:1,text:"@Echo 看下活动数据",createdAt:stamp-1000,
    author:{id:"a",kind:"human",name:"项目负责人"},files:[
      {id:"stats",name:"到场统计.png",size:131072,mime:"image/png"},
      {id:"brief",name:"周末活动复盘.pdf",size:1850368,mime:"application/pdf"}]},
    {id:"answer",replyTo:"recap",sequence:6,revision:2,createdAt:stamp,author:{id:"echo",kind:"echo",name:"Echo"},
      text:"共到场 468 人，完成率 90%，还差 52 人。林晨今天 15:00 前在群里发未签到名单。"});
}
if(workspaceReview){
 project.name="客户洞察与产品规划";project.description="汇总客户反馈，形成有依据、可落地的产品规划与交付文档。";
 project.skills=[{id:"/review/skills/analysis",name:"数据分析"}];
 project.tasks=[{id:"analysis",title:"竞品分析与产品机会点",description:"对比三款同类产品，梳理客户需求与可落地的改进方向。",acceptance:"结论可追溯，提供三项可执行建议。",sessionId:"analysis-session",status:"in_progress",scope:"personal",source:"manual"},{id:"roadmap",title:"形成下一季度产品路线图",sessionId:"roadmap-session",status:"in_progress",scope:"personal",source:"manual"},{id:"todo",title:"准备产品评审会汇报材料",status:"pending",scope:"personal",source:"manual"}];
 project.decisions=[{id:"decision",content:"需求排序统一采用用户影响、业务价值和实现成本三个维度。",rationale:"评审标准保持一致",status:"active",createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}];
 useSessionsStore.setState({independent:[{sessionId:"analysis-session",title:"竞品分析与产品机会点",cwd:"/review/workspace",status:"completed",updatedAt:new Date().toISOString()},{sessionId:"roadmap-session",title:"形成下一季度产品路线图",cwd:"/review/workspace",status:"working",updatedAt:new Date().toISOString()}],drafts:{}});
 localStorage.setItem("echoagent.task-artifacts.v1",JSON.stringify([{id:"output",path:"/review/workspace/竞品分析报告.md",kind:"edit",title:"Write report",toolCallId:"write-report",status:"completed",verifiedOutput:true,sessionId:"analysis-session",sessionTitle:"竞品分析与产品机会点",cwd:"/review/workspace",updatedAt:Date.now()}]));
}
const scheduled:any[]=[];const records:any[]=[];
let created=params.get("linked")==="1"; let organizationOffline=params.get("organization")==="offline"; const calls:unknown[]=[];
const deletedProjects = new Set(params.has("linkedDeleted") ? [shared.id] : []);
const callbacks = new Map<number, unknown>();
Object.assign(window,{reviewCalls:calls,reviewSetOrganizationOffline:(offline:boolean)=>{organizationOffline=offline;},__TAURI_INTERNALS__:{metadata:{currentWindow:{label:"main"},currentWebview:{label:"main"}},transformCallback:(callback:unknown)=>{const id=callbacks.size+1;callbacks.set(id,callback);return id;},unregisterCallback:(id:number)=>callbacks.delete(id),invoke:async(command:string,args:any={})=>{
 calls.push({command,args});
 if(assignment && ["projects_review_revision", "org_project_submit_delivery", "org_project_read_delivery", "read_text_file", "org_preview_document"].includes(command)){
   return assignment(command,args.request ?? args,args.resourceId);
 }
 switch(command){
  case "notify_desktop_status":return {enabled:true};
  case "weixin_project_reminder_settings":return {connected:true,contextReady:true,enabled:false};
  case "agents_get":if(assignment)return expert.raw;return [];
  case "agents_list":return params.has("projectPicker") ? [expert, ...pickerExperts] : [expert];
  case "agents_definition_settings":return structuredClone(settings);
  case "agents_configure_definition":settings=args.settings;return args.raw;
  case "agents_merge_definition":return args.originalRaw;
  case "agents_template":return expert.raw;
  case "agents_update":return expert;
  case "skills_list":return [{name:"writing",displayName:"文档撰写",description:"形成结构化报告与交付文档",enabled:true,scope:"user"},{name:"analysis",path:"/review/skills/analysis",displayName:"数据分析",description:"整理数据、识别趋势并形成建议",enabled:true,scope:"server",capability:{declared:false,state:"instruction_only",ready:true,capabilities:[],checks:[]}},{name:"retired",displayName:"已停用技能",enabled:false,scope:"user"},...(params.has("projectPicker") ? pickerSkills : [])];
  case "mcp_list":return [{name:"docs",displayName:"组织文档",enabled:true,live:true,status:"ready",tools:[],source:"user"},{name:"repo",displayName:"代码仓库",enabled:true,live:true,status:"ready",tools:[],source:"user"},{name:"mail",displayName:"企业邮箱",enabled:true,authRequired:true,tools:[],source:"user"}];
  case "org_project_read_chat_image":return groupImages.get(args.fileId);
  case "org_project_request":{
   if(organizationOffline)throw new Error("refresh organization session: error sending request for url (https://isolated.example/api/v1/auth/refresh)");
   if(params.get("service")==="unsupported")throw new Error("接口不存在");
   if(args.action==="list")return structuredClone([...(created?[shared]:[]),remote].filter(project=>!deletedProjects.has(project.id)));
   if(args.action==="listChatFiles" && handoff) return {total:2,items:groupMessages.find(m=>m.id==="recap")!.files!.map(f=>({
     ...f, authorId:"a",authorName:"项目负责人",messageId:"recap",revision:1,createdAt:Date.now(),canPromote:true
   }))};
   if(args.action==="capabilities")return {version:6,projectChatFiles:params.has("chatFiles"),
    ...(params.has("echoAnalysis") && {projectEchoAnalysis:true, projectEchoRevision:1}),
    ...(params.has("documentPlan") && {documentPlanVersion:1,projectEchoDocuments:true,projectEchoMainOnly:true}),
    ...(assignment && {reviewDocuments:true,projectEchoMainOnly:true,projectDocumentStates:true}),
    projectConversationSettings:params.has("groupSettings"),projectTaskChatFiles:handoff,projectTaskReplyFiles:handoff,executionLeases:handoff,assignmentBatches:!!assignment||handoff,taskDependencies:!!assignment,memberSearch:true,memberRoles:true,idempotentCreate:true,taskIdentity:true,projectComments:true,decisionRevisions:true,projectDeletion:true,projectConversation:scopeReview};
   if(args.action==="conversationSettings" && params.has("groupSettings"))return {
    revision:1, canManage:(args.projectId===remote.id?remote:shared).role==="admin", modelId:null, activeModelId:"organization/model",
    ...(params.has("echoAnalysis") && {inputServices:{analysis:true,documents:params.has("documentPlan"),chat:"chat.example"}}),
    ...(params.has("documentPlan") && {projectEchoMainOnly:true,documentCapabilities:{revision:"a".repeat(64),model:"organization/model",host:"chat.example",status:"verified",mainImages:2,scopedPdf:false}}),
    modelOptions:[{id:"organization/model",label:"组织推理模型"}],scopeOptions:[{id:"design", name:"团队设计规范"}],scopeIds:["design"],
   };
   if (assignment && args.projectId === shared.id) {
     const result = assignment(args.action, args.body, args.resourceId);
     if (result !== undefined) return result;
   }
   if(args.action==="sendConversationMessage" && params.has("chatFiles")){
    const files=args.body.files.map(({name,mime,base64}:{name:string;mime:string;base64:string})=>{
     const id=crypto.randomUUID();
     const bytes=Uint8Array.from(atob(base64),c=>c.charCodeAt(0));
     groupImages.set(id,bytes.buffer);
     return {id,name,mime,size:bytes.length};
    });
    const message:ProjectChatMessage={id:args.body.clientRequestId,sequence:groupMessages.length+2,createdAt:Date.now(),
     text:args.body.text,files,author:{id:"a",name:"项目负责人",kind:"human"}};
    groupMessages.push(message);
    return message;
   }
   if(args.action==="conversation"&&scopeReview)return {messages:[{id:"org-discussion",sequence:1,createdAt:Date.now()-240000,author:{id:"a",name:"项目负责人",kind:"human"},text:params.has("chatFiles")?"今天先看订单列表的状态筛选，原始需求在这里。":"这条消息只在组织讨论中显示。",
    attachments:taskReview ? [{id:"task-group-file",title:"核对资料.md",version:1}] : undefined},...groupMessages],experts:[],hasOlder:false};
   if(args.action==="delete"){
    const target=args.projectId===remote.id?remote:args.projectId===shared.id?shared:undefined;
    if(!target||target.role!=="admin")throw new Error("当前项目角色无权执行此操作");
    if(!deletedProjects.has(target.id)&&args.body.expectedRevision!==target.revision)throw new Error("项目已更新，请刷新后重试");
    deletedProjects.add(target.id);return {id:target.id};
   }
   if(deletedProjects.has(args.projectId))throw new Error("共享项目已删除");
   if(args.action==="create"){created=true;return structuredClone(shared);}
   if(args.action==="memberCandidates")return [{userId:"b",username:"liming",displayName:"李明"}];
   if(args.action==="addMember"){shared.members.push({userId:"b",username:args.body.username,displayName:"李明",role:args.body.role,status:"active"});shared.revision++;return structuredClone(shared);}
   if(args.action==="createTask"){const id=`remote-task-${shared.tasks.length}`;shared.tasks.push({id,title:args.body.title,description:args.body.description??"",acceptance:args.body.acceptance??"",assigneeId:null,assigneeName:null,status:"pending",revision:1,updatedAt:Date.now()});return {id};}
   if(args.action==="ask"){const p=args.projectId===remote.id?remote:shared;return {answer:"当前任务待验收，建议先核对交付成果。[来源1]",verification:"extractive_fallback",insufficient:true,gaps:["部分资料仍在处理中"],projectRevision:p.revision,updatedAt:p.updatedAt,citations:[{id:"来源1",title:"项目规范",resourceId:"shared-document",kind:"md",quote:"旧摘录",openUrl:"/docs/shared-document"}]};}
   if(args.action==="createComment"){shared.comments!.unshift({id:args.body.clientRequestId,content:args.body.content,createdAt:Date.now(),actorName:"项目负责人"});return {id:args.body.clientRequestId};}
   return structuredClone(args.projectId===remote.id?remote:shared);
  }
  case "org_project_upload":shared.assets=[{id:"shared-document",familyId:"shared-family",title:"需求说明.md",version:1,status:"ready",ftsStatus:"ready",byteSize:100,currentDocumentId:"shared-document",updatedAt:Date.now()}];return {docId:"shared-document",familyId:"shared-family",status:"ready"};
  case "org_fetch_document":return {text:"项目规范原文：结论需保留来源，任务完成后由负责人验收。"};
  case "org_preview_document":return {content:"核对资料原文"};
  case "projects_prepare_workspace":return `/review/EchoAgent/Projects/${args.projectId}`;
  case "projects_save":return;
  case "projects_load":
  case "projects_load_if_present":return [project];
  case "project_conversation_snapshot":return {messages:structuredClone(projectMessages.filter(message=>!args.before||message.sequence<args.before)),experts:structuredClone(projectExperts),pendingReplies:0,hasOlder:false};
  case "project_conversation_receipt":return projectMessages.find(message=>message.id===args.clientRequestId)??null;
  case "project_conversation_send":{
   const message = args.message as ProjectChatDraft & {clientRequestId:string};
   if(projectReceipts.has(message.clientRequestId))return;
   projectReceipts.add(message.clientRequestId);
   const author = {id:"self",name:"我",kind:"human" as const};
   projectMessages.push({id:message.clientRequestId,sequence:projectMessages.length+1,author,text:message.text,createdAt:Date.now(),replyTo:message.replyTo,
    attachments:project.assets.filter(file=>message.attachmentIds?.includes(file.id)).map(file=>({id:file.id,title:file.name,version:1}))});
   if(message.mentionIds.includes("echo"))projectMessages.push({id:`echo-${message.clientRequestId}`,sequence:projectMessages.length+1,author:{id:"echo",name:"Echo",kind:"echo"},
    text:"已确认本轮验收使用项目需求说明中的三项关键场景。",createdAt:Date.now(),replyTo:message.clientRequestId,
    references:[{kind:"message",id:"review-project-topic",title:"原始验收讨论"}],attachments:[{id:"local-file",title:"需求说明.md",version:1}]});
   return;
  }
  case "project_assets_use":return args.paths??["/review/reference.md"];
  case "project_assets_import":return args.sources.map((path:string,i:number)=>({name:path.split('/').pop(),path:`/review/project-files/${Date.now()}-${i}.md`,kind:"file",ext:"md",sizeBytes:120,updatedAt:new Date().toISOString()}));
  case "filesystem_pick_files":return workspaceReview?["/review/new-reference.md"]:[];
  case "filesystem_pick_directory":return "/review/workspace";
  case "filesystem_attachment_stats":return {files:(args.paths??[]).map((path:string)=>({inputPath:path,path,sizeBytes:120})),rejected:[]};
  case "path_stat":return {absolute:args.path,exists:true,kind:"file"};
  case "read_text_file":return "# 竞品分析报告\n\n## 主要发现\n\n项目上下文复用、进度呈现和成果管理应形成完整流程。\n\n## 建议行动\n\n优先验证三项改进方向，并保留原始反馈来源。";
  case "session_exports_catalog":return [];
  case "automations_snapshot":return {automations:scheduled,records};
  case "automations_save":{const i=scheduled.findIndex(a=>a.id===args.automation.id);
    const saved=i<0?{...args.automation,id:`automation-${scheduled.length}`,createdAt:new Date().toISOString(),editRevision:1}
      :{...scheduled[i],...args.automation.changes,editRevision:(scheduled[i].editRevision??0)+1};
    if(i<0)scheduled.push(saved);else scheduled[i]=saved;return saved;}
  case "automations_set_status":{const a=scheduled.find(a=>a.id===args.id);if(a)a.status=args.status;return;}
  case "automations_run":{records.unshift({id:"scheduled-run",automationId:args.id,automationName:"项目周报",status:"running",startedAt:new Date().toISOString(),sessionId:"scheduled-session",cwd:"/review/workspace",archived:false});return "scheduled-run";}
  case "agent_cancel":return;
  case "agent_set_knowledge_sources":return {personalSelected:args.personal,organizationSelected:args.organization,personalAttached:args.personal,organizationAttached:args.organization};
  case "permission_mode_get":return {permissionMode:"ask",configuredPermissionMode:"ask",locked:false};
  case "plugin:event|listen":return 1;
  case "plugin:event|unlisten":return;
  default:return [];
 }
}},__TAURI_EVENT_PLUGIN_INTERNALS__:{unregisterListener:()=>{}}});
if(params.get("linked")==="1")project.sharedProjects={"review-account":shared.id};
if(taskReview) {
 useSessionStore.getState().setSession("project-workbench-session");
 if(params.has("chatFiles"))useSessionStore.getState().setMessages([
  {id:"input",role:"user",complete:true,promptId:"review",parts:[{kind:"text",text:"把订单状态筛选的需求整理成表格，方便发给群里确认。"}]},
  {id:"response",role:"assistant",complete:true,promptId:"review",parts:[{kind:"text",text:[
   "建议保留四个筛选项，把已发起退款和已完成退款的订单分开显示。",
   "","### 订单状态筛选","", "| 筛选项 | 显示范围 | 客服核对内容 |","| --- | --- | --- |",
   "| 全部 | 所有订单 | 查看完整记录 |","| 已支付 | 支付成功且未申请退款 | 确认到账时间 |",
   "| 退款中 | 已申请，尚未完成 | 跟进退款进度 |","| 已退款 | 退款已完成 | 核对退款金额 |",
   "","退款中和已退款都保留文字标签，避免只靠颜色区分。"
  ].join("\n")}]}
 ]);
 useSessionsStore.setState({currentSessionId:"project-workbench-session", independent:[{sessionId:"project-workbench-session",
  title:"整理评审材料",cwd:project.cwd,status:"completed"}]});
}
useProjectsStore.setState({projects:params.has("empty")?[]:[project],persistError:null,persisting:false});
useOrgSessionStore.setState({hydrated:true,boundaryRevision:1,session:{loggedIn:true,accountId:"review-account",accountGeneration:1,serverUrl:"https://isolated.example",user:{id:"a",username:"owner",displayName:"项目负责人",role:"member",clearance:0}}});
if(params.get("surface")==="knowledge"){
 useOrgSessionStore.setState({session:{...useOrgSessionStore.getState().session!,organizationMemoryEnabled:true,bootstrap:{apiVersion:1,user:{id:"a",username:"owner",displayName:"项目负责人",role:"member",clearance:0},scopes:[{id:"team",kind:"team",name:"产品团队"},{id:"org",kind:"org",name:"全公司"}],policy:{},serverTime:Date.now()}}});
 useKnowledgeStore.setState({sessionSources:{"select-review":["organization"]},sessionOrganizationScopeIds:{"select-review":["team"]}});
}
function ProjectTaskReview() {
 const [isGroupOpen, setGroupOpen] = React.useState(false);
 const closeGroup = () => setGroupOpen(false);
 return <main className="app__main" style={{height:"100%"}}>
  <ChatView title="整理评审材料" cwd={project.cwd} modelId={models[0].id} models={models} apiReady
   onCancel={() => {}} onSend={() => {}} projectGroup={{unread:1,canShare:true,onClose:closeGroup,
    onToggle:() => setGroupOpen(open => !open), panel:isGroupOpen ? drawer => <ProjectTaskGroup project={project}
     onStartTeamWork={handoff ? async()=>"preview-session" : undefined} onBack={closeGroup} onCloseEmbeddedGroup={closeGroup} embeddedDrawer={drawer} models={models} defaultModelId={models[0].id} /> : undefined}} />
 </main>;
}

createRoot(document.getElementById("root")!).render(<ThemeProvider><ModelCatalogContext.Provider value={models}>{params.get("surface")==="expert"?<AssistantsPanel/>:params.get("surface")==="knowledge"?<div style={{ padding: 24, marginTop: 340 }}><InputAddMenu onPickFiles={() => {}} knowledge={{ sessionId: "select-review" }} /></div>:taskReview?<ProjectTaskReview />:<ProjectsPanel models={models} defaultModelId={models[0].id} onOpenProjectWorkItemSession={(projectId,sessionId,cwd)=>{calls.push({command:"review_open_project_session",args:{projectId,sessionId,cwd}});}} onStartProjectConversation={async(projectId,text,modelId,options)=>{const attachments=await options.prepareAttachments?.();calls.push({command:"review_start_project_task",args:{projectId,text,modelId,attachments,cwd:options.cwd}});const sessionId=`new-session-${Date.now()}`;useProjectsStore.getState().addConversation(projectId,{sessionId,title:text,createdAt:new Date().toISOString(),modelId});useSessionsStore.getState().upsert({sessionId,title:text,cwd:options.cwd??"/review/task",status:"working"});return sessionId;}}/>}</ModelCatalogContext.Provider></ThemeProvider>);
