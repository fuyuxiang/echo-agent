import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { readProjectChatComposition, type ProjectChatMessage } from "@/lib/project-conversation";
import { ProjectConversation, type ProjectConversationProps } from "../ProjectConversation";
import { ThemeProvider } from "../ThemeProvider";
import * as groupClient from "@/features/groups/group-client";
import { useGroupStore } from "@/features/groups/group-store";
import { usePermissionStore } from "@/stores/permission-store";

const members: ProjectConversationProps["members"] = [
  { id: "echo", name: "Echo", kind: "echo" },
  { id: "qa-review", name: "顾问", kind: "expert" },
  { id: "legal-review", name: "顾问", kind: "expert" },
];

const origin: ProjectChatMessage = {
  id: "topic", sequence: 1, text: "请核对本轮交付标准", createdAt: 1796079410000,
  author: { name: "周宁", id: "colleague", kind: "human" },
};

function Conversation(props: Partial<ProjectConversationProps>) {
  const [draft, setDraft] = useState(props.draft ?? "");
  return <ProjectConversation messages={[]} members={members} canSend onSend={vi.fn()} {...props}
    draft={draft} onDraftChange={setDraft} />;
}

it("项目消息框恢复多行草稿后随编辑增减高度，发送清空时回到默认高度", async () => {
  // scrollHeight cannot shrink below the field's current height.
  const height = vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLTextAreaElement) {
    return Math.max(56, this.value.split("\n").length * 24, parseFloat(this.style.height) || 0);
  });
  try {
    render(<Conversation draft={"一\n二\n三"} />);
    const input = screen.getByRole("textbox", { name: "项目消息" }) as HTMLTextAreaElement;
    expect(input.style.height).toBe("72px");
    expect(input.rows).toBe(1);
    fireEvent.change(input, { target: { value: "短消息" } });
    expect(input.style.height).toBe("56px");
    fireEvent.change(input, { target: { value: "一\n二\n三\n四" } });
    expect(input.style.height).toBe("96px");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(input).toHaveValue(""));
    expect(input.style.height).toBe("56px");
  } finally {
    height.mockRestore();
  }
});

it("项目群分栏调宽后按新换行高度收起输入框并保留选区", () => {
  let resize!: (width: number) => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      if (target instanceof HTMLTextAreaElement) {
        resize = width => this.callback([{ contentRect: { width } } as ResizeObserverEntry], this);
      }
    }
    unobserve() {}
    disconnect() {}
  });
  try {
    render(<Conversation draft={"长消息".repeat(30)} />);
    const input = screen.getByRole("textbox", { name: "项目消息" }) as HTMLTextAreaElement;
    let height = 144;
    Object.defineProperty(input, "scrollHeight", { get: () => height });
    act(() => resize(320));
    expect(input.style.height).toBe("144px");
    input.setSelectionRange(3, 9);
    height = 72;
    act(() => resize(640));
    expect(input.style.height).toBe("72px");
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 9]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("系统发布消息保留独立引用，同一成果只显示一个可打开的文件入口", () => {
  const open = vi.fn();
  render(<Conversation onOpenAttachment={open} messages={[{
    ...origin, author: { id: "system", kind: "system", name: "项目动态" }, text: "已发布任务成果",
    attachments: [{ id: "report", title: "验收.md", version: 2 }],
    references: [{ kind: "document", id: "report", title: "验收.md" }, { kind: "document", id: "evidence", title: "引用资料" }],
  }]} />);
  expect(screen.getAllByRole("button", { name: /验收.md/ })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "查看文档 验收.md 版本 2" }));
  expect(open).toHaveBeenCalledWith("report");
  expect(screen.getByText(/文档 · 引用资料/)).toBeVisible();
});

it.each([false, true])("多位专家仅在明确发起协作时派工 %s", async collaborate => {
  const onSend = vi.fn().mockResolvedValue(undefined);
  const members = [{ id: "a", name: "小张", kind: "expert" as const }, { id: "b", name: "小李", kind: "expert" as const }];
  const text = "@小张 @小李 请检查清单，有什么问题？";
  render(<Conversation members={members} collaborationEnabled onSend={onSend} draft={text} />);
  fireEvent.click(screen.getByRole("button", {name: collaborate ? "发起协作" : "发送项目消息"}));
  await waitFor(() => expect(onSend).toHaveBeenCalledWith({text, mentionIds:["a","b"], ...(collaborate ? {collaborate:true} : {})}));
});

