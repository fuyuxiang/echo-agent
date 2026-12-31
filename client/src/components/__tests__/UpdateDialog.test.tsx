import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ install: vi.fn(), download: vi.fn(), check: vi.fn() }));
vi.mock("@/lib/app-updater", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/app-updater")>(),
  installAppUpdate: mocks.install,
  downloadAppUpdate: mocks.download,
  checkAppUpdate: mocks.check,
}));

import { UpdateDialog } from "../UpdateDialog";
import { useUpdateStore } from "@/stores/update-store";

describe("UpdateDialog", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useUpdateStore.setState({ status: "available", currentVersion: "0.3.11",
      update: { version: "0.3.12", mandatory: false }, downloaded: 0,
      total: undefined, error: undefined, errorStage: undefined });
  });

  it.each([
    ["EchoAgent 0.3.12", "EchoPilot 0.3.12"],
    ["此版本支持从 EchoAgent 0.3.11 升级。", "此版本支持从 EchoAgent 0.3.11 升级。"],
  ])("将默认发布说明按当前品牌展示，并保留自定义说明（%s）", (notes, expected) => {
    useUpdateStore.setState({ update: { version: "0.3.12", mandatory: false, notes } });
    render(<UpdateDialog open onClose={() => {}} />);
    expect(screen.getByText(expected, { exact: true })).toBeVisible();
  });

  it.each([
    ["check", "服务器版本已变更，请重新确认更新", "检查更新失败"],
    ["check", "更新服务返回 HTTP 410，暂时无法检查更新。请联系管理员检查 123.56.188.16:8787 的客户端更新发布路由，然后重试。", "检查更新失败"],
    ["download", "更新下载或签名校验失败", "下载更新失败"],
  ])("点击安装后准确展示 %s 阶段错误，并允许重新检查", async (stage, message, heading) => {
    mocks.install.mockRejectedValueOnce({ stage, message });
    mocks.check.mockResolvedValueOnce({ currentVersion: "0.3.11", checkedAt: "2026-09-30T00:00:00Z" });
    useUpdateStore.setState({ status: "ready", downloaded: 100 });
    render(<UpdateDialog open onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "安装并重启" }));
    expect(await screen.findByRole("heading", { name: heading })).toBeInTheDocument();
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "关闭更新窗口" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
    expect(await screen.findByRole("heading", { name: "EchoPilot v0.3.11 已是最新版本" })).toBeInTheDocument();
  });

  it("完成先于取消时必须显示实际结果且不自动安装", async () => {
    mocks.download.mockImplementationOnce((_v,_p,signal:AbortSignal)=>new Promise(resolve=>{
      signal.addEventListener("abort",()=>resolve(5678));
    }));
    render(<UpdateDialog open onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "在后台下载" }));
    fireEvent.click(screen.getByRole("button", { name: "取消下载" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("取消前已完成");
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("取消下载必须等到原生确认，再允许重试", async () => {
    mocks.download.mockImplementationOnce((_v, _p, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject({stage:"download", message:"已取消下载"}));
    }));
    render(<UpdateDialog open onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "在后台下载" }));
    fireEvent.click(screen.getByRole("button", { name: "取消下载" }));
    expect(await screen.findByRole("button", { name: "在后台下载" })).toBeEnabled();
    expect(mocks.install).not.toHaveBeenCalled();
    expect(useUpdateStore.getState().downloaded).toBe(0);
  });

  it("最新版本仅需确认即可关闭更新窗口", () => {
    const onClose = vi.fn();
    useUpdateStore.setState({ status: "up-to-date" });
    render(<UpdateDialog open onClose={onClose} />);
    expect(screen.getByRole("dialog", { name: "软件更新" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "EchoPilot v0.3.11 已是最新版本" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "重新检查" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "知道了" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("下载窗口可立即关闭，安装失败后仍可重试已下载的更新", async () => {
    const onClose = vi.fn();
    let finish!: (size: number) => void;
    mocks.download.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const dialog = render(<UpdateDialog open onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "在后台下载" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(mocks.install).not.toHaveBeenCalled();
    dialog.rerender(<UpdateDialog open={false} onClose={onClose} />);
    finish(100);
    dialog.rerender(<UpdateDialog open onClose={onClose} />);
    expect(await screen.findByRole("heading", { name: /已下载/ })).toBeInTheDocument();

    mocks.install.mockRejectedValueOnce({ stage: "install", message: "安装目标不可写" });
    fireEvent.click(screen.getByRole("button", { name: "安装并重启" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("安装目标不可写");
    expect(screen.getByRole("button", { name: "安装并重启" })).toBeEnabled();
  });
});
