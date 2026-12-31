import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ProjectConversation, type ProjectConversationProps } from "../ProjectConversation";
import { useOrgSessionStore } from "@/stores/org-session-store";

const png = new File([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)], "截图.png", { type: "image/png" });
function view(extra: Partial<ProjectConversationProps> = {}) {
  return <ProjectConversation scopeKey="session-1" sharedProjectId="project" chatFilesEnabled
    messages={[]} members={[]} canSend draft="" onDraftChange={vi.fn()} onSend={vi.fn()} {...extra} />;
}
function paste(file: File) {
  return fireEvent.paste(screen.getByRole("textbox", { name: "项目消息" }),
    { clipboardData: { items: [{ kind: "file", type: file.type, getAsFile: () => file }] } });
}
beforeEach(() => useOrgSessionStore.setState(s => ({ boundaryRevision: s.boundaryRevision + 1 })));

it("粘贴仅加入当前项目草稿，预览和删除不会发送，普通文字仍由输入框处理", async () => {
  const onSend = vi.fn();
  const v = render(view({ onSend }));
  expect(fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { items: [] } })).toBe(true);
  expect(paste(png)).toBe(false);
  const preview = await screen.findByRole("button", { name: "预览截图.png" });
  fireEvent.click(preview);
  expect(screen.getByRole("dialog", { name: "截图.png" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "关闭图片预览" }));
  v.rerender(view({ scopeKey: "other", onSend }));
  expect(screen.queryByRole("button", {name:"预览截图.png"})).toBeNull();
  v.rerender(view({ onSend }));
  fireEvent.click(screen.getByRole("button", { name: "移除截图.png" }));
  expect(screen.getByRole("button", { name: "发送项目消息" })).toBeDisabled();
  expect(onSend).not.toHaveBeenCalled();
});

it("支持纯图片，失败后可重试，服务端回执后清空", async () => {
  const onSend = vi.fn().mockRejectedValueOnce(new Error("网络中断")).mockResolvedValue(undefined);
  render(view({ onSend }));
  paste(png);
  await screen.findByRole("button", {name:"预览截图.png"});
  const send = screen.getByRole("button", { name: "发送项目消息" });
  fireEvent.click(send);
  await screen.findByText("网络中断");
  expect(screen.getByRole("button", {name:"预览截图.png"})).toBeVisible();
  fireEvent.click(send);
  await waitFor(() => expect(screen.queryByRole("button", {name:"预览截图.png"})).toBeNull());
  expect(onSend.mock.calls[0][0]).toEqual({ text: "", mentionIds: [], pendingFileIds: [expect.any(String)] });
  expect(onSend.mock.calls[1][0]).toEqual(onSend.mock.calls[0][0]);
});

it("拦截超限、未知类型和旧服务图片，阻止静默丢失", async () => {
  const v = render(view());
  paste(new File(["a"], "unknown.exe"));
  await screen.findByText(/不支持/);
  paste(new File([new Uint8Array(5 * 1024 * 1024 + 1)], "截图.png"));
  expect(await screen.findByText(/5 MB/)).toHaveTextContent(/5,242,881 字节.*项目资料/);
  v.rerender(view({chatFilesEnabled:false}));
  paste(png);
  await screen.findByText(/升级/);
  expect(screen.getByRole("button", { name: "发送项目消息" })).toBeDisabled();
});

it("群附件随账号切换清除，已打开的预览同步关闭", async () => {
  render(view());
  const thread = screen.getByRole("region", { name: "项目消息记录" });
  fireEvent.drop(thread, { dataTransfer: { files: [png] } });
  fireEvent.click(await screen.findByRole("button", { name: "预览截图.png" }));
  expect(screen.getByRole("dialog")).toBeVisible();
  act(() => useOrgSessionStore.setState(s => ({ boundaryRevision: s.boundaryRevision + 1 })));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", {name:"预览截图.png"})).toBeNull();
});

it("已引用的项目资料与群附件合计不能超过十个", async () => {
  render(view({ selectedAttachments: Array.from({length: 10}, (_, i) => ({id: String(i), title: "文件" + i})) }));
  paste(png);
  await screen.findByText(/最多添加 10 个附件/);
  expect(screen.queryByRole("button", {name:"预览截图.png"})).toBeNull();
});