it("shows the group approval and eventual result under the message that launched it", async () => {
  const assignment: ProjectChatMessage = {
    ...origin,
    id: "assignment",
    text: "让开发专家修复，让测试专家验证",
    collaboration: { groupId: "project-group", state: "done" },
  };
  const expert = {
    id: "dev", name: "开发专家", expert: "开发专家", role: "修复", modelId: "local/test",
    sessionId: "dev-session", discussionSessionId: null, generation: 0,
  };
  const work = {
    id: "work", rootId: assignment.id, parentId: null, continuationOf: null, memberId: expert.id,
    prompt: "修复项目问题", status: "running", discussion: false, sessionId: expert.sessionId,
    output: "", error: null, tokens: 0, createdAt: origin.createdAt,
  };
  const tool = { toolCallId: "project-read", title: "读取当前交付记录", kind: "read_file", status: "in_progress", content: [] };
  const toolMessage: groupClient.GroupMessage = {
    id: "tool-message", seq: 1, kind: "assistant", text: "", memberId: expert.id, createdAt: origin.createdAt,
    workId: work.id, replyTo: null, attachments: [], toolCalls: [tool],
  };
  const group: groupClient.Group = {
    id: "project-group", name: "项目协作", goal: "", cwd: "/workspace", sourceSessionId: null, sourceTeamId: null,
    coordinatorId: expert.id, members: [expert], messages: [toolMessage], works: [work], decisions: [], archived: false,
    pinned: false, paused: false, revision: 1, updatedAt: origin.createdAt,
  };
  const snapshot = vi.spyOn(groupClient, "groupSnapshot").mockResolvedValue(group);
  const list = vi.spyOn(groupClient, "groupList").mockRejectedValue(new Error("目录暂时离线"));
  const { groups: previousGroups, error: previousError, snapshotChanges: previousChanges } = useGroupStore.getState();
  const previousPermissions = usePermissionStore.getState().queues;
  try {
    usePermissionStore.getState().request({
      requestId: "group-permission", sessionId: "dev-session", toolCallId: "write", toolKind: "edit",
      title: "更新项目文件", options: [{ optionId: "allow", kind: "allow", title: "允许" }],
    });
    render(<ThemeProvider><Conversation messages={[origin, assignment]} /></ThemeProvider>);
    const card = within(screen.getByText(assignment.text).closest("article")!);
    expect(await card.findByText("开发专家 需要你处理")).toBeVisible();
    expect(card.getByRole("button", { name: "允许一次" })).toBeVisible();
    expect(card.getByRole("button", { name: "停止协作" })).toBeVisible();
    fireEvent.click(card.getByText("查看分工与执行记录"));
    fireEvent.click(await card.findByRole("button", { name: /读取当前交付记录/ }));
    expect(card.getByRole("heading", { name: "读取当前交付记录" })).toBeVisible();

    snapshot.mockRejectedValueOnce(new Error("协作快照暂时离线"));
    await act(async () => { await useGroupStore.getState().refresh([group.id]); });
    expect(await card.findByRole("alert")).toHaveTextContent("协作快照暂时离线");

    const finishedTool = {
      ...tool, status: "completed", content: [{ type: "content", content: { type: "text", text: "已读取当前文件" } }],
    };
    const complete = {
      ...group, revision: 2, works: [{ ...work, status: "completed", output: "修复已完成，验证通过。" }],
      messages: [{ ...toolMessage, toolCalls: [finishedTool] }],
    };
    snapshot.mockResolvedValue(complete);
    const reads = snapshot.mock.calls.length;
    await act(async () => { await useGroupStore.getState().refresh([group.id]); });
    expect(await card.findByText("修复已完成，验证通过。")).toBeVisible();
    expect(card.getByText("本次结论")).toBeVisible();
    expect(card.getByText("已读取当前文件")).toBeVisible();
    expect(card.queryByRole("alert")).not.toBeInTheDocument();
    expect(snapshot).toHaveBeenCalledTimes(reads + 1);
    expect(useGroupStore.getState().error).toBe("目录暂时离线");

    let finishEarlier!: (groups: groupClient.Group[]) => void;
    let finishLatest!: (groups: groupClient.Group[]) => void;
    list.mockImplementationOnce(() => new Promise(resolve => { finishEarlier = resolve; }));
    list.mockImplementationOnce(() => new Promise(resolve => { finishLatest = resolve; }));
    const moreRecent = { ...complete, revision: 3, works: [{ ...complete.works[0], output: "终态在目录等待期间到达。" }] };
    const latest = { ...moreRecent, revision: 4, works: [{ ...moreRecent.works[0], output: "下一条终态已送达。" }] };
    const beforePending = snapshot.mock.calls.length;
    snapshot.mockResolvedValue(moreRecent);
    let earlier!: Promise<void>;
    await act(async () => { earlier = useGroupStore.getState().refresh([group.id]); });
    expect(await card.findByText("终态在目录等待期间到达。")).toBeVisible();
    expect(snapshot).toHaveBeenCalledTimes(beforePending + 1);

    snapshot.mockResolvedValue(latest);
    let newer!: Promise<void>;
    await act(async () => { newer = useGroupStore.getState().refresh([group.id]); });
    expect(await card.findByText("下一条终态已送达。")).toBeVisible();
    expect(snapshot).toHaveBeenCalledTimes(beforePending + 2);
    snapshot.mockRejectedValue(new Error("目录返回不应发起快照读取"));
    await act(async () => { finishLatest([latest]); await newer; });
    await act(async () => { finishEarlier([moreRecent]); await earlier; });
    expect(snapshot).toHaveBeenCalledTimes(beforePending + 2);
    expect(card.getByText("下一条终态已送达。")).toBeVisible();
    expect(card.queryByRole("alert")).not.toBeInTheDocument();
    expect(useGroupStore.getState().groups).toEqual([latest]);

    let finishSnapshot!: (group: groupClient.Group) => void;
    let finishFirstList!: (groups: groupClient.Group[]) => void;
    let finishSecondList!: (groups: groupClient.Group[]) => void;
    const covered = { ...latest, revision: 6, works: [{ ...latest.works[0], output: "在途读取已包含更新。" }] };
    list.mockImplementationOnce(() => new Promise(resolve => { finishFirstList = resolve; }));
    list.mockImplementationOnce(() => new Promise(resolve => { finishSecondList = resolve; }));
    snapshot.mockImplementationOnce(() => new Promise(resolve => { finishSnapshot = resolve; }));
    const beforeOverlap = snapshot.mock.calls.length;
    let firstList!: Promise<void>;
    let secondList!: Promise<void>;
    await act(async () => { firstList = useGroupStore.getState().refresh([group.id]); });
    await act(async () => { secondList = useGroupStore.getState().refresh([group.id]); });
    expect(snapshot).toHaveBeenCalledTimes(beforeOverlap + 1);
    await act(async () => { finishFirstList([latest]); await firstList; });
    await act(async () => { finishSecondList([covered]); await secondList; });
    await act(async () => { finishSnapshot(covered); });
    expect(await card.findByText("在途读取已包含更新。")).toBeVisible();
    expect(snapshot).toHaveBeenCalledTimes(beforeOverlap + 1);
    expect(card.queryByRole("alert")).not.toBeInTheDocument();

    let finishAheadList!: (groups: groupClient.Group[]) => void;
    const immediate = { ...covered, revision: 7, works: [{ ...covered.works[0], output: "先读取到第七版。" }] };
    const ahead = { ...immediate, revision: 8, works: [{ ...immediate.works[0], output: "目录已证实存在第八版。" }] };
    list.mockImplementationOnce(() => new Promise(resolve => { finishAheadList = resolve; }));
    snapshot.mockResolvedValueOnce(immediate).mockResolvedValueOnce(ahead);
    const beforeAhead = snapshot.mock.calls.length;
    let reading!: Promise<void>;
    await act(async () => { reading = useGroupStore.getState().refresh([group.id]); });
    expect(await card.findByText("先读取到第七版。")).toBeVisible();
    expect(snapshot).toHaveBeenCalledTimes(beforeAhead + 1);
    await act(async () => { finishAheadList([ahead]); await reading; });
    expect(await card.findByText("目录已证实存在第八版。")).toBeVisible();
    expect(snapshot).toHaveBeenCalledTimes(beforeAhead + 2);

    let finishOldListing!: (groups: groupClient.Group[]) => void;
    const alreadyShown = { ...ahead, revision: 9, works: [{ ...ahead.works[0], output: "卡片已经显示第九版。" }] };
    list.mockImplementationOnce(() => new Promise(resolve => { finishOldListing = resolve; }));
    list.mockResolvedValueOnce([alreadyShown]);
    snapshot.mockResolvedValueOnce(alreadyShown);
    snapshot.mockRejectedValue(new Error("另一个专家团的事件无需重读已覆盖的卡片"));
    let oldListing!: Promise<void>;
    await act(async () => { oldListing = useGroupStore.getState().refresh([group.id]); });
    expect(await card.findByText("卡片已经显示第九版。")).toBeVisible();
    const beforeUnrelated = snapshot.mock.calls.length;
    await act(async () => { await useGroupStore.getState().refresh(["unrelated-group-event"]); });
    await act(async () => { finishOldListing([ahead]); await oldListing; });
    expect(snapshot).toHaveBeenCalledTimes(beforeUnrelated);
    expect(card.getByText("卡片已经显示第九版。")).toBeVisible();
    expect(card.queryByRole("alert")).not.toBeInTheDocument();

    let finishDeletedSnapshot!: (group: groupClient.Group) => void;
    snapshot.mockImplementationOnce(() => new Promise(resolve => { finishDeletedSnapshot = resolve; }));
    snapshot.mockRejectedValue(new Error("专家团不存在"));
    await act(async () => { await useGroupStore.getState().refresh([group.id]); });
    const beforeDeleted = snapshot.mock.calls.length;
    await act(async () => { useGroupStore.getState().forget(group.id); });
    expect(await card.findByText("协作记录已删除")).toBeVisible();
    await act(async () => { finishDeletedSnapshot(group); });
    expect(card.getByText("协作记录已删除")).toBeVisible();
    expect(card.queryByText("卡片已经显示第九版。")).not.toBeInTheDocument();
    expect(card.queryByRole("button", { name: "停止协作" })).not.toBeInTheDocument();
    expect(card.queryByRole("heading", { name: "读取当前交付记录" })).not.toBeInTheDocument();
    expect(snapshot).toHaveBeenCalledTimes(beforeDeleted);
  } finally {
    snapshot.mockRestore();
    list.mockRestore();
    act(() => {
      useGroupStore.setState({ groups: previousGroups, error: previousError, snapshotChanges: previousChanges });
      usePermissionStore.setState({ queues: previousPermissions });
    });
  }
});

