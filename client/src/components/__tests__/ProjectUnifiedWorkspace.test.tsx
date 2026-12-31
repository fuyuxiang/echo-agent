import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { ProjectDetailView } from "../ProjectDetailView";
import * as projectFiles from "@/lib/project-files";
import * as orgClient from "@/lib/org-client";
import type { TaskArtifact } from "@/lib/artifact-catalog";
import { ProjectSessionNotice } from "../ProjectSessionNotice";
import { ProjectMaterials } from "../ProjectMaterials";
import { agentCancel, agentListPendingInteractions, filesystemPickFiles, projectAssetsUse, projectsPrepareWorkspace, projectsSave } from "@/lib/agent-client";
import { ProjectTasks } from "../ProjectTasks";
import { ProjectSettingsDialog } from "../ProjectSettingsDialog";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { useSessionsStore } from "@/stores/sessions-store";
import { useSessionStore } from "@/stores/session-store";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { usePermissionModeStore } from "@/stores/permission-mode-store";
import { ProjectRequestFailure, type TeamProjectSnapshot } from "@/lib/team-project-client";
import type { ProjectWorkspace } from "@/lib/use-project-workspace";
const api=vi.hoisted(()=>({preflight:vi.fn().mockResolvedValue(undefined),request:vi.fn(),caps:vi.fn(),upload:vi.fn()}));
vi.mock("@/lib/project-execution",async original=>({...await original<object>(),preflightProjectWorkspace:api.preflight}));
vi.mock("@/lib/team-project-client",async original=>({...await original<object>(),teamProjectRequest:api.request,projectCollaborationCapabilities:api.caps,teamProjectUpload:api.upload}));
vi.mock("@/lib/agent-client",()=>({agentCancel:vi.fn(),agentListPendingInteractions:vi.fn(),projectsPrepareWorkspace:vi.fn(async(id:string)=>`/workspace/Projects/${id}`),projectsSave:vi.fn().mockResolvedValue(undefined),projectAssetsUse:vi.fn().mockResolvedValue(["/private/result.md"]),filesystemPickFiles:vi.fn().mockResolvedValue([]),filesystemAttachmentStats:vi.fn(async (paths:string[])=>({files:paths.map(path=>({path,inputPath:path,sizeBytes:20})),rejected:[]})),permissionModeGet:vi.fn().mockResolvedValue({permissionMode:"ask",configuredPermissionMode:"ask",locked:false})}));
const project:ProjectMeta={id:"p",name:"统一项目",createdAt:"2026-01-01",instructions:"原指令",defaultModelId:"m",tasks:[],conversations:[],assets:[],plans:[],skills:[{id:"old-skill",name:"保留技能"}],experts:[],connectors:[],members:["原备注"],sharedProjects:{account:"shared"}};
const snapshot:TeamProjectSnapshot={id:"shared",name:project.name,goal:"共享说明",scopeId:"scope",ownerId:"a",role:"admin",revision:1,updatedAt:100,members:[],tasks:[],assets:[],runs:[],events:[],decisions:[]};
const picker={options:{skills:[],experts:[],connectors:[]},loading:false,error:null};
const models=[{id:"m",label:"默认模型"}];
async function openTeamDraft() {
 fireEvent.click(screen.getByRole("button",{name:"项目更多操作"}));
 const start=await screen.findByRole("menuitem",{name:"发起团队任务"});
 fireEvent.click(start);
 expect(screen.getByText(/任务描述和执行报告对项目成员可见/)).toBeVisible();
}
const workspace=()=>({snapshot:structuredClone(snapshot),loading:false,error:"",refresh:vi.fn().mockResolvedValue(undefined),mutate:vi.fn().mockResolvedValue({id:"remote"})}) as unknown as ProjectWorkspace;
beforeEach(()=>{
 localStorage.clear();vi.clearAllMocks();api.caps.mockResolvedValue({version:3,taskIdentity:true});
 useProjectsStore.setState({projects:[structuredClone(project)],persistError:null,persisting:false,draftPermissions:{}});
 useSessionsStore.setState({independent:[],drafts:{}});usePermissionModeStore.setState(usePermissionModeStore.getInitialState());
 // Pending files live in a separate in-memory store until the account changes.
 // Start a new session even if the previous test stopped before acknowledging a send.
 useOrgSessionStore.setState({hydrated:true,boundaryRevision:useOrgSessionStore.getState().boundaryRevision+1,session:{loggedIn:true,accountId:"account",accountGeneration:1,serverUrl:"https://example.test",user:{id:"a",username:"a",displayName:"A",role:"member",clearance:0}}});
 api.request.mockResolvedValue(structuredClone(snapshot));
});

const docCaps = {
  projectEchoAnalysis:true, projectEchoRevision:7, projectEchoDocuments:true, projectEchoMainOnly:true, documentPlanVersion:1 as const,
  documentSettings: {projectEchoMainOnly:true,revision:3,modelId:null,scopeOptions:[],modelOptions:[],scopeIds:[],activeModelId:"chat",canManage:false,
    inputServices:{analysis:true,documents:true,chat:"main.org"},
    documentCapabilities:{status:"verified" as const,revision:"a".repeat(64),host:"main.org",model:"chat",mainImages:2,scopedPdf:false}},
};
async function enterProjectChat() {
  fireEvent.click(await screen.findByLabelText("项目群", {selector:"button"}));
  return screen.findByLabelText("项目消息", {selector:"textarea"});
}
const sendProjectChat = () => screen.getByLabelText("发送项目消息", {selector:"button"});

async function failGroupAttachmentSend() {
  api.caps.mockResolvedValue({ version:6, projectConversation:true, projectChatFiles:true,
    ...docCaps, projectEchoRevision:76 });
  const sends: Record<string, unknown>[] = [];
  api.request.mockImplementation(async (action, _id, body) => {
    if (action === "list") return [snapshot];
    if (action === "snapshot") return snapshot;
    if (action === "conversation") return {messages:[], experts:[]};
    if (action === "conversationSettings") return docCaps.documentSettings;
    if (action === "sendConversationMessage") {
      sends.push(body);
      if (sends.length === 1) throw new Error("连接中断");
      return {id:"msg", author:{id:"a",name:"我",kind:"human"}};
    }
    throw new Error("Unexpected action " + action);
  });
  render(<ProjectDetailView project={project} models={models} picker={picker} onBack={vi.fn()} onCloseEmbeddedGroup={vi.fn()} />);
  const input = await screen.findByLabelText("项目消息", {selector:"textarea"});
  fireEvent.change(input, {target:{value:"@Echo 读文件"}});
  fireEvent.drop(input, {dataTransfer:{files:[new File(["abc"], "资料.txt")]}});
  await screen.findByText(/^附件分析 · 1 项/);
  const send = sendProjectChat();
  await waitFor(() => expect(send).toBeEnabled());
  fireEvent.click(send);
  await screen.findByText("连接中断");
  expect(sends[0]).toMatchObject({echoRequest:{gatewayRevision:76,inputs:[{source:"upload",index:0}]},
    files:[{name:"资料.txt",mime:"text/plain",base64:"YWJj"}]});
  expect(sends[0]).not.toHaveProperty("pendingFileIds");
  return {input,send,sends};
}

it("群聊重试沿用原授权和请求标识，不改变附件内容", async () => {
  const {input,send,sends} = await failGroupAttachmentSend();
  fireEvent.click(send);
  await waitFor(() => expect(input).toHaveValue(""));
  expect(sends).toHaveLength(2);
  expect(sends[1]).toEqual(sends[0]);
});

it("群聊取消分析后先核对历史，确认后保留群文件并换用新标识", async () => {
  const {input,send,sends} = await failGroupAttachmentSend();
  fireEvent.click(screen.getByText(/^附件分析 · 1 项/));
  fireEvent.click(screen.getByLabelText("本次交给 Echo · 资料.txt"));
  const reads = () => api.request.mock.calls.filter(([action]) => action === "conversation").length;
  const before = reads();
  fireEvent.click(send);
  expect(await screen.findByText(/本次修改尚未发送/)).toBeVisible();
  expect(reads()).toBeGreaterThan(before);
  expect(sends).toHaveLength(1);
  expect(input).toHaveValue("@Echo 读文件");
  fireEvent.click(send);
  await waitFor(() => expect(input).toHaveValue(""));
  expect(sends).toHaveLength(2);
  expect(sends[1]).toMatchObject({echoRequest:{gatewayRevision:76,inputs:[]}, files:sends[0].files});
  expect(sends[1].clientRequestId).not.toBe(sends[0].clientRequestId);
});