it("提及 Echo 时说明临时截图不作为 AI 输入", async () => {
  const onSend = vi.fn();
  render(view({draft:"@Echo 看下截图", members:[{id:"echo",name:"Echo",kind:"echo"}], onSend}));
  paste(png);
  await screen.findByText(/无法读取群附件/);
  fireEvent.click(screen.getByRole("button", { name: "发送项目消息" }));
  await waitFor(() => expect(screen.queryByRole("button", {name:"预览截图.png"})).toBeNull());
  expect(onSend.mock.calls[0][0]).not.toHaveProperty("echoRequest");
});

const docCaps = {
  projectEchoAnalysis:true, projectEchoRevision:7, projectEchoDocuments:true, projectEchoMainOnly:true, documentPlanVersion:1 as const,
  documentSettings: {projectEchoMainOnly:true,revision:3,modelId:null,scopeOptions:[],modelOptions:[],scopeIds:[],activeModelId:"chat",canManage:false,
    inputServices:{analysis:true,documents:true,chat:"main.org"},
    documentCapabilities:{status:"verified" as const,revision:"a".repeat(64),host:"main.org",model:"chat",mainImages:2,scopedPdf:false}},
};
const echo: Partial<ProjectConversationProps> = {
  draft: "@Echo 看一下", currentUserId: "self", members: [{id:"echo",name:"Echo",kind:"echo"}],
  echoCapabilities: docCaps,
};
const original = {
  id: "origin", author: {id: "self", name: "我", kind: "human" as const}, text: "原始资料",
  sequence: 1, createdAt: 100, revision: 3,
  files: [{id: "report", name: "原文.pdf", mime: "application/pdf", size: 10}],
};
const sendButton = () => screen.getByRole("button", { name: "发送项目消息" });
it("失效的分析仅给本人显示重新选择提示，不自动重试", () => {
  const onSend = vi.fn();
  const message = { ...original, files: [], echoCancelled: true };
  const v = render(view({ ...echo, messages: [message], onSend }));
  expect(screen.getByText(/Echo 已停止本次处理/)).toBeVisible();
  v.rerender(view({ ...echo, currentUserId: "other", messages: [message], onSend }));
  expect(screen.queryByText(/Echo 已停止本次处理/)).toBeNull();
  expect(onSend).not.toHaveBeenCalled();
});
async function openAnalysis() {
  const toggle = await screen.findByRole("button", {name:/附件分析/});
  if (toggle.getAttribute("aria-expanded") === "false") fireEvent.click(toggle);
}
function quote() {
  fireEvent.click(screen.getByRole("button", {name:"操作 我 的消息"}));
  fireEvent.click(screen.getByRole("menuitem", {name:"引用回复"}));
}

it("缺少模型配置版本时保留旧版群附件提示，带附件和纯文本 @Echo 均不传新协议", async () => {
  const onSend = vi.fn();
  render(view({...echo, echoCapabilities:{projectEchoAnalysis:true, projectEchoDocuments:true}, onSend}));
  paste(png);
  await screen.findByRole("button", {name:"预览截图.png"});
  expect(screen.getByText(/无法读取群附件/)).toBeVisible();
  expect(screen.queryByRole("checkbox", {name:/截图.png/})).toBeNull();
  fireEvent.click(sendButton());
  await waitFor(() => expect(screen.queryByRole("button", {name:"预览截图.png"})).toBeNull());
  expect(onSend.mock.calls[0][0]).not.toHaveProperty("echoRequest");
  await act(async () => { fireEvent.click(sendButton()); });
  expect(onSend.mock.calls[1][0]).not.toHaveProperty("echoRequest");
});

it("未声明识图模式时图片仅分享，仍可勾选文档，按原位置绑定到当前模型配置", async () => {
  const onSend = vi.fn();
  render(view({...echo, echoCapabilities:{...docCaps, projectEchoRevision:1, documentSettings:{...docCaps.documentSettings,
    documentCapabilities:{...docCaps.documentSettings.documentCapabilities,status:"unknown"}}}, onSend}));
  fireEvent.drop(screen.getByRole("region", {name:"项目消息记录"}), {dataTransfer:{files:[png,new File(["a"],"正文.md")]}});
  await screen.findByText("正文.md");
  await openAnalysis();
  expect(screen.queryByRole("checkbox", {name:/截图.png/})).toBeNull();
  expect(screen.getByText(/未启用识图/)).toBeVisible();
  expect(screen.getByRole("checkbox", {name:/正文.md/})).toBeChecked();
  fireEvent.click(sendButton());
  await waitFor(() => expect(screen.queryByText("正文.md")).toBeNull());
  expect(onSend.mock.calls[0][0].echoRequest).toMatchObject({gatewayRevision:1,inputs:[{source:"upload",index:1}]});
});

