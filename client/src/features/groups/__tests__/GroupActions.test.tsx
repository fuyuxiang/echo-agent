import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { GroupChat } from "../GroupChat";
import { GroupActionsHost } from "../GroupActions";
import { useGroupStore } from "../group-store";
import { groupDelete, groupMetadata, groupList, groupSnapshot, type Group } from "../group-client";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []) }));
vi.mock("@/lib/agent-client", async original => ({ ...await original<typeof import("@/lib/agent-client")>(), agentsList: vi.fn(async () => []) }));
vi.mock("../group-client", async original => ({ ...await original<typeof import("../group-client")>(), groupDelete: vi.fn(), groupMetadata: vi.fn(), groupList: vi.fn(), groupSnapshot: vi.fn() }));
const makeGroup = (id: string): Group => ({id,name:id,localProjectId:"project",goal:"交付",cwd:"/work",sourceSessionId:null,sourceTeamId:null,coordinatorId:"c",members:[],messages:[],works:[],decisions:[],archived:false,pinned:false,paused:false,revision:1,updatedAt:1});
let records: Group[];
beforeEach(() => {
  vi.resetAllMocks(); localStorage.clear(); records=[makeGroup("生命周期验证组")];
  useGroupStore.setState({groups:structuredClone(records),current:structuredClone(records[0]),currentId:records[0].id,loading:false,error:null,drafts:{},outbox:{},readRevisions:{}});
  vi.mocked(groupList).mockImplementation(async () => structuredClone(records));
  vi.mocked(groupSnapshot).mockImplementation(async id => structuredClone(records.find(g => g.id === id)!));
  vi.mocked(groupMetadata).mockImplementation(async (id, patch) => { Object.assign(records.find(g=>g.id===id)!,patch); });
  vi.mocked(groupDelete).mockResolvedValue({sessionIds:[]});
});
afterEach(cleanup);
function ProjectCollaboration() {
  const current = useGroupStore(state => state.current);
  return <>{current && <GroupChat group={current} models={[]} onToast={() => {}} onOpenSettings={() => {}}
    onBack={() => void useGroupStore.getState().select(null)} />}<GroupActionsHost /></>;
}
const mount = () => act(async () => { render(<ProjectCollaboration />); });

it("项目协作重命名失败留在弹窗，重试后保留当前记录", async () => {
  await mount();
  fireEvent.click(screen.getByRole("button",{name:"管理专家团 生命周期验证组"}));
  fireEvent.click(screen.getByRole("menuitem",{name:"重命名"}));
  const dialog=screen.getByRole("dialog");
  fireEvent.change(within(dialog).getByRole("textbox",{name:"专家团名称"}),{target:{value:"新的交付组"}});
  vi.mocked(groupMetadata).mockRejectedValueOnce(new Error("写入失败"));
  fireEvent.click(within(dialog).getByRole("button",{name:"保存名称"}));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("写入失败");
  expect(useGroupStore.getState().currentId).toBe("生命周期验证组");
  fireEvent.click(within(dialog).getByRole("button",{name:"保存名称"}));
  await waitFor(()=>expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByRole("button",{name:"管理专家团 新的交付组"})).toBeVisible();
});

it("项目协作归档可撤销，撤销仅恢复记录", async () => {
  await mount();
  fireEvent.click(screen.getByRole("button",{name:"管理专家团 生命周期验证组"}));
  fireEvent.click(screen.getByRole("menuitem",{name:"归档专家团"}));
  await screen.findByRole("button",{name:"撤销"});
  expect(records[0].archived).toBe(true);
  fireEvent.click(screen.getByRole("button",{name:"撤销"}));
  await waitFor(()=>expect(records[0].archived).toBe(false));
  expect(groupMetadata).toHaveBeenLastCalledWith("生命周期验证组",{archived:false});
});

it("删除失败保留群聊和草稿，重试成功后清理当前选择及持久化草稿", async () => {
  const id="删除失败可重试组"; records=[makeGroup(id)];
  useGroupStore.setState({groups:structuredClone(records),current:structuredClone(records[0]),currentId:id,drafts:{[id]:"正文",[`options:${id}`]:"{}"},outbox:{[id]:"待发送"},readRevisions:{[id]:2}});
  vi.mocked(groupDelete).mockRejectedValueOnce(new Error("尚未确认停止"));
  await mount();
  fireEvent.click(screen.getByRole("button",{name:`管理专家团 ${id}`}));
  fireEvent.click(screen.getByRole("menuitem",{name:"删除专家团…"}));
  const dialog=screen.getByRole("alertdialog");
  expect(dialog).toHaveTextContent("群聊、工作记录、群约定和记忆将永久删除，无法恢复");
  fireEvent.click(within(dialog).getByRole("button",{name:"删除"}));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("尚未确认停止");
  expect(useGroupStore.getState().drafts[id]).toBe("正文");
  expect(screen.getByRole("button",{name:`管理专家团 ${id}`})).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole("button",{name:"删除"}));
  await waitFor(()=>expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(useGroupStore.getState().groups).toHaveLength(0);
  expect(useGroupStore.getState().drafts[id]).toBeUndefined();
  expect(useGroupStore.getState().drafts[`options:${id}`]).toBeUndefined();
  expect(useGroupStore.getState().outbox[id]).toBeUndefined();
  expect(JSON.parse(localStorage.getItem("echoagent.group-drafts.v1")!).data[id]).toBeUndefined();
});

it("菜单支持键盘导航，Escape 返回入口且不会触发全局快捷键", async () => {
  await mount();
  const trigger=screen.getByRole("button",{name:"管理专家团 生命周期验证组"});
  const globalEscape=vi.fn();document.addEventListener("keydown",globalEscape);
  try {
    fireEvent.click(trigger);
    const menu=screen.getByRole("menu");
    fireEvent.keyDown(menu,{key:"End"});
    expect(screen.getByRole("menuitem",{name:"删除专家团…"})).toHaveFocus();
    fireEvent.keyDown(menu,{key:"Escape"});
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();
    expect(globalEscape).not.toHaveBeenCalled();
  } finally {document.removeEventListener("keydown",globalEscape);}
});

it("再次点击项目协作菜单会关闭并归还焦点", async () => {
  await mount();
  const trigger = screen.getByRole("button", { name: "管理专家团 生命周期验证组" });
  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute("aria-controls", screen.getByRole("menu").id);
  fireEvent.pointerDown(trigger);
  fireEvent.click(trigger);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(trigger).toHaveFocus();
});