it("删除协作卡时，在途拒绝不会启动已排队的快照", async () => {
  const groupId = "group-deleted-with-queued-snapshot";
  const launch: ProjectChatMessage = {
    ...origin, id: "deleted-card", text: "删除前等待协作", collaboration: { groupId, state: "done" },
  };
  let reject!: (reason: Error) => void;
  const snapshot = vi.spyOn(groupClient, "groupSnapshot").mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  snapshot.mockRejectedValue(new Error("专家团不存在"));
  const list = vi.spyOn(groupClient, "groupList").mockResolvedValue([]);
  const { groups, error, snapshotChanges, directoryGeneration } = useGroupStore.getState();
  try {
    render(<ThemeProvider><Conversation messages={[launch]} /></ThemeProvider>);
    const card = within(screen.getByText(launch.text).closest("article")!);
    await waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1));
    await act(async () => { await useGroupStore.getState().refresh([groupId]); });
    expect(snapshot).toHaveBeenCalledTimes(1);
    await act(async () => {
      useGroupStore.getState().forget(groupId);
      reject(new Error("在途快照暂时不可读"));
      await Promise.resolve();
    });
    expect(await card.findByText("协作记录已删除")).toBeVisible();
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(card.queryByRole("alert")).not.toBeInTheDocument();
  } finally {
    snapshot.mockRestore();
    list.mockRestore();
    act(() => useGroupStore.setState({ groups, error, snapshotChanges, directoryGeneration }));
  }
});

