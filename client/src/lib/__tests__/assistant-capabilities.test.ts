import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { handleProduct, type ProductTicket } from "../assistant-products";
vi.mock("@tauri-apps/api/core", () => ({invoke:vi.fn(),convertFileSrc:vi.fn()}));
const ticket:ProductTicket = {id:"test",generation:1,request:{operation:"connectorToggle",target:"notes",value:"on"}};
let connector = {name:"notes",enabled:false,editable:true,source:"user",target:"https://private.example",env:{TOKEN:"private"}};
beforeEach(()=>{
  connector={...connector,enabled:false,target:"https://private.example"};
  vi.clearAllMocks();
  vi.mocked(invoke).mockImplementation(async (cmd,args)=>{
    if (cmd==="providers_list") return {providers:[{id:"x",apiKey:"private"}],models:[{modelId:"m",providerId:"x"}]};
    if (cmd==="mcp_list") return [connector];
    if (cmd==="agents_list") return [{name:"专家",scope:"user",raw:"private",path:"/private"}];
    if (cmd==="skills_list") return [{name:"skill",enabled:true,path:"/private"}];
    if (cmd==="agent_find_session_summary") return {sessionId:"task",title:"本人任务",cwd:"/private",projectAccount:"team"};
    if (cmd==="assistant_product_authorize") return;
    if (cmd==="mcp_toggle") {connector.enabled=(args as {enabled:boolean}).enabled;return {persisted:true,appliedLive:false,warnings:[]};}
    throw new Error(String(cmd));
  });
});
it("模型、技能、连接器和专家目录均不把本机定义、令牌或路径传给模型",async()=>{
  for (const operation of ["modelList","skillList","connectorList","expertList"] as const) {
    const {result}=await handleProduct({...ticket,request:{operation}});
    expect(JSON.stringify(result)).not.toContain("private");
  }
});
it("同名服务换地址后拒绝旧确认；使用持久化回执区分是否已热加载",async()=>{
  const {preview}=await handleProduct(ticket);
  expect(preview?.detail).toContain("notes");
  connector.target="another";
  await expect(handleProduct({...ticket,approved:preview})).rejects.toThrow();
  expect(connector.enabled).toBe(false);
  connector.target="https://private.example";
  expect((await handleProduct({...ticket,approved:preview})).result).toMatchObject({enabled:true,appliedLive:false});
});
it("任务权限不扩展到组织会话或助理本身",async()=>{
  await expect(handleProduct({...ticket,request:{operation:"sessionModel",target:"task",resourceId:"m"}})).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalledWith("agent_set_model",expect.anything());
});
