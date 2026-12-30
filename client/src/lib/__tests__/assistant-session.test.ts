import {beforeEach, expect, it, vi} from "vitest";
import {invoke} from "@tauri-apps/api/core";
import {handleProduct, type ProductTicket} from "../assistant-products";
vi.mock("@tauri-apps/api/core",()=>({invoke:vi.fn(),convertFileSrc:vi.fn()}));
const ticket:ProductTicket={id:"session",generation:1,request:{operation:"sessionDelete",target:"s"}};
const task={sessionId:"s",cwd:"/private",title:"草稿",status:"completed",expertName:""};
let exists=true, raw="提示1";
const nav={navigate:vi.fn(),settings:vi.fn(),deleteSession:vi.fn(async()=>{exists=false;})};
beforeEach(()=>{
  vi.clearAllMocks();
  task.title="草稿";
  task.status="completed";
  task.expertName="";
  exists=true;
  raw="提示1";
  vi.mocked(invoke).mockImplementation(async cmd=>{
    if(cmd==="agent_find_session_summary") return exists?{...task}:null;
    if(cmd==="agents_list") return [{name:"校对",scope:"user",path:"/private",raw}];
    if(cmd==="agent_set_session_expert"){task.expertName="校对";return true;}
    if(cmd==="assistant_product_authorize")return;
    throw new Error(cmd);
  });
});
it("删除锁定空闲本人任务与展示版本，调用现有级联生命周期，核对不存在后才报成功",async()=>{
  const {preview}=await handleProduct(ticket,nav);
  expect(preview?.detail).toContain("侧边聊天");
  expect(nav.deleteSession).not.toHaveBeenCalled();
  task.title="另一份";
  await expect(handleProduct({...ticket,approved:preview},nav)).rejects.toThrow();
  task.title="草稿";
  task.status="working";
  await expect(handleProduct(ticket,nav)).rejects.toThrow();
  task.status="completed";
  expect((await handleProduct({...ticket,approved:preview},nav)).result).toMatchObject({deleted:"s"});
  expect(nav.deleteSession).toHaveBeenCalledExactlyOnceWith("s","/private");
});
it("专家绑定要求定义未变，回报绑定状态，不声称已经执行",async()=>{
  const input:ProductTicket={...ticket,request:{operation:"sessionExpert",target:"s",resourceId:"校对"}};
  const {preview}=await handleProduct(input,nav);
  raw="提示2";
  await expect(handleProduct({...input,approved:preview},nav)).rejects.toThrow();
  expect(task.expertName).toBe("");
  raw="提示1";
  expect((await handleProduct({...input,approved:preview},nav)).result).toMatchObject({expertName:"校对"});
});