it("routes a same-name expert through the selected stable identity and captures attachments", async () => {
  const onSend = vi.fn().mockResolvedValue(undefined);
  render(<Conversation onSend={onSend} selectedAttachments={[{ id: "spec-v2", title: "验收要求" }]}
    memberDetails={{ "qa-review": "测试验证", "legal-review": "合同审核" }} />);
  const input = screen.getByRole("textbox", { name: "项目消息" });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "@顾" } });
  expect(screen.getAllByRole("option")).toHaveLength(2);
  expect(screen.getByRole("option", { name: /合同审核/ })).toBeInTheDocument();
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input).toHaveValue("@顾问 ");
  expect(onSend).not.toHaveBeenCalled();

  fireEvent.change(input, { target: { value: "@顾问 请核对合同" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(input).toHaveValue(""));
  expect(onSend).toHaveBeenCalledWith({ text: "@顾问 请核对合同", mentionIds: ["legal-review"], attachmentIds: ["spec-v2"] });
});

it("preserves the draft after failed delivery and retains an explicit reply reference on retry", async () => {
  const onSend = vi.fn().mockRejectedValueOnce(new Error("网络连接中断")).mockResolvedValue(undefined);
  render(<Conversation onSend={onSend} messages={[origin]} />);
  fireEvent.click(screen.getByRole("button", { name: "操作 周宁 的消息" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "引用回复" }));
  expect(screen.getByText("回复 周宁 · 请核对本轮交付标准")).toBeInTheDocument();
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "@Echo 请查证" } });
  fireEvent.click(screen.getByRole("button", { name: "发送项目消息" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("网络连接中断");
  expect(input).toHaveValue("@Echo 请查证");

  fireEvent.click(screen.getByRole("button", { name: "发送项目消息" }));
  await waitFor(() => expect(input).toHaveValue(""));
  expect(onSend.mock.calls).toEqual([
    [{ text: "@Echo 请查证", mentionIds: ["echo"], replyTo: "topic" }],
    [{ text: "@Echo 请查证", mentionIds: ["echo"], replyTo: "topic" }],
  ]);
});

it("does not erase a newer draft with identical text when an earlier send finishes", async () => {
  let acknowledge!: () => void;
  const pending = new Promise<void>(resolve => { acknowledge = resolve; });
  render(<Conversation draft="请确认" onSend={() => pending} />);
  const input = screen.getByRole("textbox", { name: "项目消息" });
  fireEvent.click(screen.getByRole("button", { name: "发送项目消息" }));
  fireEvent.change(input, { target: { value: "下一条" } });
  fireEvent.change(input, { target: { value: "请确认" } });
  await act(async () => acknowledge());
  expect(input).toHaveValue("请确认");
});

it("restores the quoted source and the selected same-name expert after remount", async () => {
  const onSend = vi.fn().mockResolvedValue(undefined);
  let saved: string | undefined;
  const view = render(<Conversation messages={[origin]} onCompositionChange={value => { saved = JSON.stringify(value); }} />);
  fireEvent.click(screen.getByRole("button", { name: "操作 周宁 的消息" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "引用回复" }));
  const input = screen.getByRole("textbox", { name: "项目消息" });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "@顾" } });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  const draft = "@顾问 ";
  expect(input).toHaveValue(draft);
  view.unmount();

  render(<Conversation messages={[origin]} onSend={onSend} draft={draft} composition={readProjectChatComposition(saved, draft)} />);
  expect(screen.getByText("回复 周宁 · 请核对本轮交付标准")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "发送项目消息" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledWith({ text: "@顾问", mentionIds: ["legal-review"], replyTo: origin.id }));
});

