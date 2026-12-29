// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { filesystemPickDirectory } from "@/lib/agent-client";
import { linkWorkFolder } from "@/lib/work-backup";
import { WorkFolderLinks } from "../WorkFolderLinks";
import { WorkFolderNotice } from "../WorkFolderNotice";

vi.mock("@/lib/agent-client", () => ({ filesystemPickDirectory: vi.fn() }));
vi.mock("@/lib/work-backup", () => ({ linkWorkFolder: vi.fn() }));

const web = { id: "new-web", name: "官网" };
const store = { id: "new-store", name: "商城" };
const choose = (name: string) => screen.getByRole("button", { name: `为「${name}」关联文件夹` });
const confirmButton = () => screen.getByRole("button", { name: "使用此文件夹" });

describe("恢复后关联工作文件夹", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(filesystemPickDirectory).mockResolvedValue("D:/新电脑/网站");
    vi.mocked(linkWorkFolder).mockResolvedValue(undefined);
  });

  it("允许稍后关联，按项目确认并展示已完成数量与路径", async () => {
    render(<WorkFolderLinks projects={[web, store]} />);
    expect(screen.getByRole("status")).toHaveTextContent("已关联 0 / 2");
    expect(screen.getByText(/稍后在项目的「项目主页」/)).toBeVisible();
    expect(filesystemPickDirectory).not.toHaveBeenCalled();
    fireEvent.click(choose("官网"));
    const popup = await screen.findByRole("dialog", { name: "关联工作文件夹" });
    expect(within(popup).getByText("D:/新电脑/网站")).toBeVisible();
    expect(popup).toHaveTextContent("「官网」的新任务将使用此文件夹");
    expect(popup).toHaveTextContent("已有任务的目录不变，不会移动或覆盖文件");
    expect(linkWorkFolder).not.toHaveBeenCalled();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("已关联 1 / 2"));
    expect(linkWorkFolder).toHaveBeenCalledExactlyOnceWith("new-web", "D:/新电脑/网站");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("D:/新电脑/网站")).toBeVisible();
    expect(screen.getByText("已关联")).toHaveFocus();
    expect(screen.queryByRole("button", { name: /官网/ })).not.toBeInTheDocument();

    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce("D:/商城");
    fireEvent.click(choose("商城"));
    await screen.findByRole("dialog");
    fireEvent.click(confirmButton());
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("已关联 2 / 2"));
    expect(linkWorkFolder).toHaveBeenLastCalledWith("new-store", "D:/商城");
    expect(screen.queryByText(/稍后在项目/)).not.toBeInTheDocument();
  });

  it("单项目可直接选择，取消选择或退出确认不关联、不更改进度", async () => {
    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce(null);
    render(<WorkFolderLinks projects={[web]} />);
    fireEvent.click(choose("官网"));
    await waitFor(() => expect(choose("官网")).toBeEnabled());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(choose("官网"));
    const dialog = await screen.findByRole("dialog");
    const cancel = within(dialog).getByRole("button", { name: "取消" });
    await waitFor(() => expect(cancel).toHaveFocus());
    fireEvent.keyDown(cancel, { key: "Escape" });
    await waitFor(() => expect(choose("官网")).toHaveFocus());
    expect(screen.getByRole("status")).toHaveTextContent("已关联 0 / 1");
    expect(linkWorkFolder).not.toHaveBeenCalled();
  });

  it("路径错误和关联失败均可见，重试成功才增加计数，同名项目按 ID 区分", async () => {
    vi.mocked(filesystemPickDirectory).mockRejectedValueOnce(new Error("无法打开文件夹选择器"));
    vi.mocked(linkWorkFolder).mockRejectedValueOnce(new Error("工作文件夹不可用"));
    render(<WorkFolderLinks projects={[web, { ...store, name: web.name }]} />);
    const progress = screen.getByRole("status");
    const row = within(screen.getAllByRole("listitem")[1]);
    fireEvent.click(row.getByRole("button"));
    expect(await row.findByRole("alert")).toHaveTextContent("无法打开文件夹选择器");
    fireEvent.click(row.getByRole("button"));
    const popup = await screen.findByRole("dialog");
    fireEvent.click(confirmButton());
    expect(await within(popup).findByRole("alert")).toHaveTextContent("工作文件夹不可用");
    expect(progress).toHaveTextContent("已关联 0 / 2");
    fireEvent.click(confirmButton());
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("已关联 1 / 2"));
    expect(linkWorkFolder).toHaveBeenLastCalledWith(store.id, "D:/新电脑/网站");
    expect(row.getByText("已关联")).toBeVisible();
  });

  it("在项目中重新关联，切换项目后不会为其他项目使用晚到的路径", async () => {
    let finish!: (value: string) => void;
    vi.mocked(filesystemPickDirectory).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const view = render(<WorkFolderNotice project={web} />);
    const button = () => screen.getByRole("button", { name: "关联文件夹" });
    fireEvent.click(button());
    expect(button()).toBeDisabled();
    view.rerender(<WorkFolderNotice project={store} />);
    await act(async () => { finish("D:/旧项目"); });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(linkWorkFolder).not.toHaveBeenCalled();
    fireEvent.click(button());
    expect(await screen.findByRole("dialog")).toHaveTextContent("「商城」的新任务");
    fireEvent.click(confirmButton());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(linkWorkFolder).toHaveBeenCalledExactlyOnceWith(store.id, "D:/新电脑/网站");
  });
});
