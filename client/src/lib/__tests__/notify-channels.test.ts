import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  loadDesktopNotifyStatus,
  loadNotifyChannels,
  removeNotifyChannel,
  saveNotifyChannel,
  setDesktopNotifyEnabled,
  setNotifyChannelEnabled,
  testNotifyChannel,
} from "../notify-channels";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("native notification settings", () => {
  beforeEach(() => vi.mocked(invoke).mockReset());

  it("loads the Rust-owned channel list, including disabled legacy email records", async () => {
    const channels = [{ id: "legacy", label: "旧邮件", kind: "email", enabled: false }];
    vi.mocked(invoke).mockResolvedValueOnce(channels);
    await expect(loadNotifyChannels()).resolves.toEqual(channels);
    expect(invoke).toHaveBeenCalledWith("notify_channels_list");
  });

  it("persists channel changes through IPC and dispatches settings changes only after success", async () => {
    const listener = vi.fn();
    window.addEventListener("echo:notification-settings-changed", listener);
    try {
      const channel = { id: "webhook", label: "通知", kind: "generic-webhook" as const, enabled: true };
      vi.mocked(invoke).mockRejectedValueOnce(new Error("保存失败")).mockResolvedValue(undefined);
      await expect(saveNotifyChannel(channel)).rejects.toThrow("保存失败");
      expect(listener).not.toHaveBeenCalled();
      await saveNotifyChannel(channel);
      await setNotifyChannelEnabled(channel.id, false);
      await removeNotifyChannel(channel.id);
      expect(vi.mocked(invoke).mock.calls.slice(1)).toEqual([
        ["notify_channel_upsert", { channel }],
        ["notify_channel_set_enabled", { id: channel.id, enabled: false }],
        ["notify_channel_remove", { id: channel.id }],
      ]);
      expect(listener).toHaveBeenCalledTimes(3);
    } finally {
      window.removeEventListener("echo:notification-settings-changed", listener);
    }
  });

  it("uses the native per-channel delivery receipt and desktop setting", async () => {
    const receipt = { id: "webhook", ok: false, error: "交付失败" };
    const desktop = { enabled: true, source: "configured", permission: "unknown" };
    vi.mocked(invoke).mockResolvedValueOnce(receipt).mockResolvedValueOnce(desktop);
    await expect(testNotifyChannel("webhook")).resolves.toEqual(receipt);
    await expect(loadDesktopNotifyStatus()).resolves.toEqual(desktop);
    await setDesktopNotifyEnabled(false);
    expect(vi.mocked(invoke).mock.calls).toEqual([
      ["notify_channel_test", { id: "webhook" }],
      ["notify_desktop_status"],
      ["notify_desktop_set_enabled", { enabled: false }],
    ]);
  });
});