it.each([
  new Error("read organization response: interrupted"),
  new ProjectRequestFailure("unknown","organization response exceeds the response safety limit"),
  new ProjectRequestFailure("connection","organization server unavailable (HTTP 503): unauthorized"),
])("群聊丢回执后仅确认已核对的内容，历史读取失败和再次改写都不能直接发送 · %s", async failure => {
  api.caps.mockResolvedValue({version:6, projectConversation:true});
  const sends: Record<string, unknown>[] = [];
  let offline = false;
  api.request.mockImplementation(async (action, _id, body) => {
    if (action === "list") return [snapshot];
    if (action === "snapshot") return snapshot;
    if (action === "conversation") {
      if (offline) throw new Error("暂时无法读取");
      return {messages:sends.length ? [{id:"msg1",sequence:1,createdAt:100,author:{id:"a",name:"我",kind:"human"},text:"原消息"}] : [],experts:[]};
    }
    if (action === "sendConversationMessage") {
      sends.push(body);
      if (sends.length === 1) throw failure;
      return {id:"msg2", author:{id:"a",name:"我",kind:"human"}};
    }
    throw new Error("Unexpected action " + action);
  });
  render(<ProjectDetailView project={project} models={models} picker={picker} onBack={vi.fn()} />);
  const input = await enterProjectChat();
  const send = sendProjectChat();
  const edit = (value:string) => fireEvent.change(input, {target:{value}});
  edit("原消息");
  fireEvent.click(send);
  await screen.findByText(failure.message);
  offline = true;
  edit("第二版");
  fireEvent.click(send);
  await screen.findByText(/暂时无法核对上次消息/);
  expect(sends).toHaveLength(1);
  offline = false;
  fireEvent.click(send);
  await screen.findByText(/已刷新历史记录/);
  expect(screen.getByText("原消息")).toBeVisible();
  expect(sends).toHaveLength(1);
  edit("第三版");
  fireEvent.click(send);
  await screen.findByText(/已刷新历史记录/);
  expect(sends).toHaveLength(1);
  fireEvent.click(send);
  await waitFor(() => expect(input).toHaveValue(""));
  expect(sends.map(item => item.text)).toEqual(["原消息","第三版"]);
  expect(sends[0].clientRequestId).not.toBe(sends[1].clientRequestId);
});

it("群聊核对中切换账号时丢弃迟到的历史，新账号不能沿用旧草稿和请求标识", async () => {
  const linked = {...project,sharedProjects:{account:"shared",other:"shared"}};
  useProjectsStore.setState({projects:[linked]});
  api.caps.mockResolvedValue({version:6, projectConversation:true});
  const sends: Record<string, unknown>[] = [];
  let blockHistory = false;
  let resolveHistory: ((page:unknown) => void) | undefined;
  api.request.mockImplementation(async (action, _id, body) => {
    if (action === "list") return [snapshot];
    if (action === "snapshot") return snapshot;
    if (action === "conversation") {
      if (blockHistory) return new Promise(resolve => { resolveHistory = resolve; });
      return {messages:[],experts:[]};
    }
    if (action === "sendConversationMessage") {
      sends.push(body);
      if (sends.length === 1) throw new Error("network timeout");
      return {id:"msg", author:{id:"b",name:"我",kind:"human"}};
    }
    throw new Error("Unexpected action " + action);
  });
  render(<ProjectDetailView project={linked} models={models} picker={picker} onBack={vi.fn()} />);
  const send = () => fireEvent.click(sendProjectChat());
  const input = await enterProjectChat();
  fireEvent.change(input, {target:{value:"同一文本"}});
  send();
  await screen.findByText("network timeout");
  blockHistory = true;
  fireEvent.change(input, {target:{value:"甲的草稿"}});
  send();
  await waitFor(() => expect(resolveHistory).toBeDefined());
  blockHistory = false;
  const previous = useOrgSessionStore.getState().session!;
  act(() => useOrgSessionStore.getState().setSession({...previous, accountId:"other",accountGeneration:2,
    user:{...previous.user!,id:"b",username:"b",displayName:"B"}}));
  const next = await enterProjectChat();
  await act(async () => resolveHistory!({messages:[{id:"old",sequence:1,createdAt:100,author:{id:"a",name:"甲",kind:"human"},text:"甲的历史"}],experts:[]}));
  expect(next).toHaveValue("");
  expect(screen.queryByText("甲的历史")).toBeNull();
  expect(sends).toHaveLength(1);
  fireEvent.change(next, {target:{value:"同一文本"}});
  send();
  await waitFor(() => expect(next).toHaveValue(""));
  expect(sends).toHaveLength(2);
  expect(sends[0].clientRequestId).not.toBe(sends[1].clientRequestId);
  expect(useSessionsStore.getState().drafts["project-chat:account:shared"]).toBe("甲的草稿");
});

it("模型配置变化后可刷新分析能力，保留附件并等用户重新勾选和发送", async () => {
  const caps = { version:6, projectConversation:true, projectChatFiles:true, ...docCaps };
  api.caps.mockResolvedValue({...caps, projectEchoRevision:4});
  const sends: Record<string, unknown>[] = [];
  api.request.mockImplementation(async (action, _id, body) => {
    if (action === "list") return [snapshot];
    if (action === "snapshot") return snapshot;
    if (action === "conversation") return {messages:[], experts:[]};
    if (action === "conversationSettings") return docCaps.documentSettings;
    if (action === "sendConversationMessage") {
      sends.push(body);
      if (sends.length === 1) throw new ProjectRequestFailure("rejected","组织模型配置已变化，请刷新分析能力并重新确认附件");
      return {id:"msg", author:{id:"a",name:"我",kind:"human"}};
    }
    throw new Error("Unexpected action " + action);
  });
  render(<ProjectDetailView project={project} models={models} picker={picker} onBack={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", {name:"项目群"}));
  const input = await screen.findByRole("textbox", {name:"项目消息"});
  fireEvent.change(input, {target:{value:"@Echo 读图"}});
  fireEvent.drop(input, {dataTransfer:{files:[new File(["abc"], "截图.png")]}});
  await screen.findByRole("button",{name:/附件分析/});
  fireEvent.click(screen.getByRole("button", {name:"发送项目消息"}));
  const refresh = await screen.findByRole("button", {name:"刷新分析能力"});
  expect(sends[0].echoRequest).toMatchObject({gatewayRevision:4, inputs:[{source:"upload",index:0}]});
  api.caps.mockResolvedValue({...caps, projectEchoRevision:5});
  fireEvent.click(refresh);
  fireEvent.click(await screen.findByRole("button", {name:/附件分析/}));
  const selected = await screen.findByRole("checkbox", {name:/截图.png/});
  expect(selected).not.toBeChecked();
  expect(screen.getByRole("textbox", {name:"项目消息"})).toHaveValue("@Echo 读图");
  expect(sends).toHaveLength(1);
  fireEvent.click(selected);
  expect(screen.queryByText(/图片仅识别文字/)).toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"发送项目消息"}));
  await waitFor(() => expect(screen.queryByRole("button", {name:"预览截图.png"})).toBeNull());
  expect(sends[1]).toMatchObject({echoRequest:{gatewayRevision:5, inputs:[{source:"upload",index:0}]}, files:sends[0].files});
  expect(sends[1].clientRequestId).not.toBe(sends[0].clientRequestId);
});

