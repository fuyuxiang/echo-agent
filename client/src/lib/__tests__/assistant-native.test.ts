import {beforeEach,expect,it,vi} from "vitest";
import {invoke} from "@tauri-apps/api/core";
import {useProjectsStore} from "@/stores/projects-store";
import {useOrgSessionStore} from "@/stores/org-session-store";
import {handleProduct,type ProductTicket} from "../assistant-products";
vi.mock("@tauri-apps/api/core",()=>({invoke:vi.fn(),convertFileSrc:vi.fn()}));
const project={id:"team",name:"本周汇总"};
const nav={navigate:vi.fn(),settings:vi.fn()};
const task={id:"task",title:"报告",revision:2};
const base:ProductTicket={id:"card",team:true,project,generation:1,remote:true,
  request:{operation:"projectWorkspace",value:"execute",target:"task",projectId:"shared:team"}};
beforeEach(()=>{
  vi.clearAllMocks();
  useProjectsStore.setState({projects:[],panelRequest:null});
  useOrgSessionStore.setState({session:{accountId:"org",loggedIn:true,accountGeneration:1},boundaryRevision:8});
  vi.mocked(invoke).mockImplementation(async(cmd,args)=>{
    if(cmd==="org_project_request" && (args as {action:string}).action==="snapshot")
      return {...project,role:"admin",revision:1,tasks:[task],assets:[],decisions:[],members:[]};
    if(cmd==="assistant_product_authorize")return;
    throw new Error(String(cmd));
  });
});
it("微信仅转到已核对的团队任务详情，不实际启动设备或提交成果",async()=>{
  const {preview}=await handleProduct(base,nav);
  expect(preview?.detail).toContain("报告");
  expect(nav.navigate).not.toHaveBeenCalled();
  task.revision++;
  await expect(handleProduct({...base,approved:preview},nav)).rejects.toThrow();
  task.revision--;
  const {result}=await handleProduct({...base,approved:preview},nav);
  expect(result).toMatchObject({waitingDesktop:true});
  expect(nav.navigate).toHaveBeenCalledWith("项目");
  expect(useProjectsStore.getState().panelRequest).toMatchObject({kind:"shared-task",sharedProjectId:"team",taskId:"task",boundary:8});
});
it("凭据输入与技能管理仅定位受支持入口，拒绝任意路由",async()=>{
  const req:ProductTicket={id:"card",generation:1,request:{operation:"deviceSettings",value:"connector"}};
  const {preview}=await handleProduct(req,nav);
  expect((await handleProduct({...req,approved:preview},nav)).result).toMatchObject({waitingDesktop:true});
  expect(nav.navigate).toHaveBeenCalledWith("连接器");
  await expect(handleProduct({...req,request:{operation:"deviceSettings",value:"evil"}},nav)).rejects.toThrow();
});