it("本条附件默认选中，引用本人文件必须手选，按实际发送位置提交，取消选择不会删除群附件", async () => {
  const onSend = vi.fn();
  render(view({...echo, messages: [original], onSend}));
  quote();
  await openAnalysis();
  const reply = screen.getByRole("checkbox", {name:/引用.*原文.pdf/});
  expect(reply).not.toBeChecked();
  fireEvent.click(reply);
  const files = [png, new File(["a"],"汇报.pptx"), new File(["b"],"另一张.jpg")];
  fireEvent.drop(screen.getByRole("region", {name:"项目消息记录"}), {dataTransfer:{files}});
  await screen.findByRole("button", {name:"移除汇报.pptx"});
  expect(screen.getByText(/组织.*模型/)).toBeVisible();
  for (const file of files) expect(screen.getByRole("checkbox", {name:new RegExp(file.name)})).toBeChecked();
  fireEvent.click(screen.getByRole("checkbox", {name:/汇报.pptx/}));
  expect(screen.getByText("仅群内分享")).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name:"移除截图.png"}));
  fireEvent.click(screen.getByRole("checkbox", {name:"逐项分析"}));
  expect(screen.getByText(/可读部分/)).toBeVisible();
  fireEvent.click(sendButton());
  await waitFor(() => expect(screen.queryByText("汇报.pptx")).toBeNull());
  expect(onSend).toHaveBeenCalledExactlyOnceWith({
    text:echo.draft, mentionIds:["echo"], replyTo:original.id, pendingFileIds:[expect.any(String),expect.any(String)],
    echoRequest:expect.objectContaining({version:2, gatewayRevision:7, intent:"auto", coverage:"full", publicSearch:"off", inputs:[
      {source:"upload",index:1}, {source:"reply",messageId:"origin",revision:3,fileId:"report"},
    ]}),
  });
});

it("不授权其他成员的群文件，原消息版本变化时保留草稿并要求重新选择", async () => {
  const onSend = vi.fn();
  const v = render(view({...echo, messages:[original], currentUserId:"another", onSend}));
  quote();
  expect(screen.queryByRole("checkbox", {name:/原文.pdf/})).toBeNull();
  expect(screen.getByText(/仅能选择自己发送的附件/)).toBeVisible();
  v.rerender(view({...echo, messages:[original], onSend}));
  await openAnalysis();
  fireEvent.click(screen.getByRole("checkbox", {name:/原文.pdf/}));
  v.rerender(view({...echo, messages:[{...original,revision:4}], onSend}));
  fireEvent.click(sendButton());
  expect(await screen.findByRole("alert")).toHaveTextContent(/引用.*重新选择/);
  expect(onSend).not.toHaveBeenCalled();
  expect(screen.getByRole("checkbox", {name:/原文.pdf/})).not.toBeChecked();
  fireEvent.click(screen.getByRole("checkbox", {name:/原文.pdf/}));
  fireEvent.click(sendButton());
  await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    echoRequest: expect.objectContaining({inputs:[{source:"reply",messageId:"origin",revision:4,fileId:"report"}]}),
  })));
});

it("旧版服务保留分享，不授权旧协议和辅助接收方", async () => {
  const onSend = vi.fn();
  const legacy = {...docCaps,projectEchoMainOnly:undefined,projectEchoVision:"vision",projectEchoOcrFallback:"old.org"};
  render(view({...echo, echoCapabilities:legacy, onSend}));
  paste(png);
  await screen.findByText(/升级组织服务/);
  expect(screen.queryByText(/old.org/)).toBeNull();
  fireEvent.click(sendButton());
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend.mock.calls[0][0].echoRequest.inputs).toEqual([]);
  expect(onSend.mock.calls[0][0].pendingFileIds).toHaveLength(1);
});
it("明确不外发时连普通群上传也会阻止", async () => {
  const onSend = vi.fn();
  render(view({...echo, draft:"不要上传，只在本地看", onSend}));
  paste(png);
  await screen.findByRole("button", {name:"预览截图.png"});
  fireEvent.click(sendButton());
  expect(await screen.findByRole("alert")).toHaveTextContent(/上传至组织服务/);
  expect(onSend).not.toHaveBeenCalled();
});