it.each([false, true])("提取任务只在明确引用时使用临时附件分析回复，引用状态 %s", async quoted => {
  api.caps.mockResolvedValue({version:6, projectConversation:true, taskIdentity:true, assignmentBatches:true});
  const author = {id:"a", name:"我", kind:"human"};
  const history = Array.from({length:13}, (_, i) => ({
    id:"m" + i, sequence:i + 1, revision:1, text:"讨论 " + i, author, createdAt:100 + i,
  }));
  const analysis = {id:"analysis", sequence:14, revision:2, text:"附件识别摘录", attachmentAnalysis:true,
    author:{id:"echo",name:"Echo",kind:"echo"}, createdAt:114};
  const command = {id:"command", sequence:15, revision:1, text:"@Echo 提取任务", author, createdAt:115};
  const messages = [...history, analysis];
  const plans: unknown[] = [];
  api.request.mockImplementation(async (action, _id, body) => {
    if (action === "list") return [snapshot];
    if (action === "snapshot") return snapshot;
    if (action === "conversation") return {messages:messages.slice(), experts:[]};
    if (action === "conversationSettings") return docCaps.documentSettings;
    if (action === "sendConversationMessage") { messages.push(command); return command; }
    if (action === "planAssignments") { plans.push(body); return {tasks:[],projectRevision:1}; }
    throw new Error("Unexpected action " + action);
  });
  render(<ProjectDetailView project={project} models={models} picker={picker} onBack={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", {name:"项目群"}));
  await screen.findByText("附件识别摘录");
  if (quoted) {
    fireEvent.click(screen.getByRole("button", {name:"操作 Echo 的消息"}));
    fireEvent.click(screen.getByRole("menuitem", {name:"引用回复"}));
  }
  fireEvent.change(screen.getByRole("textbox", {name:"项目消息"}), {target:{value:command.text}});
  fireEvent.click(screen.getByRole("button", {name:"发送项目消息"}));
  await waitFor(() => expect(plans).toHaveLength(1));
  const expected = quoted ? [analysis] : [...history.slice(-12), command];
  expect(plans[0]).toEqual({sources:expected.map(({id,revision}) => ({id,revision}))});
});

it.each(["confirmed","full","retracted","changed","missing","overlap","separate"])("群文件执行在确认卡锁定本人输入与交付范围 %s", async scenario => {
  if (scenario === "overlap" || scenario === "separate") {
    useProjectsStore.setState({projects:[{...project,cwd:"/workspace/a"},
      {...project,id:"other",name:"其他项目",sharedProjects:{},cwd:scenario === "overlap"?"/workspace/a/private":"/workspace/ab"}]});
  }
  const caps = {version:6, projectConversation:true, projectChatFiles:true, taskIdentity:true,
    assignmentBatches:true, executionLeases:true, projectTaskChatFiles:true};
  api.caps.mockResolvedValue(caps);
  const files = [{id:"f1",name:"报价.txt",mime:"text/plain",size:30},{id:"f2",name:"草稿.txt",mime:"text/plain",size:40}];
  const source = {id:"source",sequence:1,revision:4,text:"@Echo 生成报告",files,
    createdAt:100,author:{id:"a",name:"我",kind:"human"}};
  const tasks: TeamProjectSnapshot["tasks"] = [];
  const creates: unknown[] = [];
  api.request.mockImplementation(async (action, _projectId, body) => {
    if (action === "list") return [snapshot];
    if (action === "snapshot") return {...snapshot,...caps,tasks:[...tasks]};
    if (action === "conversation") return {messages:[source],experts:[]};
    if (action === "createAssignments") {
      creates.push(body);
      if (creates.length === 1) throw new Error("创建回执丢失");
      tasks.push({...body.tasks[0],id:"task",status:"pending",revision:1,assignmentId:"assignment",
        chatFileInputs:scenario === "missing" ? [] : [{...body.tasks[0].chatFileInputs[0],name:"报价.txt",mime:"text/plain",size:30}]});
      return {id:"assignment",tasks:[{id:"task",itemId:"1"}]};
    }
    throw new Error("Unexpected action " + action);
  });
  const start = vi.fn().mockResolvedValue("file-run");
  render(<ProjectDetailView project={project} models={models} picker={picker} onBack={vi.fn()} onStartTeamWork={start} />);
  fireEvent.click(screen.getByRole("button",{name:"项目群"}));
  async function open() {
    fireEvent.click(await screen.findByRole("button",{name:"操作 我 的消息"}));
    fireEvent.click(screen.getByRole("menuitem",{name:/交给 Echo 执行.*下一步选择附件/}));
    const dialog = within(await screen.findByRole("dialog",{name:"交给 Echo 执行"}));
    expect(dialog.getByText(/仅本次任务/)).toBeVisible();
    expect(dialog.getByText(/验收后.*发布/)).toBeVisible();
    expect(dialog.getByText(/本轮附件.*办公工具.*个人助理/)).toBeVisible();
    if (scenario === "overlap") expect(dialog.getByText(/与其他项目.*重叠.*独立任务目录/)).toBeVisible();
    if (scenario === "separate") expect(dialog.queryByText(/与其他项目.*重叠/)).toBeNull();
    expect(dialog.getByRole("checkbox",{name:/报价.txt/})).not.toBeChecked();
    expect(dialog.getByRole("checkbox",{name:/草稿.txt/})).not.toBeChecked();
    expect(dialog.queryByRole("checkbox",{name:"全文核对任务附件"})).toBeNull();
    fireEvent.click(dialog.getByRole("checkbox",{name:/报价.txt/}));
    const full = dialog.getByRole("checkbox",{name:"全文核对任务附件"});
    expect(full).not.toBeChecked();
    if (scenario === "full") {
      expect(full).toHaveAccessibleDescription(/可见正文.*不含图片和版式/);
      fireEvent.click(dialog.getByText("全文核对"));
      expect(full).toBeChecked();
      fireEvent.click(dialog.getByRole("checkbox",{name:/草稿.txt/}));
      expect(full).not.toBeChecked();
      fireEvent.click(dialog.getByRole("checkbox",{name:/草稿.txt/}));
      fireEvent.click(full);
    }
    return dialog;
  }
  const cancelled = await open();
  fireEvent.click(cancelled.getByRole("button",{name:"取消"}));
  expect(creates).toHaveLength(0);
  expect(start).not.toHaveBeenCalled();
  const dialog = await open();
  const submit = dialog.getByRole("button",{name:"创建并执行"});
  if (scenario === "retracted" || scenario === "changed") {
    if (scenario === "changed") source.files = [{...files[0],id:"replacement"},files[1]];
    else Object.assign(source, { withdrawn:true });
    fireEvent.click(submit);
    expect(await dialog.findByRole("alert")).toHaveTextContent(/来源|群附件/);
    expect(creates).toHaveLength(0);
    expect(start).not.toHaveBeenCalled();
    return;
  }
  fireEvent.click(submit);
  fireEvent.click(submit);
  expect(await dialog.findByRole("alert")).toHaveTextContent("创建回执丢失");
  expect(creates).toHaveLength(1);
  const refs = [{messageId:"source",revision:4,fileId:"f1"}];
  expect(creates[0]).toMatchObject({mode:"single",sources:[{id:"source",revision:4}],
    tasks:[{executor:"echo",assigneeId:"a",inputResources:[],chatFileInputs:refs}]});
  expect(JSON.stringify(creates[0])).not.toMatch(/报价\.txt|草稿\.txt|"f2"|readMode|fullTaskDocuments|read-all/);
  fireEvent.click(submit);
  if (scenario === "missing") {
    await waitFor(() => expect(dialog.getByRole("alert")).toHaveTextContent(/群附件/));
    expect(start).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0][3].fullTaskDocuments).toBe(scenario === "full" ? true : undefined);
    if (scenario === "overlap" || scenario === "separate") {
      expect(start.mock.calls[0][3].options.cwd).toBe(scenario === "overlap" ? null : "/workspace/a");
    }
  }
  expect(creates).toEqual([creates[0],creates[0]]);
  expect(useProjectsStore.getState().projects[0].tasks).toHaveLength(1);
});

