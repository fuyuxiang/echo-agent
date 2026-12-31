import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { ProjectChatMessage } from "@/lib/project-conversation";
import { ProjectConversation } from "../ProjectConversation";

const source: ProjectChatMessage = {
  id: "origin", sequence: 1, revision: 3, createdAt: 1234, text: "请只看第 2 页",
  author: { id: "member", name: "周宁", kind: "human" },
  files: [{id:"f", name:"核对材料.pptx", mime:"application/vnd.openxmlformats-officedocument.presentationml.presentation", size:512}],
};
const reply: ProjectChatMessage = {
  id:"reply", sequence:2, createdAt:1235, text:"已读到销售额。",
  author:{id:"echo",name:"Echo",kind:"echo"},replyTo:source.id,attachmentAnalysis:true,
  documentReceipts:[{
    messageId:source.id, fileId:"f", revision:3, title:"附件 1 · 核对材料.pptx", model:"team-model-2.1",
    textPages:[2], textSent:true, requestedPages:[2], images:[
      {form:"pageImage",page:2,prepared:true,sent:true,checked:false},
      {form:"embeddedImage",page:2,prepared:true,sent:true,checked:true},
    ], gaps:["第 2 页未核对整页版式。"],
  }],
};

function chat(messages: ProjectChatMessage[]) {
  return <ProjectConversation messages={messages} members={[source.author,reply.author]} canSend
    draft="" onSend={vi.fn()} onDraftChange={vi.fn()} />;
}

it("用键盘展开项目 Echo 阅读详情，分别核对每张图的处理阶段", async()=>{
  render(chat([source,reply]));
  const summary = screen.getByRole("button",{name:/阅读详情/});
  const details = summary.parentElement!;
  expect(summary).toHaveAttribute("aria-expanded","false");
  summary.focus();
  await userEvent.keyboard("{Enter}");
  expect(summary).toHaveAttribute("aria-expanded","true");
  const panel = within(details);
  expect(panel.getByText("核对材料.pptx")).toBeVisible();
  expect(panel.getByText(/team-model-2.1/)).toBeVisible();
  expect(panel.getByText(/限定第 2 页/)).toBeVisible();
  expect(panel.getByText(/第 2 页文字.*已接收/)).toBeVisible();
  expect(panel.getByText(/第 2 页整页图.*已生成.*已接收.*未核对/)).toBeVisible();
  expect(panel.getByText(/第 2 页嵌图.*已核对/)).toBeVisible();
  expect(panel.getByText(/第 2 页未核对整页版式/)).toBeVisible();
  await userEvent.keyboard("{Enter}");
  expect(summary).toHaveAttribute("aria-expanded","false");
});

it("已生成但未确认送达时不显示已核对，也不展示内部接收地址",()=>{
  const receipt = {...reply.documentReceipts![0],model:"https://ark-vision.echo.internal:8788/key",textSent:false,
    images:[{form:"pageImage" as const,page:2,prepared:true,sent:false,checked:true}],
    gaps:["服务失败 https://10.0.0.2/path?secret=token", "网关 abc.intra:8181 暂不可用"]};
  render(chat([source,{...reply,documentReceipts:[receipt]}]));
  const summary = screen.getByRole("button",{name:/阅读详情/});
  fireEvent.click(summary);
  const details = summary.parentElement!;
  expect(details).toHaveTextContent(/整页图.*已生成.*未确认送达/);
  expect(details).not.toHaveTextContent(/已核对|已接收|internal|10\.0|8181|token/);
});

it("来源撤回、换版、文件失权或回复失效时立即收起并移除回执",()=>{
  const view = render(chat([source,reply]));
  fireEvent.click(screen.getByRole("button",{name:/阅读详情/}));
  for (const changed of [{retracted:true},{revision:4},{files:[]},{missingDocuments:true}]) {
    view.rerender(chat([{...source,...changed},reply]));
    expect(screen.queryByText(/阅读详情/)).toBeNull();
    expect(screen.queryByText(/team-model/)).toBeNull();
  }
  for (const row of [{...reply,retracted:true},{...reply,missingDocuments:true},{...reply,author:source.author},
    {...reply,attachmentAnalysis:undefined},{...reply,documentReceipts:undefined}]) {
    view.rerender(chat([source,row]));
    expect(screen.queryByText(/阅读详情/)).toBeNull();
  }
});