it("能力降级后已选图片不静默改为仅分享", async () => {
  const onSend = vi.fn();
  const v = render(view({...echo, onSend}));
  paste(png);
  await screen.findByRole("button", {name:"预览截图.png"});
  v.rerender(view({...echo, echoCapabilities:{projectEchoAnalysis:true,projectEchoRevision:8}, onSend}));
  fireEvent.click(sendButton());
  expect(await screen.findByRole("alert")).toHaveTextContent(/截图.png/);
  expect(onSend).not.toHaveBeenCalled();
  await openAnalysis();
  fireEvent.click(screen.getByRole("checkbox", {name:/截图.png/}));
  fireEvent.click(sendButton());
  await waitFor(() => expect(screen.queryByRole("button", {name:"预览截图.png"})).toBeNull());
  expect(onSend.mock.calls[0][0].echoRequest.inputs).toEqual([]);
});

it("保留的勾选不能跨模型配置复用，重新打开项目后须先确认分析范围", async () => {
  const onSend = vi.fn(), onRefreshEchoCapabilities = vi.fn();
  const props = {...echo, messages:[original], onSend, onRefreshEchoCapabilities};
  const v = render(view({...props, echoCapabilities:{...echo.echoCapabilities, projectEchoRevision:6}}));
  quote();
  await openAnalysis();
  fireEvent.click(screen.getByRole("checkbox", {name:/原文.pdf/}));
  paste(png);
  await screen.findByRole("button", {name:"预览截图.png"});
  v.unmount();
  render(view({...props, composition:{text:props.draft!,mentions:[],replyTo:"origin"}}));
  fireEvent.click(sendButton());
  expect(await screen.findByRole("alert")).toHaveTextContent(/组织模型配置已变化/);
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", {name:"刷新分析能力"}));
  expect(onRefreshEchoCapabilities).toHaveBeenCalledOnce();
  await openAnalysis();
  expect(screen.getByRole("checkbox", {name:/原文.pdf/})).not.toBeChecked();
  expect(screen.getByRole("checkbox", {name:/截图.png/})).not.toBeChecked();
  fireEvent.click(screen.getByRole("checkbox", {name:/截图.png/}));
  fireEvent.click(sendButton());
  await waitFor(() => expect(screen.queryByRole("button", {name:"预览截图.png"})).toBeNull());
  expect(onSend.mock.calls[0][0].echoRequest).toMatchObject({gatewayRevision:7,inputs:[{source:"upload",index:0}]});
});

it("勾选引用和新上传合计不超过十个，GIF 只读取首帧", async () => {
  const onSend = vi.fn();
  render(view({...echo,messages:[original],onSend}));
  quote();
  await openAnalysis();
  fireEvent.click(screen.getByRole("checkbox", {name:/原文.pdf/}));
  const files = Array.from({length:10}, (_,index) => new File(["a"], index + ".gif"));
  fireEvent.drop(screen.getByRole("region", {name:"项目消息记录"}), {dataTransfer:{files}});
  await screen.findByText(/首帧/);
  fireEvent.click(sendButton());
  expect(await screen.findByRole("alert")).toHaveTextContent(/最多.*10/);
  expect(onSend).not.toHaveBeenCalled();
});

it("取消全部文档后不再要求逐项分析，引用选择不会跨账号保留", async () => {
  const onSend = vi.fn();
  render(view({...echo,messages:[original],onSend}));
  quote();
  await openAnalysis();
  const reply = screen.getByRole("checkbox", {name:/原文.pdf/});
  fireEvent.click(reply);
  fireEvent.click(screen.getByRole("checkbox", {name:"逐项分析"}));
  fireEvent.click(reply);
  expect(screen.queryByRole("checkbox", {name:"逐项分析"})).toBeNull();
  fireEvent.click(sendButton());
  await waitFor(() => expect(screen.queryByRole("button", {name:"取消引用回复"})).toBeNull());
  expect(onSend.mock.calls[0][0].echoRequest).toMatchObject({inputs:[],coverage:"question"});
  quote();
  await openAnalysis();
  fireEvent.click(screen.getByRole("checkbox", {name:/原文.pdf/}));
  act(() => useOrgSessionStore.setState(s => ({boundaryRevision: s.boundaryRevision + 1})));
  expect(screen.getByRole("checkbox", {name:/原文.pdf/})).not.toBeChecked();
});

