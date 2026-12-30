import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ProjectConversation, type ProjectConversationProps } from "../ProjectConversation";

const attachments = [{id:"a",title:"报价.png"},{id:"b",title:"方案.jpg"},{id:"c",title:"文档.md"}];
function view(extra:Partial<ProjectConversationProps> = {}) {
  return <ProjectConversation scopeKey="local" currentUserId="self" members={[{id:"echo",name:"Echo",kind:"echo"}]}
    messages={[]} localVision={{modelId:"m1",revision:"r1"}} selectedAttachments={attachments}
    canSend draft="@Echo 分析" onDraftChange={vi.fn()} onSend={vi.fn()} {...extra} />;
}
it("本机仅将手选图片交给当前项目模型，换模型后必须重新确认", async () => {
  const onSend = vi.fn();
  const v = render(view({onSend}));
  const pick = () => screen.getByRole("checkbox",{name:/报价.png/});
  expect(pick()).not.toBeChecked();
  expect(screen.queryByRole("checkbox",{name:/文档.md/})).toBeNull();
  fireEvent.click(pick());
  v.rerender(view({onSend,localVision:{modelId:"m2",revision:"r2"}}));
  expect(pick()).not.toBeChecked();
  fireEvent.click(pick());
  fireEvent.click(screen.getByRole("button",{name:"发送项目消息"}));
  await waitFor(()=>expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][0].localVision).toEqual({modelId:"m2",revision:"r2",assetIds:["a"]});
  expect(onSend.mock.calls[0][0].echoRequest).toBeUndefined();
});
it("本机未选择、团队和专家场景不会隐式转交项目图片",async()=>{
  const onSend = vi.fn();
  const v = render(view({onSend}));
  fireEvent.click(screen.getByRole("button",{name:"发送项目消息"}));
  await waitFor(()=>expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][0].localVision).toBeUndefined();
  v.rerender(view({sharedProjectId:"team"}));
  expect(screen.queryByRole("checkbox",{name:/报价.png/})).toBeNull();
  v.rerender(view({draft:"@顾问 你好",members:[{id:"consultant",name:"顾问",kind:"expert"}]}));
  expect(screen.queryByRole("checkbox",{name:/报价.png/})).toBeNull();
});
