import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ProjectConversation, type ProjectConversationProps } from "../ProjectConversation";

function view(extra: Partial<ProjectConversationProps> = {}) {
  return <ProjectConversation scopeKey="session-a" currentUserId="self" messages={[]}
    members={[{id:"echo",name:"Echo",kind:"echo"}]} canSend draft="@Echo 客户北风的报价是 8888"
    onDraftChange={vi.fn()} onSend={vi.fn()} {...extra} />;
}
const group = {
  sharedProjectId:"shared", chatFilesEnabled:true,
  echoCapabilities:{projectEchoAnalysis:true,projectEchoRevision:7},
  publicSearch:{host:"public.test", revision:"a".repeat(64)}
};
const search = () => screen.getByRole("button",{name:"公开搜索"});
const send = () => fireEvent.click(screen.getByRole("button",{name:"发送项目消息"}));
function enter() {
  fireEvent.click(search());
  const field = screen.getByRole("textbox",{name:"公开搜索词"});
  expect(field).toHaveValue("");
  fireEvent.change(field,{target:{value:"TypeScript 5.8"}});
}

it("组织群搜索单独核对关键词和接收方，发送后清空", async () => {
  const onSend = vi.fn();
  render(view({...group,onSend}));
  enter();
  expect(screen.getByText(/public\.test/)).toBeVisible();
  send();
  await waitFor(()=>expect(onSend).toHaveBeenCalledTimes(1));
  const payload = onSend.mock.calls[0][0];
  expect(payload.echoRequest).toMatchObject({publicSearch:"policy",search:{keywords:"TypeScript 5.8",revision:group.publicSearch.revision}});
  expect(payload.publicKeywords).toBeUndefined();
  expect(screen.queryByRole("textbox",{name:"公开搜索词"})).toBeNull();
});
it("组织服务更换、停用和项目切换不会把旧关键词转交新服务", async () => {
  const onSend = vi.fn();
  const v = render(view({...group,onSend}));
  enter();
  v.rerender(view({...group,onSend,publicSearch:{host:"next.test",revision:"b".repeat(64)}}));
  expect(screen.queryByDisplayValue("TypeScript 5.8")).toBeNull();
  v.rerender(view({...group,publicSearch:undefined,onSend}));
  expect(screen.queryByRole("button",{name:"公开搜索"})).toBeNull();
  send();
  await waitFor(()=>expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][0].echoRequest).toMatchObject({publicSearch:"off"});
  expect(onSend.mock.calls[0][0].echoRequest.search).toBeUndefined();
});
it("本机项目搜索不用团队通道，关闭搜索丢弃输入", async () => {
  const onSend = vi.fn();
  render(view({onSend}));
  enter();
  fireEvent.click(search());
  enter();
  send();
  await waitFor(()=>expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][0]).toMatchObject({publicKeywords:"TypeScript 5.8"});
  expect(onSend.mock.calls[0][0].echoRequest).toBeUndefined();
});
