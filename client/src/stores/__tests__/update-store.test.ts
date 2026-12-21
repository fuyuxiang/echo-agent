import { beforeEach, describe, expect, it, vi } from "vitest";

const { checkAppUpdate, downloadAppUpdate, installAppUpdate } = vi.hoisted(() => ({
  checkAppUpdate: vi.fn(),
  installAppUpdate: vi.fn(),
  downloadAppUpdate: vi.fn(),
}));

vi.mock("@/lib/app-updater", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/app-updater")>(),
  checkAppUpdate,
  downloadAppUpdate,
  installAppUpdate,
}));

import { useUpdateStore } from "../update-store";

describe("update-store", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useUpdateStore.setState({
      status: "idle",
      currentVersion: undefined,
      update: undefined,
      checkedAt: undefined,
      downloaded: 0,
      total: undefined,
      error: undefined,
      errorStage: undefined,
    });
  });

  it("按后端 SemVer 结果记录可用更新", async () => {
    checkAppUpdate.mockResolvedValue({
      currentVersion: "0.3.8",
      checkedAt: "2026-08-31T08:00:00Z",
      update: { version: "0.3.9", notes: "fixes", mandatory: false },
    });

    await useUpdateStore.getState().check(true);

    expect(useUpdateStore.getState()).toMatchObject({
      status: "available",
      currentVersion: "0.3.8",
      update: { version: "0.3.9" },
    });
  });

  it("启动检查断网时不会进入可见错误状态", async () => {
    checkAppUpdate.mockRejectedValue(new Error("VPN unavailable"));

    await useUpdateStore.getState().check(false);

    expect(useUpdateStore.getState().status).toBe("idle");
    expect(useUpdateStore.getState().error).toBe("VPN unavailable");
  });

  it("手动检查失败记录检查阶段", async () => {
    checkAppUpdate.mockRejectedValue(new Error("检查超时"));
    await useUpdateStore.getState().check(true);
    expect(useUpdateStore.getState()).toMatchObject({ status: "error", errorStage: "check" });
  });

  it("手动检查复用正在进行的启动检查，并在失败时展示错误", async () => {
    let fail!: (error: Error) => void;
    checkAppUpdate.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const startup = useUpdateStore.getState().check(false);
    const manual = useUpdateStore.getState().check(true);
    fail(new Error("检查超时"));
    await Promise.all([startup, manual]);
    expect(checkAppUpdate).toHaveBeenCalledOnce();
    expect(useUpdateStore.getState()).toMatchObject({ status: "error", errorStage: "check", error: "检查超时" });
  });

  it("下载进度独立更新，下载完成后等待用户明确安装", async () => {
    useUpdateStore.setState({ status: "available", update: { version: "0.3.9", mandatory: false } });
    let finish!: (size: number) => void;
    downloadAppUpdate.mockImplementationOnce((_version, onProgress) => {
      onProgress({ event: "progress", downloaded: 50, total: 100 });
      return new Promise((resolve) => { finish = resolve; });
    });
    const pending = useUpdateStore.getState().download();
    const earlyInstall = useUpdateStore.getState().install();
    const duplicate = useUpdateStore.getState().download();
    expect(useUpdateStore.getState()).toMatchObject({ status: "downloading", downloaded: 50, total: 100 });
    expect(downloadAppUpdate).toHaveBeenCalledOnce();
    expect(installAppUpdate).not.toHaveBeenCalled();
    finish(100);
    await Promise.all([pending, earlyInstall, duplicate]);
    expect(useUpdateStore.getState()).toMatchObject({ status: "ready", downloaded: 100, total: 100 });
    expect(installAppUpdate).not.toHaveBeenCalled();

    await useUpdateStore.getState().install();
    expect(installAppUpdate).toHaveBeenCalledExactlyOnceWith("0.3.9");
    expect(useUpdateStore.getState().status).toBe("installing");
  });

  it("手动检查识别已下载的签名更新", async () => {
    checkAppUpdate.mockResolvedValue({
      currentVersion: "0.3.8", checkedAt: "2026-08-31T08:00:00Z",
      update: { version: "0.3.9", mandatory: false }, downloaded: 100,
    });
    await useUpdateStore.getState().check(true);
    expect(useUpdateStore.getState()).toMatchObject({ status: "ready", downloaded: 100 });
  });

  it("下载失败准确显示下载阶段", async () => {
    useUpdateStore.setState({ status: "available", update: { version: "0.3.9", mandatory: false } });
    downloadAppUpdate.mockRejectedValueOnce({ stage: "download", message: "下载中断" });
    await useUpdateStore.getState().download();
    expect(useUpdateStore.getState()).toMatchObject({ status: "error", errorStage: "download", error: "下载中断" });
  });

  it.each([["check", "error"], ["download", "error"], ["install", "ready"]] as const)(
    "安装失败保留后端 %s 阶段和适用的重试入口", async (stage, status) => {
      useUpdateStore.setState({ status: "ready", update: { version: "0.3.9", mandatory: false }, downloaded: 100 });
      installAppUpdate.mockRejectedValueOnce({ stage, message: "操作失败" });
      await useUpdateStore.getState().install();
      expect(useUpdateStore.getState()).toMatchObject({ status, errorStage: stage, error: "操作失败" });
    },
  );
});
