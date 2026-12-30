import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { handleProduct, type ProductTicket } from "../assistant-products";
vi.mock("@tauri-apps/api/core", () => ({invoke:vi.fn(),convertFileSrc:vi.fn()}));
const record={id:"m",key:"称呼",content:"小林",kind:"user",scope:"global",status:"active",revision:3,sources:["/private"],origin:"manual"};
let current={...record};
const ticket:ProductTicket = {id:"a",generation:1,request:{operation:"memoryForget",target:"m"}};
beforeEach(()=>{
  current={...record};
  vi.clearAllMocks();
  vi.mocked(invoke).mockImplementation(async cmd=>{
    if(cmd==="memory_records_get")return {records:[current,{...record,id:"workspace",scope:"workspace",content:"other-project"}]};
    if(cmd==="assistant_product_authorize")return;
    if(cmd==="memory_record_retire"){current.status="forgotten";return;}
    throw new Error(String(cmd));
  });
});
it("查看和遗忘仅作用于全局个人记忆，修订变化后拒绝旧确认",async()=>{
  const {result}=await handleProduct({...ticket,request:{operation:"memoryRecords"}});
  expect(JSON.stringify(result)).not.toMatch(/other-project|private/);
  const {preview}=await handleProduct(ticket);
  expect(preview?.detail).toContain("小林");
  current.revision++;
  await expect(handleProduct({...ticket,approved:preview})).rejects.toThrow();
  expect(current.status).toBe("active");
  current.revision--;
  await handleProduct({...ticket,approved:preview});
  expect(current.status).toBe("forgotten");
  expect(invoke).toHaveBeenCalledWith("memory_record_retire",{scope:"global",id:"m",revision:3,cwd:null,completed:false});
});
it("项目编号不替代个人记忆范围，禁止工作区记忆越界",async()=>{
  await expect(handleProduct({...ticket,project:{id:"project",name:"周报"}})).rejects.toThrow();
  await expect(handleProduct({...ticket,request:{operation:"memoryForget",target:"workspace"}})).rejects.toThrow();
});
