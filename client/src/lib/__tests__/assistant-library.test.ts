import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { handleProduct, type ProductTicket } from "../assistant-products";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc:vi.fn() }));
const from = {id:"private",kind:"personal" as const,name:"私有库"};
const destination = {id:"team",kind:"team" as const,name:"产品团队"};
const query:ProductTicket = {id:"card",generation:8,request:{operation:"libraryPublish",target:"a",resourceId:"team",scopeId:"private"}};
const doc = {id:"a",title:"周报",scopeId:"private",status:"ready",updatedAt:1234,version:1,apiKey:"must not return"};
let current = {...doc};
beforeEach(() => {
  current={...doc};
  vi.clearAllMocks();
  useOrgSessionStore.setState({session:{loggedIn:true,accountGeneration:8,accountId:"user",bootstrap:{apiVersion:1,serverTime:1,scopes:[from,destination],policy:{},user:{id:"user",username:"user",displayName:"林",role:"member",clearance:0}}}});
  vi.mocked(invoke).mockImplementation(async(cmd,args) => {
    if (cmd === "org_list_documents") return {items:[current],page:1,total:1};
    if (cmd === "assistant_product_authorize") return;
    if (cmd === "org_publish_document") return {submissionId:"request-id",state:"pending"};
    if (cmd === "org_fetch_document") return {docId:(args as {docId:string}).docId,text:"周报正文",chunks:[]};
    throw new Error(String(cmd));
  });
});
it("跨资料库发布确认展示双方和版本，状态为待审核时保留提交编号", async () => {
  const {preview} = await handleProduct(query);
  expect(preview?.detail).toMatch(/私有库.*产品团队/);
  expect(preview?.detail).toContain("周报");
  current.updatedAt++;
  await expect(handleProduct({...query,approved:preview})).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalledWith("org_publish_document",expect.anything());
  current={...doc};
  const {result}=await handleProduct({...query,approved:preview});
  expect(result).toMatchObject({id:"request-id",state:"pending"});
  expect(invoke).toHaveBeenCalledWith("org_publish_document",{docId:"a",targetScopeId:"team",expectedGeneration:8});
});
it("只按指定范围读取，账号过期或资料归属不符时停止", async () => {
  const q:ProductTicket = {...query,request:{operation:"libraryRead",scopeId:"private",target:"a"}};
  const {result}=await handleProduct(q);
  expect(result).toMatchObject({id:"a",text:"周报正文"});
  expect(JSON.stringify(result)).not.toContain("must not return");
  await expect(handleProduct({...q,generation:9})).rejects.toThrow();
  current.scopeId="another";
  await expect(handleProduct(q)).rejects.toThrow();
  expect(vi.mocked(invoke).mock.calls.filter(([name])=>name === "org_fetch_document")).toHaveLength(1);
});
