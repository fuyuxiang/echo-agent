import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { useProjectsStore } from "@/stores/projects-store";
import { handleProduct, type ProductTicket } from "../assistant-products";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: vi.fn() }));
const receipt = (args: ProductTicket["request"], extra: Partial<ProductTicket> = {}) =>
  handleProduct({ id: "request", generation: 7, request: args, ...extra });
const shared = { team: true, project: { id: "p", name: "周报" } };
const snapshot = {
  id: "p", name: "周报", goal: "进展", revision: 3, role: "admin", ownerId: "owner", reviewDocuments:true,
  members: [{userId: "me", displayName: "小林", status: "active", role: "admin"}], decisions: [], assets: [],
  tasks: [{id:"t", title:"月报", status:"accepted", revision:2, delivery:{id:"d", title:"报告.pptx", version:3, status:"accepted"}}],
};
let current = structuredClone(snapshot);
const calls = () => vi.mocked(invoke).mock.calls.map(([command, args]) => [command, (args as {action?:string})?.action]);
beforeEach(() => {
  vi.clearAllMocks();
  useOrgSessionStore.setState({session: {loggedIn: true, accountGeneration: 7, accountId: "demo", user:{id:"me",username:"me",displayName:"小林",role:"member",clearance:0}}});
  useProjectsStore.setState({ projects: [], persisting:false, persistError:null });
  current = structuredClone(snapshot);
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === "org_project_request") {
      const body = args as {action:string};
      if (body.action === "snapshot") return structuredClone(current);
      if (body.action === "publishDelivery") {
        current.tasks[0].delivery.status = "published";
        return {id:"t"};
      }
      throw new Error(body.action);
    }
    if (cmd === "assistant_product_authorize" || cmd === "projects_save") return;
    throw new Error(String(cmd));
  });
});

it("团队发布绑定已验收文件、版本、目标、权限与确认号，回读发布结果", async () => {
  const input = {operation:"publishDelivery", projectId:"p", target:"t", resourceId:"d"} as const;
  const { preview } = await receipt(input, shared);
  expect(preview?.detail).toMatch(/报告.pptx.*V3/);
  expect(preview?.detail).toContain("全部项目成员");
  expect(calls()).not.toContainEqual(["org_project_request","publishDelivery"]);
  current.tasks[0].delivery.version++;
  await expect(receipt(input, { ...shared, approved: preview })).rejects.toThrow(/变化/);
  current.tasks[0].delivery.version--;
  current.role = "viewer";
  await expect(receipt(input, { ...shared, approved: preview })).rejects.toThrow();
  current.role = "admin";
  await expect(receipt(input, { ...shared, approved: preview, generation: 9 })).rejects.toThrow();
  expect(calls()).not.toContainEqual(["org_project_request","publishDelivery"]);
  const applied = await receipt(input, { ...shared, approved: preview });
  expect(applied.result).toMatchObject({status:"published", id:"d"});
  expect(calls()).toContainEqual(["assistant_product_authorize",undefined]);
  expect(calls().filter(([, name]) => name === "publishDelivery")).toHaveLength(1);
});

it("个人项目写入仅在授权后使用真实项目存储，并防止 stale ID 与目录注入", async () => {
  const args = {operation:"createProject", name:"私人计划"} as const;
  const {preview} = await receipt(args);
  expect(useProjectsStore.getState().projects).toHaveLength(0);
  const {result} = await receipt(args, {approved:preview});
  expect(result).toMatchObject({name:"私人计划", id:expect.any(String)});
  const item = useProjectsStore.getState().projects[0];
  const rename = {operation:"renameProject", projectId:item.id, name:"新项目"} as const;
  const old = await receipt(rename, {project:item});
  useProjectsStore.setState({projects:[{...item,name:"有人已改动"}]});
  await expect(receipt(rename,{project:item, approved:old.preview})).rejects.toThrow();
  await expect(receipt({operation:"invoke", name:"agent_delete_session"} as never)).rejects.toThrow();
});

it("个人待办与决定返回各自的持久化编号，状态变更核对同一条记录",async()=>{
  const create={operation:"createProject",name:"项目"} as const;
  await receipt(create,{approved:(await receipt(create)).preview});
  const {id,name}=useProjectsStore.getState().projects[0];
  const project={id,name};
  const apply=async(request:ProductTicket["request"])=>{
    const {preview}=await receipt(request,{project});
    return (await receipt(request,{project,approved:preview})).result;
  };
  const task=await apply({operation:"projectTask",projectId:id,name:"测试"});
  const target=useProjectsStore.getState().projects[0].tasks[0].id;
  expect(task).toMatchObject({id:target,status:"pending"});
  expect(await apply({operation:"taskStatus",projectId:id,target,value:"completed"})).toMatchObject({id:target,status:"completed"});
  const decision=await apply({operation:"projectDecision",projectId:id,text:"通过"});
  expect(decision).toMatchObject({id:useProjectsStore.getState().projects[0].decisions?.[0].id,status:"active"});
});

it("接手后负责人变成别人时不冒充已接手，只提交本人当前版本的团队文档",async()=>{
  const task={id:"t",title:"进度",revision:1,status:"pending",assigneeId:"",delivery:undefined as undefined | {id:string;status:string;version:number;documentId:string;title:string}};
  const asset={id:"file",title:"月报",version:1,status:"ready"};
  vi.mocked(invoke).mockImplementation(async(cmd,args)=>{
    if(cmd==="assistant_product_authorize")return;
    const body=args as {action:string;body:{documentId?:string}};
    if(cmd==="org_project_request"){
      if(body.action==="snapshot")return structuredClone({...current,reviewDocuments:true,tasks:[task],assets:[asset]});
      if(body.action==="claimTask"){task.assigneeId="other";task.status="in_progress";task.revision++;return {};}
      if(body.action==="submitDelivery"){
        expect(body.body.documentId).toBe(asset.id);
        task.delivery={id:"versionId",documentId:asset.id,title:asset.title,status:"submitted",version:1};
        task.revision++;
        return {delivery:task.delivery,revision:task.revision};
      }
    }
    throw new Error(String(cmd));
  });
  const claim={operation:"claimTask",projectId:"p",target:"t"} as const;
  const approved=(await receipt(claim,shared)).preview;
  await expect(receipt(claim,{...shared,approved})).rejects.toThrow();
  const submit={operation:"submitDelivery",projectId:"p",target:"t",resourceId:"file"} as const;
  task.status="pending";
  await expect(receipt(submit,shared)).rejects.toThrow();
  task.assigneeId="me";
  const {preview}=await receipt(submit,shared);
  expect(preview?.detail).toContain("月报 V1");
  asset.version++;
  await expect(receipt(submit,{...shared,approved:preview})).rejects.toThrow();
  expect(task.delivery).toBeUndefined();
  asset.version--;
  expect((await receipt(submit,{...shared,approved:preview})).result).toMatchObject({id:"versionId",status:"submitted"});
  expect(calls()).not.toContainEqual(["org_project_request","publishDelivery"]);
});