it("B 版将本人附件置于正文上方，回复不重复引用，交办只在消息菜单", () => {
  const onExecuteMessage = vi.fn();
  const reply = { id:"reply", sequence:2, createdAt:102, revision:1, author:{id:"echo",name:"Echo",kind:"echo" as const},
    replyTo:original.id, text:"已阅读", references:[{kind:"message" as const,id:original.id,title:"原始资料"}] };
  const {container} = render(view({...echo, messages:[original,reply],onExecuteMessage}));
  const mine = container.querySelector('article[data-own]')!;
  expect(mine.querySelector(".project-conversation__avatar")).toBeNull();
  expect(mine.querySelector(".project-chat-files")!.compareDocumentPosition(mine.querySelector(".project-conversation__text")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(container.querySelectorAll(".project-conversation__quoted")).toHaveLength(1);
  expect(screen.queryByText(/消息 · 原始资料/)).toBeNull();
  expect(screen.queryByRole("button",{name:/交给 Echo 执行/})).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"操作 Echo 的消息"}));
  fireEvent.click(screen.getByRole("menuitem",{name:"交给 Echo 执行"}));
  expect(onExecuteMessage).toHaveBeenCalledWith(reply);
});

it("去掉最后一个提及后清除分析选择和授权，保留群附件", async () => {
  const v = render(view(echo));
  paste(new File(["abc"],"报价.pdf"));
  await openAnalysis();
  fireEvent.click(screen.getByRole("radio",{name:"仅文字"}));
  v.rerender(view({...echo,draft:"普通群聊"}));
  expect(screen.queryByRole("button",{name:/附件分析/})).toBeNull();
  expect(screen.getByRole("button",{name:"移除报价.pdf"})).toBeVisible();
  v.rerender(view(echo));
  await openAnalysis();
  expect(screen.getByRole("radio",{name:"自动"})).toBeChecked();
});

it("仅新版群里的普通 @Echo 问答使用新协议，分工、本机和非 Echo 不传", async () => {
  const onSend = vi.fn(), onPlanTasks = vi.fn();
  const props = {...echo,onSend,onPlanTasks};
  const v = render(view(props));
  v.rerender(view({...props, draft:"@Echo 提取任务"}));
  fireEvent.click(sendButton());
  await waitFor(() => expect(onPlanTasks).toHaveBeenCalledExactlyOnceWith([], {text:"@Echo 提取任务",mentionIds:["echo"]}));
  v.rerender(view({...props, sharedProjectId:undefined}));
  fireEvent.click(sendButton());
  await waitFor(() => expect(onSend).toHaveBeenCalledWith({text:echo.draft,mentionIds:["echo"]}));
  v.rerender(view({...props,draft:"仅分享"}));
  paste(png);
  await screen.findByRole("button", {name:"预览截图.png"});
  fireEvent.click(sendButton());
  await waitFor(() => expect(screen.queryByRole("button", {name:"预览截图.png"})).toBeNull());
  expect(onSend.mock.calls[1][0]).not.toHaveProperty("echoRequest");
  v.rerender(view(props));
  fireEvent.click(sendButton());
  await waitFor(() => expect(onSend).toHaveBeenLastCalledWith({text:echo.draft,mentionIds:["echo"],
    echoRequest:{version:1,gatewayRevision:7,intent:"auto",coverage:"question",publicSearch:"off",inputs:[]}}));
});

it("同一条来源消息的多个文件定位可分别打开，精确重复的定位只出现一次", async () => {
  const ref = {kind:"message" as const, id:"origin", title:"附件 1 · 方案.pdf 第 3 页"};
  render(view({...echo,messages:[original,{id:"answer", sequence:2, author:{kind:"echo",name:"Echo",id:"echo"},
    createdAt:200,text:"比较结果", references:[ref,{...ref,title:"附件 2 · 另一份.pdf 第 2 页"},ref]}]}));
  const citations = within(screen.getByLabelText("引用来源")).getAllByRole("button");
  expect(citations).toHaveLength(2);
  fireEvent.click(citations[1]);
  expect(screen.getByText("原始资料").closest("article")).toHaveFocus();
});