it("opens the same document version from a card and can locate its quoted source", async () => {
  const onOpenAttachment = vi.fn();
  const answer: ProjectChatMessage = {
    id: "answer", sequence: 2, text: "**验收口径**已更新", createdAt: origin.createdAt + 5000,
    author: members[0], replyTo: origin.id,
    attachments: [{ id: "spec-v2", title: "验收要求.md", version: 2 }],
    references: [{ kind: "message", id: origin.id, title: "原始讨论" }],
  };
  render(<Conversation messages={[origin, answer]} onOpenAttachment={onOpenAttachment} />);
  expect(screen.getByText("验收口径").tagName).toBe("STRONG");
  fireEvent.click(screen.getByRole("button", { name: /验收要求.md 版本 2/ }));
  expect(onOpenAttachment).toHaveBeenCalledWith("spec-v2");
  fireEvent.click(screen.getByRole("button", { name: "周宁 · " + origin.text }));
  expect(screen.getByText(origin.text).closest("article")).toHaveFocus();
});

it("acknowledges the latest message after a missing history link", async () => {
  const onReadLatest = vi.fn();
  const onOpenMessage = vi.fn().mockResolvedValue(false);
  const answer = { ...origin, sequence: 2, replyTo: "unavailable" };
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const view = render(<Conversation messages={[answer]} onOpenMessage={onOpenMessage} onReadLatest={onReadLatest} />);
  try {
    const viewport = screen.getByRole("region", { name: "项目消息记录" });
    Object.defineProperty(viewport, "clientHeight", { value: 280, configurable: true });
    fireEvent.click(screen.getByRole("button", { name: "查看原消息" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("来源消息已移除");
    onReadLatest.mockClear();
    fireEvent.scroll(viewport);
    expect(onReadLatest).toHaveBeenCalledWith(2);
  } finally {
    view.unmount();
    focus.mockRestore();
  }
});

it("separates edit from moderation and hides withdrawn text across the transcript", () => {
  const edit = vi.fn();
  const retract = vi.fn();
  const current = { ...origin, revision: 2 };
  const withdrawn: ProjectChatMessage = {
    ...origin, id: "old", sequence: 0, text: "此前的敏感内容", retracted: true, revision: 3,
    attachments: [{ id: "old-file", title: "此前的附件" }],
  };
  const reply: ProjectChatMessage = {
    ...origin, id: "answer", sequence: 2, author: members[0], replyTo: withdrawn.id, text: "请查阅当前版本。",
    references: [{ id: withdrawn.id, title: withdrawn.text, kind: "message" }],
  };
  const { rerender } = render(<Conversation messages={[withdrawn, current, reply]} canModerate currentUserId="moderator"
    onEditMessage={edit} onRetractMessage={retract} />);
  expect(screen.queryByText("此前的敏感内容")).not.toBeInTheDocument();
  expect(screen.queryByText("此前的附件")).not.toBeInTheDocument();
  expect(screen.getByText("已编辑")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "操作 周宁 的消息" }));
  expect(screen.queryByRole("menuitem", { name: "编辑消息" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("menuitem", { name: "撤回消息" }));
  expect(retract).toHaveBeenCalledWith(current);
  fireEvent.click(screen.getByRole("button", { name: "周宁 · 消息已撤回" }));
  expect(screen.getByText("消息已撤回", { exact: true }).closest("article")).toHaveFocus();

  rerender(<Conversation messages={[current]} currentUserId="colleague" onEditMessage={edit} onRetractMessage={retract} />);
  fireEvent.click(screen.getByRole("button", { name: "操作 周宁 的消息" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));
  expect(edit).toHaveBeenCalledWith(current);
});

it("groups @ choices, respects IME confirmation and sends only the chosen human id", async () => {
  const onSend = vi.fn().mockResolvedValue(undefined);
  const onPlanTasks = vi.fn();
  render(<Conversation onSend={onSend} onPlanTasks={onPlanTasks} members={[...members, origin.author]} />);
  const input = screen.getByRole("textbox");
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "你好，@" } });
  const options = screen.getAllByRole("option");
  expect(options.map(row => row.querySelector("strong")?.textContent)).toEqual(["Echo", "周宁", "顾问", "顾问"]);
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input).toHaveValue("你好，@");
  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input).toHaveValue("你好，@周宁 ");
  fireEvent.change(input, { target: { value: "你好，@周宁 请整理任务分工。" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onSend).toHaveBeenCalledWith({ mentionIds: ["colleague"], text: "你好，@周宁 请整理任务分工。" });
  expect(onPlanTasks).not.toHaveBeenCalled();
  await waitFor(() => expect(input).toHaveValue(""));
});

it("does not silently redirect a selected expert to a namesake after a roster change", async () => {
  const onSend = vi.fn();
  const view = render(<Conversation onSend={onSend} draft="保留草稿" mentionRequest={{ member: members[2], sequence: 1 }} />);
  expect(screen.getByRole("textbox")).toHaveValue("保留草稿 @顾问 ");
  view.rerender(<Conversation onSend={onSend} members={members.slice(0, 2)} />);
  fireEvent.click(screen.getByRole("button", { name: "发送项目消息" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("已不可用");
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "移除提及 @顾问" }));
  expect(screen.getByRole("textbox")).toHaveValue("保留草稿 ");
});

it("keeps explicit task references in a separate composition and verifies the id again before sending", async () => {
  const onSend = vi.fn().mockResolvedValue(undefined);
  const task = { id: "t1", title: "核对预算" };
  let saved: string | undefined;
  const view = render(<Conversation taskOptions={[task]} onCompositionChange={value => { saved = JSON.stringify(value); }} />);
  fireEvent.click(screen.getByRole("button", { name: "引用任务" }));
  fireEvent.change(screen.getByRole("combobox", { name: "选择引用任务" }), { target: { value: task.id } });
  expect(readProjectChatComposition(saved, "")?.taskIds).toEqual([task.id]);
  expect(readProjectChatComposition(saved, "其他草稿")).toBeUndefined();
  view.unmount();
  const restored = render(<Conversation onSend={onSend} composition={readProjectChatComposition(saved, "")} />);
  fireEvent.click(screen.getByRole("button", { name: "发送项目消息" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("任务已移除或无权访问");
  expect(onSend).not.toHaveBeenCalled();
  restored.rerender(<Conversation onSend={onSend} taskOptions={[task]} />);
  fireEvent.click(screen.getByRole("button", { name: "发送项目消息" }));
  expect(onSend).toHaveBeenCalledWith({ text: "", mentionIds: [], references: [{ ...task, kind: "task" }] });
  await waitFor(() => expect(screen.queryByText(task.title)).toBeNull());
});

it("extracts selected messages in chronological order without including unrelated draft files or withdrawn history", async () => {
  const plan = vi.fn();
  const second = { ...origin, sequence: 2, id: "answer", author: members[0], text: "我建议补充发票" };
  const hidden = { ...origin, id: "old", sequence: 3, retracted: true, text: "已撤回" };
  render(<Conversation messages={[origin, second, hidden]} selectedAttachments={[{ id: "other", title: "草稿附件" }]}
    draft="未发送的讨论" onPlanTasks={plan} />);
  fireEvent.click(screen.getByRole("button", { name: "操作 Echo 的消息" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "多选提取任务" }));
  expect(screen.getAllByRole("checkbox")).toHaveLength(2);
  fireEvent.click(screen.getByRole("checkbox", { name: /请核对本轮交付标准/ }));
  fireEvent.click(screen.getByRole("button", { name: "提取任务" }));
  await waitFor(() => expect(screen.queryByText("取消多选")).toBeNull());
  expect(plan).toHaveBeenCalledWith([origin, second]);
  expect(screen.getByRole("textbox")).toHaveValue("未发送的讨论");
  expect(screen.getByText("草稿附件")).toBeVisible();
});

it("does not plan from a stale selected revision or display a retracted task card", async () => {
  const plan = vi.fn();
  const message: ProjectChatMessage = { ...origin, revision: 1, references: [{ kind: "task", id: "x", title: "任务" }] };
  const props = { onPlanTasks: plan, renderTaskCard: (id: string) => <button>处理任务 {id}</button> };
  const view = render(<Conversation {...props} messages={[message]} />);
  expect(screen.getByRole("button", { name: "处理任务 x" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "操作 周宁 的消息" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "多选提取任务" }));
  view.rerender(<Conversation {...props} messages={[{ ...message, revision: 2, retracted: true }]} />);
  expect(screen.queryByText("处理任务 x")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "提取任务" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("重新选择");
  expect(plan).not.toHaveBeenCalled();
});

it.each(["@Echo 提取本次会议待办", "@Echo总结刚才讨论并分配任务", "两份材料都要评审。请整理任务分工。"])(
  "routes an explicit proposal request once with only the selected discussion scope %s", async text => {
    const onSend = vi.fn();
    const onPlanTasks = vi.fn().mockResolvedValue(undefined);
    const hidden = { ...origin, id: "old", sequence: 2, retracted: true };
    render(<Conversation messages={[origin, hidden]} draft={text} onSend={onSend} onPlanTasks={onPlanTasks} />);
    const input = screen.getByRole("textbox");
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(input).toHaveValue(""));
    expect(onPlanTasks).toHaveBeenCalledTimes(1);
    expect(onPlanTasks).toHaveBeenCalledWith([origin], { text, mentionIds: text.includes("@Echo") ? ["echo"] : [] });
    expect(onSend).not.toHaveBeenCalled();
  },
);

it("keeps an ordinary @Echo question out of assignment mode", async () => {
  const onSend = vi.fn().mockResolvedValue(undefined);
  const onPlanTasks = vi.fn();
  render(<Conversation messages={[origin]} onSend={onSend} onPlanTasks={onPlanTasks} draft="@Echo 不要创建任务，请解释当前方案。" />);
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
  await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue(""));
  expect(onPlanTasks).not.toHaveBeenCalled();
  expect(onSend).toHaveBeenCalledTimes(1);
});

it("links a task through an explicit reply, then removes the secondary link when that reply is withdrawn", async () => {
  const onSend = vi.fn().mockResolvedValue(undefined);
  const task = { id: "t1", title: "核对预算" };
  const props = { onSend, taskOptions: [task], renderTaskCard: (id: string) => <button>打开任务 {id}</button> };
  const view = render(<Conversation {...props} messages={[origin]} />);
  fireEvent.click(screen.getByRole("button", { name: "操作 周宁 的消息" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "关联已有任务" }));
  fireEvent.change(screen.getByRole("combobox", { name: "选择引用任务" }), { target: { value: task.id } });
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "发送项目消息" }));
  const references = [{ ...task, kind: "task" as const }];
  expect(onSend).toHaveBeenCalledWith({ text: "", mentionIds: [], replyTo: origin.id, references });
  await waitFor(() => expect(screen.queryByRole("button", { name: "取消引用回复" })).toBeNull());
  const link = { ...origin, text: "", sequence: 2, id: "second", replyTo: origin.id, references };
  view.rerender(<Conversation {...props} messages={[origin, link]} />);
  expect(within(screen.getByText(origin.text).closest("article")!).getByText("打开任务 t1")).toBeVisible();
  view.rerender(<Conversation {...props} messages={[origin, { ...link, retracted: true }]} />);
  expect(screen.queryByText("打开任务 t1")).toBeNull();
});