it("starts one Echo task from an existing group message", async () => {
 const document = { id:"source-doc", familyId:"family", title:"原始报价.md", version:2, currentDocumentId:"source-doc",
   status:"ready" as const, ftsStatus:"ready" as const, byteSize:20, updatedAt:100 };
 const author = { id:"a", name:"项目负责人", kind:"human" as const };
 const messages = [{ id:"message-1", sequence:1, revision:1, createdAt:100, author, text:"@Echo 复核项目报价",
   attachments:[{ id:document.id, title:document.title, version:document.version }] }];
 const tasks: TeamProjectSnapshot["tasks"] = [];
 const local: ProjectMeta = {...project, cwd:"/workspace", assets:[{id:"copy", name:document.title, kind:"file", path:"/private/result.md",
   fileRevision:"verified-file", originShared:{account:"account", projectId:"shared", documentId:document.id}}]};
 const privateDraftKey = 'project:p:team:["account","shared"]:private';
 useProjectsStore.setState({projects:[local]});
 useSessionsStore.getState().setDraft(privateDraftKey, "保留个人草稿");
 api.caps.mockResolvedValue({version:3, taskIdentity:true, projectConversation:true});
 let attempt = 0;
 api.request.mockImplementation(async (action, _projectId, body) => {
   if (action === "list") return [snapshot];
   if (action === "snapshot") return {...snapshot, tasks:[...tasks], assets:[document]};
   if (action === "conversation") return {messages:[...messages], experts:[]};
   if (action === "sendConversationMessage") {
     const sent = {...messages[0], id:"message-2", sequence:2, text:body.text};
     messages.push(sent);
     return sent;
   }
   if (action === "createTask") {
     if (!tasks.length) tasks.push({...body, id:"shared-task", revision:1, assigneeName:author.name, status:"pending", updatedAt:101});
     if (attempt++ === 0) throw new Error("创建回执丢失");
     return {id:tasks[0].id};
   }
   throw new Error("Unexpected action " + action);
 });
 const download = vi.spyOn(orgClient, "orgDownloadDocument").mockResolvedValue("/private/result.md");
 const start = vi.fn<NonNullable<React.ComponentProps<typeof ProjectDetailView>["onStartTeamWork"]>>()
   .mockImplementation(async (_snapshot, _task, _model, capability) => {
     expect(await capability?.options?.prepareAttachments?.()).toEqual(["/private/result.md"]);
     return "shared-run";
   });
 try {
   render(<ProjectDetailView project={local} models={models} picker={picker} onBack={vi.fn()} onStartTeamWork={start} />);
   expect(screen.queryByRole("textbox", {name:"项目消息"})).toBeNull();
   fireEvent.click(screen.getByRole("button", {name:"项目群"}));
   const input = await screen.findByRole("textbox", {name:"项目消息"});
   fireEvent.change(input, {target:{value:"@Echo 保留群草稿"}});
   expect(screen.queryByRole("button", {name:"交给 Echo 执行"})).toBeNull();
   fireEvent.click(screen.getByRole("button", {name:"操作 项目负责人 的消息"}));
   fireEvent.click(screen.getByRole("menuitem", {name:"交给 Echo 执行"}));
   const dialog = within(await screen.findByRole("dialog", {name:"交给 Echo 执行"}));
   expect(dialog.getByRole("textbox", {name:"需要 Echo 完成什么？"})).toHaveValue("复核项目报价");
   const run = dialog.getByRole("button", {name:"创建并执行"});
   expect(start).not.toHaveBeenCalled();
   fireEvent.click(run);
   expect(await dialog.findByRole("alert")).toHaveTextContent("创建回执丢失");
   fireEvent.click(run);
   await waitFor(() => expect(useProjectsStore.getState().projects[0].tasks[0]?.sessionId).toBe("shared-run"));
   expect(start).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({id:"shared-task"}), "m",
     expect.objectContaining({background:true,localProjectId:"p", options:expect.objectContaining({cwd:"/workspace", expectedPermissionMode:"ask"})}));
   const requests = api.request.mock.calls.filter(([action]) => action === "createTask");
   expect(requests).toHaveLength(2);
   expect(requests[0][2]).toEqual(requests[1][2]);
   expect(requests[0][2]).toMatchObject({sourceMessageId:"message-1", assigneeId:"a"});
   expect(api.request.mock.calls.filter(([action]) => action === "sendConversationMessage")).toHaveLength(0);
   expect(useSessionsStore.getState().drafts[privateDraftKey]).toBe("保留个人草稿");
   expect(await screen.findByRole("button", {name:"任务 · 复核项目报价"})).toBeVisible();
 } finally { download.mockRestore(); }
});
it.each(["项目首页", "任务会话"])("%s的成员与群设置弹窗保留群消息、阅读位置和草稿", async entry => {
  const user = userEvent.setup();
  const members = [
    { userId: "a", username: "owner", displayName: "宋航", role: "admin" as const, status: "active" },
    { userId: "lin", username: "lin", displayName: "林夏", role: "collaborator" as const, status: "active" },
    { userId: "hidden", username: "closed", displayName: "已离开", role: "viewer" as const, status: "disabled" },
  ];
  api.caps.mockResolvedValue({ version: 3, projectConversation: true, projectUnread: true });
  api.request.mockImplementation(async action => {
    if (action === "list") return [snapshot];
    if (action === "snapshot") return { ...snapshot, members };
    if (action === "conversation") return { messages: [{ id: "m", text: "正在讨论", sequence: 1, createdAt: 100,
      author: { id: "lin", name: "林夏", kind: "human" } }], experts: [], lastReadSequence: 0 };
    if (action === "readConversation") return { lastReadSequence: 1, unreadCount: 0 };
    throw new Error("Unexpected action " + action);
  });
  const embedded = entry === "任务会话" ? vi.fn() : undefined;
  render(<ProjectDetailView project={project} onBack={vi.fn()} models={models} picker={picker} onCloseEmbeddedGroup={embedded} />);
  if (!embedded) await user.click(screen.getByRole("button", { name: "项目群" }));
  const input = await screen.findByRole("textbox", { name: "项目消息" });
  await screen.findByText("正在讨论");
  await user.type(input, "我的草稿");
  const history = screen.getByRole("region", { name: "项目消息记录" });
  history.scrollTop = 23;
  const trigger = screen.getByRole("button", { name: "项目成员" });
  await user.click(trigger);
  const membersDialog = screen.getByRole("dialog", { name: "项目成员" });
  expect(within(membersDialog).getByText("2 人")).toBeVisible();
  expect(within(membersDialog).getByText("项目负责人")).toBeVisible();
  expect(within(membersDialog).queryByText("已离开")).toBeNull();
  expect(input).toBeVisible();
  const search = within(membersDialog).getByRole("searchbox", { name: "搜索成员" });
  expect(search).toHaveFocus();
  await user.type(search, "lin");
  expect(within(membersDialog).getByText("林夏")).toBeVisible();
  expect(within(membersDialog).queryByText("宋航")).toBeNull();
  await user.keyboard("{Escape}");
  expect(trigger).toHaveFocus();
  await user.click(screen.getByRole("button", { name: "群设置" }));
  const settings = screen.getByRole("dialog", { name: "群设置" });
  expect(within(settings).getByRole("button", { name: /AI 专家/ })).toBeVisible();
  expect(api.request.mock.calls.some(([action]) => action === "conversationSettings")).toBe(false);
  Object.defineProperty(history, "clientHeight", { value: 200 });
  Object.defineProperty(history, "scrollHeight", { value: 223 });
  fireEvent.scroll(history);
  const read = () => api.request.mock.calls.some(([action]) => action === "readConversation");
  expect(read()).toBe(false);
  await user.click(within(settings).getByRole("button", { name: /项目成员/ }));
  const reopened = screen.getByRole("dialog", { name: "项目成员" });
  await user.click(within(reopened).getByRole("button", { name: /林夏/ }));
  await user.click(screen.getByRole("button", { name: "@林夏" }));
  expect(screen.queryByRole("dialog", { name: "群设置" })).toBeNull();
  expect(screen.getByRole("textbox", { name: "项目消息" })).toBe(input);
  expect(input).toHaveValue("我的草稿 @林夏 ");
  expect(input).toHaveFocus();
  expect(history.scrollTop).toBe(23);
  fireEvent.scroll(history);
  await waitFor(() => expect(read()).toBe(true));
  if (embedded) expect(embedded).not.toHaveBeenCalled();
});