it("粘贴纯文本附件时不要求额外识图授权", async () => {
  const settings = docCaps.documentSettings;
  render(view({...echo, echoCapabilities:{...docCaps,documentSettings:{...settings,
    documentCapabilities:{...settings.documentCapabilities,mainImages:0}}}}));
  paste(new File(["报价"], "报价.txt"));
  expect(await screen.findByRole("button", {name:/附件分析/})).toHaveTextContent("仅文字");
  await openAnalysis();
  expect(screen.queryByRole("checkbox", {name:/vision.org/})).toBeNull();
});

it("粘贴图片与文档后收起分析选项，主模型只收文字时仅选文档", async () => {
  const onSend = vi.fn();
  const settings = docCaps.documentSettings;
  render(view({...echo, onSend, echoCapabilities:{...docCaps,documentSettings:{...settings,
    documentCapabilities:{...settings.documentCapabilities,mainImages:0}}}}));
  fireEvent.drop(screen.getByRole("region", {name:"项目消息记录"}), {dataTransfer:{files:[png,new File(["pdf"],"报价.pdf")]}});
  const summary = await screen.findByRole("button", {name:/附件分析/});
  expect(summary).toHaveAttribute("aria-expanded", "false");
  expect(summary).toHaveTextContent(/1 项.*仅文字/);
  expect(screen.queryByText(/main.org|vision.org/)).toBeNull();
  expect(screen.getByRole("button", {name:"预览截图.png"})).toBeVisible();
  expect(screen.getByRole("button", {name:"移除报价.pdf"})).toBeVisible();
  fireEvent.click(summary);
  expect(screen.queryByRole("checkbox", {name:/vision.org|截图.png/})).toBeNull();
  fireEvent.click(summary);
  expect(summary).toHaveTextContent(/1 项/);
  fireEvent.click(sendButton());
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend.mock.calls[0][0].pendingFileIds).toHaveLength(2);
  expect(onSend.mock.calls[0][0].echoRequest.allowedTransfers).toEqual([{index:0,recipient:"main",forms:["text"]}]);
});

it("按问题限定页码，侧栏收起后仍只允许正文，不能退回旧协议", async () => {
  const onSend = vi.fn();
  const props = {...echo,echoCapabilities:docCaps,draft:"@Echo 只看第2页",onSend};
  const v = render(view(props));
  paste(new File(["bytes"], "报告.pptx"));
  await openAnalysis();
  fireEvent.click(await screen.findByRole("radio",{name:"仅文字"}));
  expect(screen.getByText(/main.org/)).toHaveTextContent(/第 2 页/);
  v.rerender(view({...echo,echoCapabilities:{...docCaps,documentSettings:{...docCaps.documentSettings,revision:4}},onSend}));
  fireEvent.click(screen.getByRole("button",{name:"发送项目消息"}));
  expect(await screen.findByText(/阅读授权已变化/)).toBeVisible();
  expect(onSend).not.toHaveBeenCalled();
  v.rerender(view(props));
  fireEvent.click(screen.getByRole("button",{name:"发送项目消息"}));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend.mock.calls[0][0].echoRequest).toMatchObject({version:2, documentMode:"text",
    allowedTransfers:[{index:0,recipient:"main",forms:["text"],pages:[2]}]});
});
it("默认不向额外服务发图，变更接收模型须重新勾选", async () => {
  const onSend = vi.fn();
  const v = render(view({...echo, echoCapabilities:docCaps,onSend}));
  paste(png);
  await openAnalysis();
  expect(screen.queryByText(/辅助识图|独立 OCR/)).toBeNull();
  v.rerender(view({...echo,echoCapabilities:{...docCaps,documentSettings:{...docCaps.documentSettings,revision:4}},onSend}));
  expect(screen.queryByRole("checkbox",{name:/vision.org/})).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"发送项目消息"}));
  await screen.findByText(/阅读授权已变化/);
  expect(onSend).not.toHaveBeenCalled();
});
