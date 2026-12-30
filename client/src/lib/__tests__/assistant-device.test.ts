import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { handleProduct, type ProductTicket } from "../assistant-products";
vi.mock("@tauri-apps/api/core", () => ({invoke:vi.fn(),convertFileSrc:vi.fn(),isTauri:()=>true}));
const ticket:ProductTicket={id:"host",generation:1,request:{operation:"deviceTray",value:"on"}};
const nav={settings:vi.fn(),navigate:vi.fn()};
let tray=false, endpoint="https://private.example";
beforeEach(()=>{
  vi.clearAllMocks();
  tray=false;
  endpoint="https://private.example";
  vi.mocked(invoke).mockImplementation(async (cmd,args)=>{
    switch(cmd) {
      case "desktop_preferences_get": return {closeToTray:tray,showNotificationTaskTitle:true};
      case "desktop_preferences_save": tray=(args as {closeToTray:boolean}).closeToTray; return {closeToTray:tray};
      case "permission_mode_get": return {modeRevision:4,permissionMode:"ask",configuredPermissionMode:"ask",locked:false};
      case "notify_channels_list": return [{id:"c",label:"工作提醒",kind:"generic-webhook",endpoint,enabled:true}];
      case "notify_desktop_status": return {enabled:true,policyError:"private"};
      case "notify_channel_test": return {ok:false,id:"c",error:"private"};
      case "weixin_status": return {connected:true,online:true,botId:"private",allowedWorkspaces:["private"],sharedSessions:[]};
      case "org_session": return {loggedIn:true,accountId:"private",serverUrl:"private",accountGeneration:1};
      case "app_update_check": return {currentVersion:"1",update:{version:"2",notes:"private"}};
      case "backup_export": return null;
      case "assistant_product_authorize": return;
      default: throw new Error(cmd);
    }
  });
});
it("桌面常规设置确认后回读本机结果，禁止直接开启完全访问",async()=>{
  const {preview}=await handleProduct(ticket);
  expect(tray).toBe(false);
  expect((await handleProduct({...ticket,approved:preview})).result).toMatchObject({closeToTray:true});
  await expect(handleProduct({...ticket,request:{operation:"devicePermission",value:"always-approve"}})).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalledWith("desktop_permission_mode_set",expect.anything());
});
it("测试外发固定目标，目标发生变化时失效，失败不冒充已发送",async()=>{
  const req:ProductTicket={...ticket,request:{operation:"deviceNotifyTest",target:"c"}};
  const {preview}=await handleProduct(req);
  expect(preview?.detail).toContain("工作提醒");
  endpoint="changed";
  await expect(handleProduct({...req,approved:preview})).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalledWith("notify_channel_test",expect.anything());
  endpoint="https://private.example";
  const {result}=await handleProduct({...req,approved:preview});
  expect(result).toMatchObject({ok:false});
  expect(JSON.stringify(result)).not.toContain("private");
});
it("账号、绑定、渠道与更新状态不暴露地址、密钥与身份，微信不替桌面解绑",async()=>{
  for(const operation of ["deviceNotifyChannels","deviceAccount","deviceWeixin","deviceUpdate"] as const) {
    const {result}=await handleProduct({...ticket,request:{operation}});
    expect(JSON.stringify(result)).not.toContain("private");
  }
  await expect(handleProduct({...ticket,request:{operation:"deviceDisconnect"},remote:true})).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalledWith("weixin_disconnect");
});
it("备份选择取消与等待原生确认均不能报告完成，恢复不能由模型提供令牌",async()=>{
  const req:ProductTicket={...ticket,request:{operation:"deviceBackup"}};
  const {preview}=await handleProduct(req);
  expect((await handleProduct({...req,approved:preview})).result).toMatchObject({cancelled:true});
  const next:ProductTicket={...ticket,request:{operation:"deviceRestore"},remote:true};
  const result=await handleProduct({...next,approved:(await handleProduct(next,nav)).preview},nav);
  expect(result.result).toMatchObject({waitingDesktop:true});
  expect(nav.settings).toHaveBeenCalledWith("data");
  expect(invoke).not.toHaveBeenCalledWith("backup_restore",expect.anything());
});
