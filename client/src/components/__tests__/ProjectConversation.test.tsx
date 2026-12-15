import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  const group: groupClient.Group = {
    id: "project-group", name: "项目协作", goal: "", cwd: "/workspace", sourceSessionId: null, sourceTeamId: null,
    coordinatorId: expert.id, members: [expert], messages: [], works: [work], decisions: [], archived: false,
    pinned: false, paused: false, revision: 1, updatedAt: origin.createdAt,
  };
  const snapshot = vi.spyOn(groupClient, "groupSnapshot").mockResolvedValue(group);
  const previousGroups = useGroupStore.getState().groups;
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
    const complete = { ...group, revision: 2, works: [{ ...work, status: "completed", output: "修复已完成，验证通过。" }] };
    snapshot.mockResolvedValue(complete);
    act(() => { useGroupStore.setState({ groups: [complete] }); });
    expect(await card.findByText("修复已完成，验证通过。")).toBeVisible();
    expect(card.getByText("本次结论")).toBeVisible();
  } finally {
    snapshot.mockRestore();
    act(() => {
      useGroupStore.setState({ groups: previousGroups });
      usePermissionStore.setState({ queues: previousPermissions });
    });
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
  fireEvent.click(screen.getByRole("button", { name: "消息 · 原始讨论" }));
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
  fireEvent.click(screen.getByRole("button", { name: "消息 · 已撤回消息" }));
  expect(screen.getByText("消息已撤回", { exact: true }).closest("article")).toHaveFocus();

  rerender(<Conversation messages={[current]} currentUserId="colleague" onEditMessage={edit} onRetractMessage={retract} />);
  fireEvent.click(screen.getByRole("button", { name: "操作 周宁 的消息" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));
  expect(edit).toHaveBeenCalledWith(current);
});
