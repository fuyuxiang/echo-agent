import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { prepareProjectChatRequest, type ProjectChatDraft } from "@/lib/project-conversation";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { useSessionsStore } from "@/stores/sessions-store";
import { ProjectDetailView } from "../ProjectDetailView";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const project: ProjectMeta = {id:"p", name:"本机专案", createdAt:"2026-01-01", instructions:"", defaultModelId:"m",
  tasks:[], conversations:[], assets:[], plans:[], skills:[], experts:[], connectors:[], members:[]};
const text = "@Echo 请查一下";
const send = () => fireEvent.click(screen.getByRole("button",{name:"发送项目消息"}));
const searches = () => screen.getByRole("button",{name:"公开搜索"});
const keyword = (value:string) => fireEvent.change(screen.getByRole("textbox",{name:"公开搜索词"}),{target:{value}});
const sends: Array<ProjectChatDraft & {clientRequestId:string}> = [];
const lookups: string[] = [];
let committed = false;
beforeEach(() => {
  sends.length = lookups.length = 0;
  committed = false;
  localStorage.clear();
  useProjectsStore.setState({projects:[project],persistError:null,persisting:false,draftPermissions:{}});
  useSessionsStore.setState({independent:[],drafts:{}});
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "project_conversation_snapshot") return {messages:[],experts:[]};
    if (command === "project_conversation_receipt") {
      const id = (args as {clientRequestId:string}).clientRequestId;
      lookups.push(id);
      return committed ? {id:"msg-"+id,text,author:{kind:"human"}} : null;
    }
    if (command === "project_conversation_send") {
      const message = (args as {message:typeof sends[number]}).message;
      sends.push(message);
      throw new Error("发送失败 " + sends.length);
    }
    return null;
  });
});
async function open() {
  const view = render(<ProjectDetailView project={project} models={[{id:"m",label:"默认模型"}]}
    picker={{options:{skills:[],experts:[],connectors:[]},loading:false,error:null}} onBack={vi.fn()} />);
  fireEvent.click(screen.getByRole("button",{name:"项目更多操作"}));
  fireEvent.click(await screen.findByRole("menuitem",{name:"本机讨论"}));
  const input = await screen.findByRole("textbox",{name:"项目消息"});
  if (!input.textContent) fireEvent.change(input,{target:{value:text}});
  return view;
}
it("不变重试保留 ID，修正或撤回公开搜索词时只向 IPC 提交当前授权",async () => {
  await open();
  fireEvent.click(searches());
  keyword(project.name);
  send(); await screen.findByText("发送失败 1");
  send(); await screen.findByText("发送失败 2");
  keyword("TypeScript");
  send(); await screen.findByText("发送失败 3");
  fireEvent.click(searches());
  send(); await screen.findByText("发送失败 4");
  expect(sends.map(s => s.publicKeywords)).toEqual([project.name,project.name,"TypeScript",undefined]);
  expect(sends[1]).toEqual(sends[0]);
  expect(new Set(sends.map(s => s.clientRequestId)).size).toBe(3);
  expect(lookups).toEqual(sends.slice(0,3).map(s => s.clientRequestId));
});
it("丢回执后重新打开，先查原发送 ID，已保存的消息不重复提交",async () => {
  const view = await open();
  send(); await screen.findByText("发送失败 1");
  view.unmount();
  committed = true;
  await open();
  send();
  await waitFor(() => expect(screen.getByRole("textbox",{name:"项目消息"})).toHaveValue(""));
  expect(lookups).toEqual([sends[0].clientRequestId]);
  expect(sends).toHaveLength(1);
});
it("磁盘已满不能保存回执时先保留草稿并阻止提交，重开后可安全发送一次",async () => {
  const view = await open();
  const disk = Storage.prototype.setItem;
  const unavailable = vi.spyOn(Storage.prototype,"setItem").mockImplementation(function(this:Storage,key,value) {
    if (key === "echoagent.drafts.v1") throw new DOMException("磁盘已满","QuotaExceededError");
    disk.call(this,key,value);
  });
  try {
    send();
    expect(await screen.findByText(/发送记录未能保存/)).toBeVisible();
    expect(screen.getByRole("textbox",{name:"项目消息"})).toHaveValue(text);
    expect(sends).toHaveLength(0);
  } finally { unavailable.mockRestore(); }
  view.unmount();
  const stored = JSON.parse(localStorage.getItem("echoagent.drafts.v1")!).data;
  expect(stored["project-chat:p:request"]).toBeUndefined();
  useSessionsStore.setState({drafts:stored});
  await open();
  send();
  await screen.findByText("发送失败 1");
  expect(sends).toHaveLength(1);
});
it("复核授权仅在完整载荷不变时沿用请求标识，旧版和重启回执也不能恢复复核", () => {
  const draft = {text:"请核对",mentionIds:["expert"],replyTo:"source"};
  const grant = {...draft,reviewInput:{revision:1,gatewayRevision:2}};
  const original = prepareProjectChatRequest(grant,undefined);
  const legacy = JSON.stringify({id:original.message.clientRequestId,draft:grant,fingerprint:JSON.stringify(grant)});
  for (const saved of [original.receipt,legacy]) {
    const replay = prepareProjectChatRequest({...draft,reviewInput:{gatewayRevision:2,revision:1}},saved);
    expect(replay.message).toEqual(original.message);
    const withdrawn = prepareProjectChatRequest(draft,saved);
    expect(withdrawn.message).not.toHaveProperty("reviewInput");
    expect(withdrawn.message.clientRequestId).not.toBe(original.message.clientRequestId);
  }
});
