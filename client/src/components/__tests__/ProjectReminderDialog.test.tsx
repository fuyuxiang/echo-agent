import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { ProjectReminderDialog } from "../ProjectReminderDialog";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<object>(), invoke }));

function open(projectId = "p") {
  return render(<ProjectReminderDialog name="联调验收" account="org" projectId={projectId} onClose={vi.fn()} />);
}
const desktop = () => screen.getByRole("switch", { name: "桌面提醒" });
const wechat = () => screen.getByRole("switch", { name: "微信提醒" });

beforeEach(() => {
  localStorage.clear();
  useOrgSessionStore.setState({ session: { loggedIn: true, accountId: "org", accountGeneration: 5, user: { id: "me", username: "me", role: "member", displayName: "我", clearance: 0 } }, boundaryRevision: 1 });
  invoke.mockReset().mockImplementation(async (name, args) => {
    if (name === "notify_desktop_status") return { enabled: true };
    if (name === "weixin_project_reminder_settings") return { connected: true, contextReady: true, enabled: !!args.enabled };
    throw new Error("Unexpected command " + name);
  });
});

it("leaves both channels off until opted in, stores them independently and never sends a test message", async () => {
  const dialog = open();
  await waitFor(() => expect(wechat()).toBeEnabled());
  expect(wechat()).not.toBeChecked();
  expect(desktop()).not.toBeChecked();
  fireEvent.click(desktop());
  expect(desktop()).toBeChecked();
  expect(wechat()).not.toBeChecked();
  fireEvent.click(wechat());
  await waitFor(() => expect(wechat()).toBeChecked());
  expect(invoke).toHaveBeenCalledWith("weixin_project_reminder_settings", { projectId: "p", expectedGeneration: 5, enabled: true });
  dialog.unmount();
  open("different");
  await waitFor(() => expect(wechat()).toBeEnabled());
  expect(desktop()).not.toBeChecked();
  expect(wechat()).not.toBeChecked();
  expect(invoke.mock.calls.some(([name]) => name.endsWith("_project_remind"))).toBe(false);
});

it("explains unavailable channels without changing device settings or attempting to bind", async () => {
  invoke.mockImplementation(async name => name === "notify_desktop_status"
    ? { enabled: false, source: "policy" } : { connected: false, contextReady: false, enabled: false });
  open();
  expect(await screen.findByText("组织策略已关闭桌面通知")).toBeVisible();
  expect(wechat()).toBeDisabled();
  expect(desktop()).toBeDisabled();
  expect(screen.getByRole("button", { name: "绑定微信" })).toBeEnabled();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("does not reuse or replace another account's WeChat connection", async () => {
  invoke.mockImplementation(async name => name === "notify_desktop_status"
    ? { enabled: true } : { connected: false, contextReady: false, enabled: false, requiresRebind: true });
  open();
  expect(await screen.findByText(/当前微信已关联其他账号/)).toBeVisible();
  expect(wechat()).toBeDisabled();
  expect(screen.queryByRole("button", { name: "绑定微信" })).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("ignores a late opt-in receipt after an organization switch", async () => {
  open();
  await waitFor(() => expect(wechat()).toBeEnabled());
  let finish!: (value: unknown) => void;
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  fireEvent.click(wechat());
  await act(async () => {
    useOrgSessionStore.setState({ boundaryRevision: 2, session: { loggedIn: true, accountId: "other", accountGeneration: 6 } });
    finish({ connected: true, contextReady: true, enabled: true });
  });
  expect(wechat()).not.toBeChecked();
  expect(screen.getByRole("alert")).toHaveTextContent("组织身份或权限已变化");
});