it("选中的 @Echo 只在正文高亮，退格一次连同自动空格删除，保留附件", async () => {
  const user = userEvent.setup();
  const onSend = vi.fn();
  const { container } = render(<Conversation onSend={onSend}
    selectedAttachments={[{ id: "spec", title: "需求说明" }]} />);
  const input = screen.getByRole("textbox", { name: "项目消息" });
  await user.type(input, "请看 @Ec{Enter}");
  expect(input).toHaveValue("请看 @Echo ");
  expect(screen.queryByRole("button", { name: "移除提及 @Echo" })).toBeNull();
  expect(container.querySelector("mark")).toHaveTextContent("@Echo");
  expect(screen.queryByRole("button", { name: "交给 Echo 执行" })).toBeNull();
  await user.keyboard("{Backspace}");
  expect(input).toHaveValue("请看 ");
  expect(screen.queryByRole("button", { name: "交给 Echo 执行" })).toBeNull();
  await user.keyboard("{Enter}");
  expect(onSend).toHaveBeenCalledWith({ text: "请看", mentionIds: [], attachmentIds: ["spec"] });
});

it.each([
  [8, 8, "Backspace"], [3, 3, "Delete"], [5, 5, "Backspace"], [4, 7, "Delete"],
] as const)("局部删除 @Echo 时保留两侧正文和其他提及 (%i, %i, %s)", async (start, end, key) => {
  const user = userEvent.setup();
  const { container } = render(<Conversation draft="前文，@Echo你好 @echo! a@Echo @Echoes" />);
  const input = screen.getByRole("textbox") as HTMLTextAreaElement;
  await user.click(input);
  expect(Array.from(container.querySelectorAll("mark"), node => node.textContent)).toEqual(["@Echo", "@echo"]);
  input.setSelectionRange(start, end);
  await user.keyboard(`{${key}}`);
  expect(input).toHaveValue("前文，你好 @echo! a@Echo @Echoes");
  expect(input.selectionStart).toBe(3);
});

it("输入法组字时退格不扩展选区", () => {
  render(<Conversation draft="@Echo" />);
  const input = screen.getByRole("textbox") as HTMLTextAreaElement;
  input.setSelectionRange(5, 5);
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: "Backspace" });
  expect([input.selectionStart, input.selectionEnd]).toEqual([5, 5]);
  fireEvent.compositionEnd(input);
});

it("选择提及后保留用户新选区，替换草稿时不重复插入名字", () => {
  render(<Conversation />);
  const input = screen.getByRole("textbox", { name: "项目消息" }) as HTMLTextAreaElement;
  act(() => input.focus());
  fireEvent.change(input, { target: { value: "@Ec" } });
  const callbacks: FrameRequestCallback[] = [];
  const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => callbacks.push(callback));
  try {
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("@Echo ");
    input.select();
    act(() => callbacks.forEach(callback => callback(0)));
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
  } finally {
    frame.mockRestore();
  }
});
