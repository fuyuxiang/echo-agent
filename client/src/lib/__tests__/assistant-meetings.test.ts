import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { meetingRecorder } from "../meeting-minutes";
import { handleProduct, type ProductTicket } from "../assistant-products";
vi.mock("@tauri-apps/api/core", () => ({invoke:vi.fn(), convertFileSrc:vi.fn()}));
const meeting = {id:"m",title:"项目周会",status:"transcribed",createdAt:1,updatedAt:2,
  audioPath:"/private/path",transcript:[{text:"小刘周五检查",start:3,end:5,speaker:"甲"}]};
const ticket:ProductTicket = {id:"a",generation:1,request:{operation:"meetingMinutes",target:"m"}};
let recipient = "内网模型";
beforeEach(() => {
  recipient="内网模型";
  vi.clearAllMocks();
  vi.mocked(invoke).mockImplementation(async cmd=>{
    if(cmd==="meeting_list") return [meeting];
    if(cmd==="meeting_get") return meeting;
    if(cmd==="meeting_minutes_target") return {modelId:"x",recipient,revision:"v1"};
    if(cmd==="assistant_product_authorize") return;
    if(cmd==="meeting_regenerate_minutes") return {...meeting,status:"completed",minutes:"小刘周五检查"};
    throw new Error(String(cmd));
  });
});
it("更换模型接收方后不可使用旧确认，真实生成结果才报告纪要", async()=>{
  const {preview} = await handleProduct(ticket);
  expect(preview?.detail).toContain("内网模型");
  expect(preview?.detail).not.toContain("private");
  recipient="未确认的模型";
  await expect(handleProduct({...ticket,approved:preview})).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalledWith("meeting_regenerate_minutes",expect.anything());
  recipient="内网模型";
  expect((await handleProduct({...ticket,approved:preview})).result).toMatchObject({id:"m",status:"completed"});
});
it("转写摘录带时间范围，不返回音频路径或无关记录", async()=>{
  const {result}=await handleProduct({...ticket,request:{operation:"meetingRead",target:"m"}});
  expect(result).toMatchObject({id:"m",transcript:[{start:3,end:5,text:"小刘周五检查"}]});
  expect(JSON.stringify(result)).not.toContain("/private/");
});
it("微信不可无声启动本机录音，等待桌面操作", async()=>{
  const start=vi.spyOn(meetingRecorder,"start").mockRejectedValue(new Error("must not start"));
  const remote={...ticket,remote:true,request:{operation:"meetingStart",value:"system",name:"会议"}} as const;
  const {preview}=await handleProduct(remote);
  expect(preview?.detail).toContain("等待桌面");
  expect(start).not.toHaveBeenCalled();
  start.mockRestore();
});
