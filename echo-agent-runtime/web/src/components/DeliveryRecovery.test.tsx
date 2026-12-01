import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DeliveryRecovery } from "./DeliveryRecovery";
import { ConfirmProvider } from "./ConfirmDialog";
import * as api from "../lib/api";

const delivery = { event_id: "reply:one", channel: "dingtalk", chat_id: "room", status: "unknown",
  preview: "报告正文", attachments: 1, confirmed_parts: 2, unknown_parts: 1 };

function setup(message = delivery) {
  let recovered = false;
  const fetch = vi.spyOn(api, "apiFetch").mockImplementation(async (_path, options) => {
    if (options?.method === "POST") { recovered = true; return { success: true } as never; }
    return { durable: true, messages: recovered ? [] : [message] } as never;
  });
  render(<ConfirmProvider><DeliveryRecovery /></ConfirmProvider>);
  return fetch;
}

afterEach(() => vi.restoreAllMocks());

describe("投递恢复", () => {
  it("未知发送必须先核对，取消核对不会重发", async () => {
    const fetch = setup();
    fireEvent.click(await screen.findByRole("button", { name: "继续发送未送达的内容" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("避免接收人收到重复内容");
    expect(fetch.mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(fetch.mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
  });

  it("确认未送达后只提交一次恢复，完成后刷新列表", async () => {
    const fetch = setup();
    fireEvent.click(await screen.findByRole("button", { name: "继续发送未送达的内容" }));
    fireEvent.click(screen.getByRole("button", { name: "已核对未送达，继续发送" }));
    await screen.findByText("暂无需要处理的投递");
    const posts = fetch.mock.calls.filter(([, options]) => options?.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0][0]).toBe("/deliveries/reply%3Aone/recover");
    expect(JSON.parse(String(posts[0][1]?.body))).toMatchObject({ action: "retry", confirmed_not_delivered: true });
  });

  it("整封邮件结果未知时也要求确认，并可登记已收到", async () => {
    const fetch = setup({ ...delivery, channel: "email", attachments: 0, confirmed_parts: 0, unknown_parts: 0 });
    expect(await screen.findByText("发送结果未知，需要核对后处理。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "已核对收到完整消息" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "继续发送未送达的内容" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(fetch.mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "已核对未送达，继续发送" }));
    await screen.findByText("暂无需要处理的投递");
    const post = fetch.mock.calls.find(([, options]) => options?.method === "POST")!;
    expect(JSON.parse(String(post[1]?.body))).toMatchObject({ action: "retry", confirmed_not_delivered: true });
  });

  it("确认完整收到时只登记结果，不请求重发", async () => {
    const fetch = setup();
    fireEvent.click(await screen.findByRole("button", { name: "已核对收到完整消息" }));
    fireEvent.click(screen.getByRole("button", { name: "已核对完整收到" }));
    await waitFor(() => expect(fetch.mock.calls.some(([, options]) => options?.method === "POST")).toBe(true));
    const post = fetch.mock.calls.find(([, options]) => options?.method === "POST")!;
    expect(JSON.parse(String(post[1]?.body))).toMatchObject({ action: "confirm_delivery", confirmed_delivered: true });
  });

  it("发送中的记录不能触发重试", async () => {
    setup({ ...delivery, status: "retrying" });
    expect(await screen.findByRole("button", { name: "继续发送未送达的内容" })).toBeDisabled();
  });

  it("微信会话不可用时明确说明恢复动作，禁用重复重试", async () => {
    setup({ ...delivery, status: "awaiting_context", unknown_parts: 0,
      recovery_action: "send_message", can_retry: false, auto_retry: true,
      error: "ret=-2: prepare failed" } as typeof delivery);
    expect(await screen.findByRole("status")).toHaveTextContent("请先在微信给这个机器人发一条消息");
    expect(screen.getByRole("status")).toHaveTextContent("先回复当前消息，再尝试自动补发");
    expect(screen.getByRole("button", { name: "继续发送未送达的内容" })).toBeDisabled();
    expect(screen.getByText("查看失败详情")).toBeInTheDocument();
  });

  it("定时任务页面只请求定时结果", async () => {
    const fetch = vi.spyOn(api, "apiFetch").mockResolvedValue({ durable: true, messages: [] });
    render(<ConfirmProvider><DeliveryRecovery scheduledOnly /></ConfirmProvider>);
    await screen.findByText("暂无需要处理的投递");
    expect(fetch).toHaveBeenCalledWith("/deliveries?scheduled=true", expect.anything());
  });

  it("暂时拒收展示自动恢复和计划时间，不要求用户发消息或强行重试", async () => {
    setup({ ...delivery, status: "awaiting_context", unknown_parts: 0,
      recovery_action: "retry_later", can_retry: false, auto_retry: true,
      retry_at_ms: 1794502800000 } as typeof delivery);
    expect(await screen.findByRole("status")).toHaveTextContent("系统正在等待冷却后自动恢复");
    expect(screen.getByRole("status")).toHaveTextContent("计划重试时间");
    expect(screen.getByRole("status")).toHaveTextContent("无需重新运行任务");
    expect(screen.getByRole("status")).not.toHaveTextContent("请先在微信给这个机器人发一条消息");
    expect(screen.getByRole("button", { name: "继续发送未送达的内容" })).toBeDisabled();
  });
});
