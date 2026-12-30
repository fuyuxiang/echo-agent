import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import catalog from "../assistant-products/catalog.json";
import { handleProduct, type ProductTicket } from "../assistant-products";
import inventory from "../../../docs/echo-capabilities.md?raw";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: vi.fn() }));

it("宿主工具公开的每个动作都有独立业务分支和可查阅的验收记录", () => {
  const sources=Object.values(import.meta.glob<string>("../assistant-products/*.ts",{eager:true,query:"?raw",import:"default"})).join("\n");
  const operations=Object.keys(catalog);
  expect(operations.filter(name=>!sources.includes('"' + name + '"'))).toEqual([]);
  expect(operations.filter(name=>!inventory.includes("`" + name + "`"))).toEqual([]);
  expect(operations).not.toContain("invoke");
});

it("查 123 进度后按下次运行时的项目记录排周报，确认不能换渠道、改项目、转发布或继承 Excel", async () => {
  const a={id:"a",name:"123"}, b={id:"b",name:"123"};
  const project=(row: typeof a,title:string):ProjectMeta=>({
    ...row,createdAt:row.id,assets:[],connectors:[],experts:[],skills:[],plans:[],members:[],conversations:[],
    tasks:[{id:row.id,title,status:"pending",source:"manual",scope:"personal"}],
  });
  useProjectsStore.setState({projects:[project(a,"本周汇总"),project(b,"另一个项目")],persistError:null,persisting:false});
  const saved:object[]=[];
  vi.mocked(invoke).mockImplementation(async (cmd,args)=>{
    if (cmd==="automations_snapshot") return {automations:saved,records:[]};
    if (cmd==="assistant_product_authorize") return;
    if (cmd==="automations_save") {
      const record={...(args as {automation:object}).automation,id:"schedule",nextRunAt:"2027-01-01T15:00:00"};
      saved.push(record);return record;
    }
    throw new Error(cmd);
  });
  const base={id:"host",generation:1,remote:false,project:a};
  const details=await handleProduct({...base,request:{operation:"projectDetails",projectId:a.id}});
  expect(details.result).toMatchObject({tasks:[{title:"本周汇总"}]});
  const card:ProductTicket={...base,request:{operation:"weeklyReport",name:"周报",projectId:a.id,day:"FR",time:"15:00"}};
  const {preview}=await handleProduct(card);
  await expect(handleProduct({...card,approved:preview,remote:true})).rejects.toThrow();
  await expect(handleProduct({...card,approved:preview,request:{...card.request,text:"继续沿用本轮 Excel"}})).rejects.toThrow();
  await expect(handleProduct({...card,approved:preview,project:b,request:{...card.request,projectId:b.id}})).rejects.toThrow();
  await expect(handleProduct({...card,approved:preview,request:{operation:"publishDelivery",projectId:a.id}})).rejects.toThrow();
  expect(saved).toEqual([]);
  expect((await handleProduct({...card,approved:preview})).result).toMatchObject({id:"schedule"});
  expect(saved).toMatchObject([{projectId:"a",pushToWeChat:false,projectWeeklyReport:true}]);
  expect(vi.mocked(invoke).mock.calls.filter(([cmd])=>cmd==="assistant_product_authorize")).toHaveLength(1);
});
