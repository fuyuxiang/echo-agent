import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), unlisten: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, isTauri: () => true }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));

import { appUpdateErrorStage, friendlyUpdateError, downloadAppUpdate, installAppUpdate } from "../app-updater";

describe("native update error contract", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.listen.mockResolvedValue(mocks.unlisten);
  });

  it("preserves the native error stage and message and releases the progress listener", async () => {
    const error = { stage: "check", message: "服务器版本已变更，请重新确认更新" };
    mocks.invoke.mockRejectedValue(error);
    await expect(installAppUpdate("0.3.12")).rejects.toEqual(error);
    expect(mocks.invoke).toHaveBeenCalledWith("app_update_install", { expectedVersion: "0.3.12" });
    expect(mocks.listen).not.toHaveBeenCalled();
    mocks.invoke.mockResolvedValueOnce("d1");
    await expect(downloadAppUpdate("0.3.12")).rejects.toEqual(error);
    expect(mocks.invoke).toHaveBeenLastCalledWith("app_update_download", { expectedVersion: "0.3.12", downloadId:"d1" });
    expect(mocks.unlisten).toHaveBeenCalledOnce();
    expect(appUpdateErrorStage(error, "download")).toBe("check");
    expect(friendlyUpdateError(error)).toBe(error.message);
  });

  it("cancels before invocation or once during a download and always releases the listener", async () => {
    const early = new AbortController();
    early.abort();
    await expect(downloadAppUpdate("1",undefined,early.signal)).rejects.toThrow("已取消下载");
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.listen).not.toHaveBeenCalled();
    const active = new AbortController();
    let reject!: (error:Error) => void;
    mocks.invoke.mockResolvedValueOnce("active").mockImplementationOnce(() => new Promise((_resolve,fail) => { reject=fail; }))
      .mockResolvedValueOnce(true);
    const result = downloadAppUpdate("1",undefined,active.signal);
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(2));
    active.abort();
    expect(mocks.invoke).toHaveBeenLastCalledWith("app_update_cancel_download",{downloadId:"active"});
    reject(new Error("已取消下载"));
    await expect(result).rejects.toThrow("已取消下载");
    expect(mocks.unlisten).toHaveBeenCalledOnce();
  });
  it.each(["listener","ticket"])("等待 %s 时取消，迟到回包不得启动下载或遗留监听",async stage=>{
    const active = new AbortController();
    let release!: () => void;
    if (stage === "listener") mocks.listen.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve(mocks.unlisten);
    }));
    else mocks.invoke.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve("orphan");
    }));
    const task = downloadAppUpdate("1",undefined,active.signal);
    await vi.waitFor(()=>expect(release).toBeTypeOf("function"));
    active.abort();
    await expect(task).rejects.toThrow("已取消下载");
    release();
    await vi.waitFor(()=>expect(mocks.unlisten).toHaveBeenCalledOnce());
    expect(mocks.invoke).toHaveBeenCalledTimes(stage === "listener" ? 0 : 1);
  });

  it.each([true,false])("取消回执 %s 后下载终态永久丢失，退出等待但不推断已下载", async accepted => {
    vi.useFakeTimers();
    try {
      const active = new AbortController();
      mocks.invoke.mockResolvedValueOnce("active").mockImplementationOnce(() => new Promise(()=>{}))
        .mockResolvedValueOnce(accepted);
      const pending = downloadAppUpdate("1",undefined,active.signal);
      await vi.advanceTimersByTimeAsync(0);
      active.abort();
      const result = expect(pending).rejects.toThrow(accepted ? "已取消下载" : "请重新检查更新");
      await vi.advanceTimersByTimeAsync(3000);
      await result;
      expect(mocks.unlisten).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it("取消 IPC 失败时明确提示，后一个下载不接收前一个的进度",async()=>{
    const active=new AbortController(), onError=vi.fn(), progress=vi.fn();
    let complete!:(size:number)=>void;
    mocks.invoke.mockResolvedValueOnce("first").mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve;}))
      .mockRejectedValueOnce(new Error("IPC unavailable"));
    const pending=downloadAppUpdate("1",progress,active.signal,onError);
    await vi.waitFor(()=>expect(mocks.invoke).toHaveBeenCalledTimes(2));
    active.abort();
    await vi.waitFor(()=>expect(onError).toHaveBeenCalledWith(expect.stringContaining("取消请求未送达"), expect.any(Function)));
    complete(5678);
    await expect(pending).rejects.toThrow("取消请求未送达");
    mocks.invoke.mockResolvedValueOnce("second").mockImplementationOnce(async()=>{
      const emit=mocks.listen.mock.lastCall![1];
      emit({payload:{downloadId:"first",downloaded:5678}});
      emit({payload:{downloadId:"second",downloaded:42}});
      return 42;
    });
    await expect(downloadAppUpdate("1",progress)).resolves.toBe(42);
    expect(progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({downloaded:42}));
    expect(mocks.unlisten).toHaveBeenCalledTimes(2);
  });
  it("下载与取消同时挂起时从点击开始计时，重试仅取消原下载", async () => {
    vi.useFakeTimers();
    try {
      const active = new AbortController(), onError = vi.fn();
      let finish!: (size:number) => void;
      mocks.invoke.mockResolvedValueOnce("busy")
        .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValueOnce(true);
      const pending = downloadAppUpdate("1", undefined, active.signal, onError);
      await vi.advanceTimersByTimeAsync(0);
      active.abort();
      await vi.advanceTimersByTimeAsync(3000);
      expect(onError).toHaveBeenCalledOnce();
      const retry = onError.mock.calls[0][1];
      retry();
      expect(mocks.invoke).toHaveBeenLastCalledWith("app_update_cancel_download", { downloadId:"busy" });
      finish(123);
      await expect(pending).rejects.toThrow("已取消下载");
      retry();
      expect(mocks.invoke).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
  });

  it("keeps legacy string errors readable and falls back for unknown stages", () => {
    expect(friendlyUpdateError("Error: 下载中断")).toBe("下载中断");
    expect(friendlyUpdateError(new Error("Command app_update_install not found"))).toBe("当前安装包不支持在线更新");
    expect(appUpdateErrorStage({ stage: "unknown" }, "download")).toBe("download");
  });
});