it("从成员详情直接分配任务，取消后可再次分配并返回该成员", async () => {
  const member = { userId: "lin", username: "lin", displayName: "林夏", role: "collaborator" as const, status: "active" };
  const tasks: TeamProjectSnapshot["tasks"] = [];
  api.caps.mockResolvedValue({ version: 3, taskIdentity: true, projectConversation: true });
  api.request.mockImplementation(async (action, _id, body) => {
    if (action === "list") return [snapshot];
    if (action === "snapshot") return { ...snapshot, members: [member], tasks: [...tasks] };
    if (action === "conversation") return { messages: [], experts: [] };
    if (action === "createTask") {
      tasks.push({ ...body, id: "assigned", revision: 1, status: "pending", assigneeName: member.displayName, updatedAt: 101 });
      return { id: "assigned" };
    }
    throw new Error("Unexpected action " + action);
  });
  render(<ProjectDetailView project={project} onBack={vi.fn()} models={models} picker={picker} />);
  fireEvent.click(screen.getByRole("button", { name: "项目群" }));
  await screen.findByRole("textbox", { name: "项目消息" });
  fireEvent.click(screen.getByRole("button", { name: "项目成员" }));
  fireEvent.click(await screen.findByRole("button", { name: /林夏/ }));
  const assign = () => fireEvent.click(screen.getByRole("button", { name: "分配任务" }));
  assign();
  fireEvent.click(within(screen.getByRole("dialog", { name: "新建任务" })).getByRole("button", { name: "取消" }));
  expect(tasks).toHaveLength(0);
  assign();
  const form = within(screen.getByRole("dialog", { name: "新建任务" }));
  expect(form.getByRole("combobox", { name: "负责人" })).toHaveValue("lin");
  fireEvent.change(form.getByRole("textbox", { name: "任务名称" }), { target: { value: "整理评审材料" } });
  fireEvent.click(form.getByRole("button", { name: "创建任务" }));
  expect(await screen.findByRole("region", { name: "任务：整理评审材料" })).toBeVisible();
  expect(tasks).toMatchObject([{ title: "整理评审材料", assigneeId: "lin" }]);
  fireEvent.click(screen.getByRole("button", { name: "返回上一级" }));
  expect(screen.getByRole("button", { name: "分配任务" })).toBeVisible();
});

it("can restore and continue the exact history from private task details",async()=>{
 const p={...project,conversations:[{sessionId:"old",title:"历史讨论",createdAt:"2026-01-01",archived:true}]};useProjectsStore.setState({projects:[p]});
 const restore=vi.fn().mockResolvedValue(undefined),open=vi.fn();render(<ProjectTasks mode="detail" selectedTaskId="session:old" project={p} account="account" sharedId="shared" workspace={workspace()} models={models} onOpenSession={open} onArchiveSession={restore}/>);
 fireEvent.click(screen.getByRole("button",{name:"恢复并继续任务"}));
 await waitFor(()=>expect(restore).toHaveBeenCalledWith("old",false));expect(open).toHaveBeenCalledWith("old");expect(p.conversations[0].sessionId).toBe("old");
});

