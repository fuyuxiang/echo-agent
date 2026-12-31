import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ProjectChatLibrary } from "../ProjectChatLibrary";
import type { TeamProjectSnapshot } from "@/lib/team-project-client";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/lib/team-project-client", async original => ({
  ...await original<typeof import("@/lib/team-project-client")>(), teamProjectRequest: api,
  captureTeamProjectOperation: () => ({assertCurrent:vi.fn(),expectedGeneration:1}),
}));
const snapshot = {id:"p",name:"测试",role:"admin",members:[],projectChatFileList:true,
  projectChatFilePromotion:true,revision:1} as unknown as TeamProjectSnapshot;
const file = {id:"f",name:"报告.pdf",size:12,mime:"application/pdf",authorId:"a",authorName:"林晨",
  messageId:"m",revision:3,createdAt:123,canPromote:true};
const props = {snapshot, active:true, mainOnly:true, onCount:vi.fn(), onLocate:vi.fn(), onSaved:vi.fn(), refresh:vi.fn()};
beforeEach(() => {vi.clearAllMocks();api.mockReset();});
it("只列当前成员可见的文件，按游标继续，定位原消息，失权清空", async () => {
  api.mockResolvedValueOnce({items:[file],total:2,nextCursor:"5:1"})
    .mockResolvedValueOnce({items:[{...file,id:"g",name:"合同.pdf",canPromote:false}],total:2});
  const view=render(<ProjectChatLibrary {...props}/>);
  fireEvent.click(await screen.findByText("加载更多"));
  expect(await screen.findByText("合同.pdf")).toBeVisible();
  expect(api.mock.calls[1][2].cursor).toBe("5:1");
  expect(screen.getAllByRole("button",{name:/转为项目文档/})).toHaveLength(1);
  fireEvent.click(screen.getAllByRole("button",{name:/定位原消息/})[0]);
  expect(props.onLocate).toHaveBeenCalledWith("m");
  view.rerender(<ProjectChatLibrary {...props} snapshot={{...snapshot,id:"new",projectChatFileList:false}}/>);
  expect(screen.queryByText("合同.pdf")).toBeNull();
});
it("确认才独立转存，超时重试沿用请求号，不上传本机数据", async () => {
  api.mockResolvedValueOnce({items:[file],total:1}).mockRejectedValueOnce(new Error("网络中断"))
    .mockResolvedValueOnce({docId:"d",familyId:"family",version:1,status:"pending"})
    .mockResolvedValue({items:[],total:0});
  render(<ProjectChatLibrary {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:/转为项目文档/}));
  expect(screen.getByText(/原消息.*保留/)).toBeVisible();
  expect(api).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("确认转换"));
  await screen.findByText(/网络中断/);
  fireEvent.click(screen.getByText("确认转换"));
  await waitFor(()=>expect(props.onSaved).toHaveBeenCalledWith("d"));
  expect(api.mock.calls[1].slice(0,4)).toEqual(["promoteChatFile","p",{messageId:"m",revision:3,clientRequestId:expect.any(String)},"f"]);
  expect(api.mock.calls[1][2]).toEqual(api.mock.calls[2][2]);
});
it("旧策略可查询，不开放转存", async () => {
  api.mockResolvedValue({items:[file],total:1});
  render(<ProjectChatLibrary {...props} mainOnly={false}/>);
  await screen.findByText("报告.pdf");
  expect(screen.queryByRole("button",{name:/转为项目文档/})).toBeNull();
});
