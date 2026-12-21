// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { HelpSettingsPanel } from "../SettingsSections";
import { APP_VERSION } from "@/lib/app-version";

const openExternalUrl = vi.hoisted(() => vi.fn());
vi.mock("@/lib/agent-client", async original => ({
  ...await original<typeof import("@/lib/agent-client")>(),
  openExternalUrl,
}));

beforeEach(() => {
  vi.resetAllMocks();
  openExternalUrl.mockResolvedValue(undefined);
});

describe("关于", () => {
  it("展示当前版本和官网入口，由检查更新按钮打开更新窗口", () => {
    const onCheckForUpdates = vi.fn();
    render(<HelpSettingsPanel onCheckForUpdates={onCheckForUpdates} />);

    expect(screen.getByRole("heading", { name: "EchoPilot" })).toBeInTheDocument();
    expect(screen.getByText(`v${APP_VERSION}`)).toBeInTheDocument();
    expect(screen.getByText("关于 EchoPilot")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "关注我们" })).toBeInTheDocument();
    expect(screen.queryByText(/上次检查|已是最新版本|www\.ojlab\.com|使用文档|问题排查/)).toBeNull();
    const button = screen.getByRole("button", { name: "检查更新" });
    expect(button).toHaveAttribute("aria-haspopup", "dialog");
    fireEvent.click(button);
    expect(onCheckForUpdates).toHaveBeenCalledOnce();
  });

  it("用系统浏览器打开官网，打开失败时在官网入口旁提示", async () => {
    render(<HelpSettingsPanel />);
    const website = screen.getByRole("link", { name: /前往官网/ });
    expect(website).toHaveAttribute("href", "https://www.ojlab.com/");
    openExternalUrl.mockRejectedValueOnce(new Error("暂时无法打开浏览器"));
    fireEvent.click(website);
    expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith("https://www.ojlab.com/");
    expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法打开浏览器");
  });
});