it("checks pending interactions in the project detail after a pause fails", async () => {
 const sessionId = "running-project-task";
 const p = {...project, conversations:[{sessionId,title:"运行中的任务",createdAt:"2026-01-01"}]};
 useSessionsStore.getState().upsert({sessionId,title:"运行中的任务",cwd:"/workspace",status:"working"});
 useSessionStore.getState().startStreaming(sessionId, "running-prompt");
 vi.mocked(agentCancel).mockRejectedValueOnce(new Error("暂停回执丢失"));
 let respond!: (value: Awaited<ReturnType<typeof agentListPendingInteractions>>) => void;
 vi.mocked(agentListPendingInteractions).mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
 render(<ProjectTasks mode="detail" selectedTaskId="session:running-project-task" project={p} account="account" workspace={workspace()} models={models} />);
 const task = within(screen.getByRole("region", {name:"任务：运行中的任务"}));
 fireEvent.click(task.getByRole("button", {name:"暂停任务"}));
 expect(await task.findByText("正在检查待处理事项…")).toBeInTheDocument();
 await act(async () => respond({permissions:[],questions:[],planApprovals:[],folderTrustRequests:[]}));
 expect(task.queryByText("正在检查待处理事项…")).toBeNull();
 expect(useSessionsStore.getState().independent.find(item => item.sessionId === sessionId)?.status).toBe("working");
});
it("does not turn a linked task into an editable private copy when the server is unavailable",()=>{
 const p={...project,tasks:[{id:"t",title:"共享任务",source:"manual",scope:"personal" as const,status:"pending" as const,sharedTasks:{account:{projectId:"shared",taskId:"r"}}}]};
 render(<ProjectTasks mode="detail" selectedTaskId="t" project={p} account="account" sharedId="shared" workspace={{...workspace(),snapshot:null,error:"网络中断"}} models={models}/>);
 expect(screen.getByRole("region",{name:"任务：共享任务"})).toBeVisible();
 expect(screen.queryByRole("button",{name:"编辑任务"})).toBeNull();expect(screen.queryByRole("combobox",{name:"任务状态"})).toBeNull();
});
it("keeps an archived private source reachable after its task is shared, even for a project viewer",async()=>{
 const p:ProjectMeta={...project,tasks:[{id:"t",title:"已发布的任务",source:"manual",scope:"personal",status:"pending",sessionId:"private-source",sessionArchived:true,sharedTasks:{account:{projectId:"shared",taskId:"r"}}}],conversations:[{sessionId:"private-source",title:"原私人讨论",createdAt:project.createdAt,archived:true}]};
 useProjectsStore.setState({projects:[p]});const ws=workspace();ws.snapshot={...snapshot,role:"viewer",tasks:[{id:"r",title:"已发布的任务",description:"",acceptance:"",status:"pending",revision:1,assigneeId:null,assigneeName:null,updatedAt:100}]};
 const restore=vi.fn().mockResolvedValue(undefined),open=vi.fn(),start=vi.fn();
 render(<ProjectTasks mode="detail" selectedTaskId="t" project={p} account="account" sharedId="shared" workspace={ws} models={models} onOpenSession={open} onArchiveSession={restore} onStartTeamWork={start}/>);
 fireEvent.click(screen.getByRole("button",{name:"恢复并打开本机原会话"}));
 await waitFor(()=>expect(open).toHaveBeenCalledWith("private-source"));expect(restore).toHaveBeenCalledWith("private-source",false);expect(start).not.toHaveBeenCalled();
});
it("does not describe a native-bound shared execution as a former private conversation",()=>{
 const p:ProjectMeta={...project,tasks:[{id:"t",title:"共享执行",source:"manual",scope:"personal",status:"pending",sessionId:"shared-session",sharedTasks:{account:{projectId:"shared",taskId:"r"}}}]};
 const ws=workspace();ws.snapshot={...snapshot,tasks:[{id:"r",title:"共享执行",description:"",acceptance:"",status:"pending",revision:1,assigneeId:null,assigneeName:null,updatedAt:100}],runs:[{id:"run",taskId:"r",actorId:"a",sessionId:"shared-session",status:"completed",summary:"报告",modelId:"m",expertName:null,expertVersion:null,updatedAt:100}]};
 render(<ProjectTasks mode="detail" selectedTaskId="t" project={p} account="account" sharedId="shared" workspace={ws} models={models} onOpenSession={vi.fn()} onOpenTeamExecution={vi.fn()}/>);
 expect(screen.queryByRole("button",{name:"打开本机原会话"})).toBeNull();expect(screen.getByRole("button",{name:"打开并继续任务"})).toBeInTheDocument();
});
it.each([true,false])("任务详情可回到所选附件，停用后仅保留历史 %s",async enabled=>{
 const ws=workspace(), open=vi.fn(), launch=vi.fn().mockResolvedValue("session");
 ws.snapshot={...snapshot,executionLeases:true,reviewDocuments:true,projectTaskChatFiles:enabled,tasks:[{
   id:"r",title:"生成报告",description:"",acceptance:"",status:"pending",revision:1,assigneeId:"a",assigneeName:"本人",
   updatedAt:100,executor:"echo",assignmentId:"batch",chatFileInputs:[
     {fileId:"file",messageId:"source",revision:3,name:"报价.txt",size:15,mime:"text/plain"}],
 }]};
 render(<ProjectTasks mode="detail" selectedTaskId="shared:r" project={project} account="account" sharedId="shared"
   workspace={ws} models={models} defaultModelId="m" onOpenSourceMessage={open} onStartTeamWork={launch} executionGrant={()=>"授权入口"}/>);
 fireEvent.click(screen.getByRole("button",{name:/报价.txt/}));
 expect(open).toHaveBeenCalledWith("source",true);
 expect(launch).not.toHaveBeenCalled();
 if(enabled) {
   expect(screen.getByRole("button",{name:"开始执行"})).toBeEnabled();
   expect(screen.getByText("授权入口")).toBeVisible();
   const full = screen.getByRole("checkbox",{name:"全文核对任务附件"});
   expect(full).not.toBeChecked();
   fireEvent.click(full);
   fireEvent.click(screen.getByRole("button",{name:"开始执行"}));
   await waitFor(() => expect(launch).toHaveBeenCalledExactlyOnceWith(ws.snapshot, ws.snapshot?.tasks[0], "m", {fullTaskDocuments:true}));
   expect(full).not.toBeChecked();
 } else {
   expect(screen.queryByRole("checkbox",{name:"全文核对任务附件"})).toBeNull();
   expect(screen.getByText(/任务群附件已停用/)).toBeVisible();
   expect(screen.queryByRole("button",{name:"开始执行"})).toBeNull();
   expect(screen.queryByText("授权入口")).toBeNull();
 }
});
it("opens a restored organization session only from its authorized execution", async () => {
 const originShared = { account: "account", projectId: "shared", taskId: "r" };
 const p = { ...project, conversations: [{ title: "还原执行", sessionId: "restored", createdAt: "2026-01-01", originShared }] };
 const ws = workspace();
 const run = { id: "run", taskId: "r", actorId: "a", sessionId: "original", status: "completed" as const, summary: "", modelId: "m", expertName: null, expertVersion: null, updatedAt: 100 };
 ws.snapshot = { ...snapshot, tasks: [{ id: "r", title: "共享执行", description: "", acceptance: "", status: "pending", revision: 1, assigneeId: null, assigneeName: null, updatedAt: 100 }], runs: [run] };
 const open = vi.fn(), resume = vi.fn().mockResolvedValue(undefined);
 render(<ProjectTasks mode="detail" selectedTaskId="shared:r" project={p} account="account" sharedId="shared" workspace={ws} models={models} onOpenSession={open} onOpenTeamExecution={resume}/>);
 expect(screen.queryByRole("button",{name:/打开本机原会话/})).toBeNull();
 fireEvent.click(screen.getByRole("button",{name:"打开并继续任务"}));
 await waitFor(() => expect(resume).toHaveBeenCalledWith(ws.snapshot, run));
 expect(open).not.toHaveBeenCalled();
});
it("offers read-only project Q&A from the actual unified workspace without starting a task",async()=>{
 api.request.mockImplementation(async(action:string)=>action==="ask"?{answer:"任务待验收",projectRevision:1,updatedAt:100,verification:"supported",insufficient:false,gaps:[],citations:[]}:{...snapshot,role:"viewer"});
 const start=vi.fn();render(<ProjectDetailView project={project} onBack={vi.fn()} models={[]} picker={picker} onStartTeamWork={start}/>);
 fireEvent.click(screen.getByRole("button",{name:"项目更多操作"}));
 const ask=await screen.findByRole("menuitem",{name:"问项目"});
 await waitFor(()=>expect(ask).toBeEnabled());
 fireEvent.click(ask);
 const dialog=screen.getByRole("dialog",{name:"问项目"});fireEvent.change(within(dialog).getByRole("textbox",{name:"项目问题"}),{target:{value:"进展如何？"}});
 await waitFor(()=>expect(within(dialog).getByRole("button",{name:"查询项目"})).toBeEnabled());fireEvent.click(within(dialog).getByRole("button",{name:"查询项目"}));
 expect(await screen.findByLabelText("项目问答结果")).toHaveTextContent("任务待验收");expect(start).not.toHaveBeenCalled();expect(api.request.mock.calls.some(([action])=>action==="createTask")).toBe(false);
});
it("creates one shared task from the composer and forwards file grants, directory and permission options",async()=>{
 let state=structuredClone(snapshot);api.request.mockImplementation(async(action:string,_id:string,body:any)=>{
  if(action==="createTask") {state.tasks=[{id:"remote",title:body.title,description:body.description,acceptance:"",status:"pending",revision:1,assigneeId:null,assigneeName:null,updatedAt:100}];return {id:"remote"};}
  return structuredClone(state);
 });
 const start=vi.fn().mockResolvedValue("run-session");render(<ProjectDetailView project={project} onBack={vi.fn()} models={models} picker={picker} onStartTeamWork={start}/>);
 await openTeamDraft();
 const input=screen.getByRole("textbox",{name:"输入问题或任务"});fireEvent.change(input,{target:{value:"生成交付报告"}});
 const send=screen.getByRole("button",{name:"发送"});await waitFor(()=>expect(send).toBeEnabled());fireEvent.click(send);
 await waitFor(()=>expect(start).toHaveBeenCalledOnce());
 expect(start.mock.calls[0][3]).toMatchObject({localProjectId:"p",options:{cwd:null,expectedPermissionMode:"ask",sourceTab:"task"}});
 expect(await start.mock.calls[0][3].options.prepareAttachments()).toEqual([]);
 await waitFor(()=>expect(useProjectsStore.getState().projects[0].tasks).toMatchObject([{title:"生成交付报告",sessionId:"run-session",sharedTasks:{account:{projectId:"shared",taskId:"remote"}}}]));
 expect(api.request.mock.calls.filter(([a])=>a==="createTask")).toHaveLength(1);expect(input).toHaveValue("");
});
it("retains the draft and retries the same shared task identity after a lost create response",async()=>{
 let attempts=0,state=structuredClone(snapshot);api.request.mockImplementation(async(action:string,_id:string,body:any)=>{
  if(action==="createTask") {if(attempts++===0) throw new Error("响应丢失");state.tasks=[{id:"remote",title:body.title,description:body.description,acceptance:"",status:"pending",revision:1,assigneeId:null,assigneeName:null,updatedAt:100}];return {id:"remote"};}
  return structuredClone(state);
 });
 render(<ProjectDetailView project={project} onBack={vi.fn()} models={models} picker={picker} onStartTeamWork={vi.fn().mockResolvedValue("session")}/>);
 await openTeamDraft();
 const input=screen.getByRole("textbox",{name:"输入问题或任务"});fireEvent.change(input,{target:{value:"保留同一任务"}});const send=screen.getByRole("button",{name:"发送"});await waitFor(()=>expect(send).toBeEnabled());fireEvent.click(send);
 await screen.findByText(/响应丢失/);expect(input).toHaveValue("保留同一任务");expect(useProjectsStore.getState().projects[0].tasks).toHaveLength(1);
 await waitFor(()=>expect(send).toBeEnabled());fireEvent.click(send);await waitFor(()=>expect(input).toHaveValue(""));
 const calls=api.request.mock.calls.filter(([a])=>a==="createTask");expect(calls).toHaveLength(2);expect(calls[0][2].clientRequestId).toBe(calls[1][2].clientRequestId);expect(useProjectsStore.getState().projects[0].tasks).toHaveLength(1);
});
it("allocates a missing working directory and preserves legacy instructions, unavailable capabilities and member notes",async()=>{
 const p=structuredClone(project),close=vi.fn(),ws=workspace();render(<ProjectSettingsDialog project={p} sharedId="shared" workspace={ws} picker={picker} onClose={close}/>);
 fireEvent.change(screen.getByRole("textbox",{name:"共享项目目标"}),{target:{value:"新的共享目标"}});
 expect(useProjectsStore.getState().projects[0].instructions).toBe("原指令");fireEvent.click(screen.getByRole("button",{name:"保存设置"}));await waitFor(()=>expect(close).toHaveBeenCalledOnce());
 expect(ws.mutate).toHaveBeenCalledWith("update",{name:project.name,goal:"新的共享目标",expectedRevision:1});
 expect(projectsPrepareWorkspace).toHaveBeenCalledExactlyOnceWith(project.id);
 expect(useProjectsStore.getState().projects[0]).toMatchObject({cwd:`/workspace/Projects/${project.id}`,instructions:"原指令",skills:project.skills,members:project.members});
});
it("retries local settings persistence after the shared settings were already saved", async () => {
  const close = vi.fn();
  const ws = workspace();
  const save = vi.mocked(projectsSave);
  save.mockRejectedValue(new Error("本机项目暂时无法保存"));
  try {
    render(<ProjectSettingsDialog project={project} sharedId="shared" workspace={ws} picker={picker} onClose={close} />);
    const goal = screen.getByRole("textbox", { name: "共享项目目标" });
    fireEvent.change(goal, { target: { value: "新的共享目标" } });
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("共享设置已保存，本机设置尚未保存。");
    expect(alert).toHaveTextContent("本机项目暂时无法保存");
    expect(goal).toHaveValue("新的共享目标");
    expect(ws.mutate).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    const confirmation = await screen.findByRole("alertdialog", { name: "关闭项目设置？" });
    expect(confirmation).toHaveTextContent("共享设置已保存。本机保存失败");
    fireEvent.click(within(confirmation).getByRole("button", { name: "继续编辑" }));

    save.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole("button", { name: "重试本机保存" }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(ws.mutate).toHaveBeenCalledTimes(1);
    expect(projectsPrepareWorkspace).toHaveBeenCalledExactlyOnceWith(project.id);
    expect(useProjectsStore.getState().projects[0].activity?.filter(entry => entry.kind === "settings")).toHaveLength(1);
  } finally {
    save.mockResolvedValue(undefined);
  }
});
it("discards a cancelled settings draft without changing the project",async()=>{
 render(<ProjectSettingsDialog project={project} workspace={workspace()} picker={picker} onClose={vi.fn()}/>);
 fireEvent.change(screen.getByRole("textbox",{name:/^项目指令/}),{target:{value:"不保存"}});fireEvent.click(screen.getByRole("button",{name:"取消"}));
 const confirmation=await screen.findByRole("alertdialog",{name:"舍弃未保存的修改？"});await act(async()=>fireEvent.click(within(confirmation).getByRole("button",{name:"舍弃"})));
 expect(useProjectsStore.getState().projects[0].instructions).toBe("原指令");
});
it("reuses a saved draft task after reopening the project instead of publishing a duplicate",async()=>{
 const p={...project,tasks:[{id:"pending",title:"待恢复",description:"恢复同一草稿",source:"project-draft",scope:"personal" as const,status:"pending" as const,modelId:"m",sharedTasks:{account:{projectId:"shared",requestId:"00000000-0000-4000-8000-000000000003"}}}]};useProjectsStore.setState({projects:[p]});useSessionsStore.getState().setDraft("project:p","私人草稿");useSessionsStore.getState().setDraft('project:p:team:["account","shared"]',"恢复同一草稿");
 let state=structuredClone(snapshot);api.request.mockImplementation(async(action:string,_id:string,body:any)=>{
  if(action==="createTask") {state.tasks=[{id:"remote",title:body.title,description:body.description,acceptance:"",status:"pending",revision:1,assigneeId:null,assigneeName:null,updatedAt:100}];return {id:"remote"};}return structuredClone(state);
 });
 render(<ProjectDetailView project={p} onBack={vi.fn()} models={models} picker={picker} onStartTeamWork={vi.fn().mockResolvedValue("session")}/>);
 await openTeamDraft();
 const send=screen.getByRole("button",{name:"发送"});await waitFor(()=>expect(send).toBeEnabled());fireEvent.click(send);await waitFor(()=>expect(useProjectsStore.getState().projects[0].tasks[0].sessionId).toBe("session"));
 expect(useProjectsStore.getState().projects[0].tasks).toHaveLength(1);expect(api.request.mock.calls.find(([a])=>a==="createTask")?.[2].clientRequestId).toBe(p.tasks[0].sharedTasks.account.requestId);
});

it("shares an existing local output only after confirmation and restores its exact file grant",async()=>{
 const p={...project,assets:[{id:"out",name:"交付.md",kind:"file" as const,path:"/private/result.md",purpose:"output" as const,sourceSessionId:"source"}]};
 useProjectsStore.setState({projects:[p]});api.upload.mockResolvedValue({docId:"doc",familyId:"family"});
 const ws=workspace();render(<ProjectMaterials project={p} account="account" sharedId="shared" workspace={ws} selectedAssetIds={[]} onUseAsset={vi.fn()}/>);
 fireEvent.click(screen.getByRole("tab",{name:/任务成果/}));
 fireEvent.click(screen.getByRole("button",{name:"交付.md 更多操作"}));
 fireEvent.click(await screen.findByRole("menuitem",{name:"共享到项目"}));
 expect(api.upload).not.toHaveBeenCalled();
 fireEvent.click(within(screen.getByRole("dialog",{name:"共享「交付.md」到项目？"})).getByRole("button",{name:"共享文件"}));
 await waitFor(()=>expect(ws.refresh).toHaveBeenCalled());
 expect(projectAssetsUse).toHaveBeenCalledWith("p",["/private/result.md"],"share");
 expect(api.upload).toHaveBeenCalledWith("shared","/private/result.md",undefined,expect.objectContaining({expectedGeneration:1}));
 expect(useProjectsStore.getState().projects[0].assets[0].sharedAssets?.account).toEqual({projectId:"shared",documentId:"doc",familyId:"family"});
});


it("organization switch while choosing a file aborts sharing from the current materials view", async () => {
  let finishPicking!: (paths: string[]) => void;
  vi.mocked(filesystemPickFiles).mockReturnValueOnce(new Promise(resolve => { finishPicking = resolve; }));
  render(<ProjectMaterials project={project} account="account" sharedId="shared"
    workspace={workspace()} selectedAssetIds={[]} onUseAsset={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "添加资料" }));
  act(() => useOrgSessionStore.setState(state => ({boundaryRevision:state.boundaryRevision+1})));
  await act(async () => finishPicking(["/private/previous-account.md"]));
  expect(await screen.findByRole("alert")).toHaveTextContent(/账号|组织/);
  expect(projectAssetsUse).not.toHaveBeenCalled();
  expect(api.upload).not.toHaveBeenCalled();
});

