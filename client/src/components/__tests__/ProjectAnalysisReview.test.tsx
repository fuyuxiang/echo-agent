import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ProjectConversation, type ProjectConversationProps } from "../ProjectConversation";

const owner = {id:"self", name:"我", kind:"human" as const};
const echo = {id:"echo", name:"Echo", kind:"echo" as const};
const expert = {id:"reviewer", name:"评审", kind:"expert" as const};
function view(extra:Partial<ProjectConversationProps> = {}) {
  return <ProjectConversation scopeKey="group" sharedProjectId="project" currentUserId="self"
    expertAnalysisReview echoCapabilities={{projectEchoAnalysis:true,projectEchoRevision:8}}
    messages={[{id:"origin",sequence:1,text:"分析",author:owner,createdAt:1},
      {id:"answer",replyTo:"origin",attachmentAnalysis:true,revision:9,sequence:2,text:"已读",author:echo,createdAt:2}]}
    members={[owner,echo,expert]} canSend draft="@评审 核对" onDraftChange={vi.fn()} onSend={vi.fn()}
    composition={{text:"@评审 核对",replyTo:"answer",mentions:[]}} {...extra} />;
}
it("明确勾选才给指定专家核对分析文字，模型变化后清空选择",async()=>{
  const onSend = vi.fn();
  const v = render(view({onSend}));
  const checkbox = () => screen.getByRole("checkbox",{name:/核对这条分析文字/});
  expect(checkbox()).not.toBeChecked();
  fireEvent.click(checkbox());
  v.rerender(view({onSend,echoCapabilities:{projectEchoAnalysis:true,projectEchoRevision:9}}));
  expect(checkbox()).not.toBeChecked();
  fireEvent.click(checkbox());
  fireEvent.click(screen.getByRole("button",{name:"发送项目消息"}));
  await waitFor(()=>expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][0]).toEqual({text:"@评审 核对",mentionIds:["reviewer"],replyTo:"answer",reviewInput:{revision:9,gatewayRevision:9}});
});
it("不能转交别人的分析，也不会在不支持的服务上提供入口",()=>{
  const v = render(view({currentUserId:"other"}));
  expect(screen.queryByRole("checkbox",{name:/核对这条分析文字/})).toBeNull();
  v.rerender(view({expertAnalysisReview:false}));
  expect(screen.queryByRole("checkbox",{name:/核对这条分析文字/})).toBeNull();
});