it("keeps private and published drafts separate, including when reopening a legacy team draft", async () => {
  const legacy = 'project:p:team:["account","shared"]';
  useSessionsStore.getState().setDraft(legacy, "待发布的团队任务");
  const start = vi.fn().mockResolvedValue("private-session");
  const publish = vi.fn();
  render(<ProjectDetailView project={project} onBack={vi.fn()} models={models} picker={picker}
    onStartConversation={start} onStartTeamWork={publish} />);
  const input = () => screen.getByRole("textbox", { name: "输入问题或任务" });
  expect(input()).toHaveValue("");
  fireEvent.change(input(), { target: { value: "检查我本地的草稿" } });
  await openTeamDraft();
  expect(input()).toHaveValue("待发布的团队任务");
  fireEvent.click(screen.getByRole("button", { name: "返回个人任务" }));
  expect(input()).toHaveValue("检查我本地的草稿");
  const send = screen.getByRole("button", { name: "发送" });
  await waitFor(() => expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(start.mock.calls[0][3]).toMatchObject({ teamContext: { account: "account", projectId: "shared" } });
  expect(publish).not.toHaveBeenCalled();
  expect(api.request.mock.calls.some(([action]) => action === "createTask")).toBe(false);
  expect(useSessionsStore.getState().drafts[legacy]).toBe("待发布的团队任务");
});

it("keeps decided text out of the draft and pins just the selected project revision", async () => {
  const personal = { ...project, sharedProjects: undefined };
  useProjectsStore.setState({ projects: [personal] });
  const start = vi.fn().mockResolvedValue("session");
  render(<ProjectDetailView project={personal} onBack={vi.fn()} models={models} picker={picker} onStartConversation={start} />);
  const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
  expect(screen.queryByText("项目决定与经验")).toBeNull();
  await click("项目更多操作");
  fireEvent.click(screen.getByRole("menuitem", { name: "项目设置" }));
  fireEvent.click(screen.getByText("高级选项"));
  await click("管理项目决定");
  await click("记录决定");
  fireEvent.change(await screen.findByRole("textbox", {name: "决定内容"}), {target: {value:"单次请求上限为一千条"}});
  fireEvent.change(screen.getByRole("textbox", {name: "适用范围"}), {target: {value: "批量查询"}});
  await click("确认采用");
  await click("用于新任务");
  const [decision] = useProjectsStore.getState().projects[0].decisions!;
  expect(decision.content).toBe("[范围:批量查询] [决定] 单次请求上限为一千条");
  const input = screen.getByRole("textbox", { name:"输入问题或任务" });
  expect(input).toHaveValue("");
  expect(screen.getByText(/引用决定 · 单次请求/)).toBeVisible();
  fireEvent.change(input, {target: {value:"写边界测试"}});
  const send = screen.getByRole("button", { name: "发送" });
  await waitFor(() => expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(start.mock.calls[0][1]).toBe("写边界测试");
  expect(start.mock.calls[0][3].decisionRef).toEqual({ id: decision.id, revision: decision.updatedAt });
  await waitFor(() => expect(screen.queryByText(/引用决定 · 单次请求/)).toBeNull());
});

it("only alerts the owner of an existing session once its execution version has changed", async () => {
  const originShared = { account: "account", projectId: "shared" };
  const memory = { ...originShared, decisions: [{ id: "rule", revision: 1 }] };
  const previous = { ...project, conversations: [{
    sessionId: "old", title: "原任务", createdAt: project.createdAt, executionMemory: memory, originShared,
  }] };
  api.request.mockResolvedValue({ ...snapshot, decisions: [{ id: "rule", revision: 2, content: "新版约定", status: "active" }] });
  const onNew = vi.fn();
  const notice = (account: string) => <ProjectSessionNotice project={previous} account={account} sessionId="old" onNew={onNew} />;
  const { rerender } = render(notice("another"));
  expect(api.request).not.toHaveBeenCalled();
  expect(screen.queryByRole("status")).toBeNull();
  rerender(notice("account"));
  fireEvent.click(await screen.findByRole("button", { name: "按新要求开始会话" }));
  expect(onNew).toHaveBeenCalledOnce();
  expect(memory.decisions[0].revision).toBe(1);
  rerender(notice("another"));
  expect(screen.queryByRole("status")).toBeNull();
});

it("shares only an explicitly approved output and hides artifacts from another account", async () => {
  const originShared = { account: "account", projectId: "shared" };
  const output: TaskArtifact = { id: "out", sessionId: "s", sessionTitle: "私人草稿", cwd: "/private", path: "result.md",
    kind: "edit", title: "Write result", toolCallId: "write", status: "completed", verifiedOutput: true, updatedAt: 1 };
  const p = { ...project, conversations: [{ sessionId: "s", title: output.sessionTitle, createdAt: project.createdAt, originShared }] };
  useProjectsStore.setState({ projects: [p] });
  const ws = workspace();
  const show = (account: string) => <ProjectMaterials project={p} account={account} sharedId="shared" workspace={ws}
    selectedAssetIds={[]} outputs={[output]} />;
  const view = render(show("other"));
  fireEvent.click(screen.getByRole("tab",{name:/任务成果/}));
  expect(screen.queryByText("result.md")).toBeNull();
  view.rerender(show("account"));
  expect(screen.getByText("result.md")).toBeVisible();
  expect(screen.queryByRole("button", { name: "共享成果" })).toBeNull();
  const personal = {...output, sessionId:"personal"};
  view.rerender(<ProjectMaterials project={p} account="account" sharedId="shared" workspace={ws}
    selectedAssetIds={[]} outputs={[personal]} />);
  const copy = vi.spyOn(projectFiles, "importProjectOutput").mockImplementationOnce(async () => {
    const store = useProjectsStore.getState();
    store.addAssets("p", [{ name:"result.md", path: "/private/result.md", kind: "file", originShared }]);
    return useProjectsStore.getState().projects[0].assets[0];
  });
  try {
    api.upload.mockResolvedValue({ docId: "doc" });
    fireEvent.click(screen.getByRole("button", { name: "共享成果" }));
    expect(copy).not.toHaveBeenCalled();
    expect(api.upload).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "确认共享" }));
    await waitFor(() => expect(api.upload).toHaveBeenCalledOnce());
    expect(JSON.stringify(api.upload.mock.calls)).not.toContain(output.sessionTitle);
    expect(ws.mutate).not.toHaveBeenCalled();
    expect(await screen.findByText("已共享成果，任务验收状态未改变。")).toBeVisible();
  } finally { copy.mockRestore(); }
});

it.each(["none","png","pdf","both","forbidden","disabled","invalid"])("只为 Echo 直接引用的本人材料授权，保留摘要和任务要求 %s",async scenario=>{
  const caps = {version:7, projectConversation:true,projectChatFiles:true, taskIdentity:true, assignmentBatches:true,
    executionLeases:true, projectTaskChatFiles:true,projectTaskReplyFiles:scenario!=="disabled"};
  api.caps.mockResolvedValue(caps);
  const files = [{id:"png",name:"图.png",mime:"image/png",size:22},{id:"pdf",name:"表.pdf",mime:"application/pdf",size:25}];
  const original = {id:"original",sequence:1,revision:3,text:"请看",createdAt:1,author:{kind:"human",id:scenario==="forbidden"?"b":"a",name:"用户"},files};
  const summary = {id:"summary",sequence:2,revision:1,text:"出席 468 人。",replyTo:"original",createdAt:2,author:{id:"echo",name:"Echo",kind:"echo"}};
  api.request.mockImplementation(async (action)=>{
    if(action==="list") return [snapshot];
    if(action==="snapshot") return {...snapshot,...caps};
    if(action==="conversation") return {messages:[original,summary],experts:[]};
    if(action==="createAssignments") throw new Error("测试回执");
    throw new Error(action);
  });
  const start=vi.fn();
  render(<ProjectDetailView project={project} models={models} picker={picker} onBack={vi.fn()} onStartTeamWork={start}/>);
  fireEvent.click(screen.getByRole("button",{name:"项目群"}));
  fireEvent.click(await screen.findByRole("button",{name:"操作 Echo 的消息"}));
  fireEvent.click(screen.getByRole("menuitem",{name:"交给 Echo 执行"}));
  const dialog=within(await screen.findByRole("dialog",{name:"交给 Echo 执行"}));
  expect(dialog.getByText(summary.text)).toBeVisible();
  if (scenario==="forbidden"||scenario==="disabled") {
    expect(dialog.queryByRole("checkbox",{name:"表.pdf"})).toBeNull();
    fireEvent.click(dialog.getByRole("button",{name:"取消"}));
    expect(useProjectsStore.getState().projects[0].tasks).toHaveLength(0);
    return;
  }
  const selected=files.filter(f=>scenario==="both"||scenario===f.id);
  for (const file of files) {
    const box=dialog.getByRole("checkbox",{name:file.name});
    expect(box).not.toBeChecked();
    if (selected.includes(file)) fireEvent.click(box);
  }
  if(scenario==="invalid") api.preflight.mockRejectedValueOnce(new Error("目录冲突"));
  fireEvent.change(dialog.getByRole("textbox",{name:"需要 Echo 完成什么？"}),{target:{value:"整理复盘"}});
  fireEvent.change(dialog.getByRole("textbox",{name:"预期成果"}),{target:{value:"复盘.docx"}});
  fireEvent.click(dialog.getByRole("button",{name:"创建并执行"}));
  expect(await dialog.findByRole("alert")).toHaveTextContent(scenario==="invalid"?"目录冲突":"测试回执");
  const request=api.request.mock.calls.find(c=>c[0]==="createAssignments");
  if(scenario==="invalid") {
    expect(request).toBeUndefined();
    expect(useProjectsStore.getState().projects[0].tasks).toHaveLength(0);
    expect(dialog.getByRole("textbox",{name:"预期成果"})).toHaveValue("复盘.docx");
  } else {
    expect(request?.[2]).toMatchObject({sources:[{id:"summary",revision:1}], tasks:[{sourceMessageIds:["summary"],description:"整理复盘",expectedOutputs:"复盘.docx"}]});
    expect(request?.[2].tasks[0].chatFileInputs??[]).toEqual(selected.map(f=>({fileId:f.id,revision:3,messageId:"original"})));
  }
  expect(start).not.toHaveBeenCalled();
});
