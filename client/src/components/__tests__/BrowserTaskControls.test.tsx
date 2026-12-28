import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserTaskControls } from "../BrowserTaskControls";
import { useSessionAutomation } from "@/lib/use-session-automation";
import * as client from "@/lib/automation-client";
import type { AutomationStatus } from "@/lib/automation-client";
vi.mock("@/lib/automation-client",()=>({
  automationStatus:vi.fn(),automationPendingApprovals:vi.fn(async()=>[]),automationResolveApproval:vi.fn(async()=>true),
  automationClearBrowserData:vi.fn(),automationSetPrivateNetwork:vi.fn(),automationPairBrowser:vi.fn(),automationDisconnectBrowser:vi.fn(),automationUseIsolatedBrowser:vi.fn(),
  onAutomationStatus:vi.fn(async()=>()=>{}),onAutomationApproval:vi.fn(async()=>()=>{}),onAutomationApprovalClosed:vi.fn(async()=>()=>{}),
}));
const status:AutomationStatus={sessionId:"a",mode:"browser_use",paused:false,allowPrivateNetwork:false,browser:{available:true},computer:{available:true,platform:"macOS",screenCapture:true,inputControl:true},browserRunning:true,browserHasData:true};
const clear = () => screen.getByRole("button", { name: "清除任务浏览器数据" });
function CurrentTask({ sessionId = "a", turnPending = false, active = true, expanded = true }: {
  sessionId?: string; turnPending?: boolean; active?: boolean; expanded?: boolean;
}) {
  const automation = useSessionAutomation(sessionId);
  return <BrowserTaskControls key={sessionId} sessionId={sessionId} turnPending={turnPending}
    active={active} expanded={expanded} automation={automation} onBrowserChange={() => {}} />;
}
const extensionStatus:AutomationStatus={...status,paused:true,extensionConnected:false,execution:{nativeIsolation:"process",backgroundInput:true,inputMode:"application_targeted_with_foreground_fallback",platform:"macos",fileDialog:true,windowClick:true,browserSource:"extension"}};

describe("当前任务的网页侧栏",()=>{
  beforeEach(()=>{
    vi.clearAllMocks();Object.defineProperty(window,"__TAURI_INTERNALS__",{configurable:true,value:{}});
    vi.mocked(client.automationStatus).mockImplementation(async id=>({...status,sessionId:id}));
    vi.mocked(client.automationClearBrowserData).mockImplementation(async id=>({...status,sessionId:id,paused:true,browserHasData:false,browserRunning:false}));
    vi.mocked(client.automationSetPrivateNetwork).mockImplementation(async(id,allowed)=>({...status,sessionId:id,allowPrivateNetwork:allowed}));
    vi.mocked(client.automationPairBrowser).mockImplementation(async id=>{
      vi.mocked(client.automationStatus).mockResolvedValue({...extensionStatus,sessionId:id});
      return {endpoint:"ws://127.0.0.1:12345/owned-ticket",extensionPath:"/Applications/EchoPilot.app/Contents/Resources/browser-extension",expiresInSeconds:300};
    });
    vi.mocked(client.automationUseIsolatedBrowser).mockImplementation(async id=>({...status,sessionId:id,paused:true,extensionConnected:false}));
  });
  it("默认收起，展开时只读取当前任务", async () => {
    const { rerender } = render(<CurrentTask expanded={false} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    rerender(<CurrentTask />);
    await screen.findByRole("checkbox");
    expect(client.automationStatus).toHaveBeenCalledWith("a");
    expect(client.automationClearBrowserData).not.toHaveBeenCalled();
    expect(client.automationSetPrivateNetwork).not.toHaveBeenCalled();
  });

  it("切换对话后，内网访问只更新当前任务", async () => {
    const { rerender } = render(<CurrentTask />);
    await screen.findByRole("checkbox");
    rerender(<CurrentTask sessionId="b" />);
    fireEvent.click(await screen.findByRole("checkbox"));
    await waitFor(() => expect(client.automationSetPrivateNetwork).toHaveBeenCalledExactlyOnceWith("b", true));
    expect(screen.getByRole("checkbox")).toBeChecked();
  });

  it("清理可取消，确认后只清理当前任务且不会重复提交", async () => {
    let finish!: (value: AutomationStatus) => void;
    vi.mocked(client.automationClearBrowserData).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<CurrentTask sessionId="b" />);
    await screen.findByRole("checkbox");
    fireEvent.click(clear());
    expect(screen.getByRole("alertdialog")).toHaveTextContent("该任务的下载文件");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(client.automationClearBrowserData).not.toHaveBeenCalled();

    const clearButton = clear();
    fireEvent.click(clearButton);
    const confirm = screen.getByRole("button", { name: "清除" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(client.automationClearBrowserData).toHaveBeenCalledExactlyOnceWith("b");
    // The modal hides controls outside the dialog from the accessibility tree.
    expect(clearButton).toBeInTheDocument();
    expect(clearButton).toBeDisabled();
    await act(async () => finish({ ...status, sessionId: "b", browserHasData: false }));
    expect(await screen.findByText("该任务的浏览器数据已清除。")).toBeVisible();
    expect(clear()).toBeDisabled();
  });

  it("运行中的任务不能切换浏览器或清理数据", async () => {
    render(<CurrentTask turnPending />);
    expect(await screen.findByRole("button", { name: "清除任务浏览器数据" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "连接已登录浏览器" })).toBeDisabled();
  });

  it("确认打开后任务开始运行时仍阻止清理", async () => {
    const { rerender } = render(<CurrentTask />);
    fireEvent.click(await screen.findByRole("button", { name: "清除任务浏览器数据" }));
    rerender(<CurrentTask turnPending />);
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("请先停止任务");
    expect(client.automationClearBrowserData).not.toHaveBeenCalled();
  });

  it("失败保留数据和访问范围，可重试",async()=>{
    vi.mocked(client.automationSetPrivateNetwork).mockRejectedValueOnce(new Error("连接失败"));render(<CurrentTask />);
    fireEvent.click(await screen.findByRole("checkbox"));expect(await screen.findByRole("alert")).toHaveTextContent("连接失败");
    expect(screen.getByRole("checkbox")).not.toBeChecked();expect(screen.getByRole("checkbox")).toBeEnabled();
    fireEvent.click(screen.getByRole("checkbox"));await waitFor(()=>expect(screen.getByRole("checkbox")).toBeChecked());
  });
  it.each(["切换任务", "离开网页"])("%s时取消清理确认", async action => {
    const { rerender } = render(<CurrentTask />);
    fireEvent.click(await screen.findByRole("button", { name: "清除任务浏览器数据" }));
    rerender(action === "切换任务" ? <CurrentTask sessionId="b" /> : <CurrentTask active={false} />);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(client.automationClearBrowserData).not.toHaveBeenCalled();
  });

  it("旧任务操作失败不会锁住或覆盖当前任务", async () => {
    let fail!: (error: Error) => void;
    vi.mocked(client.automationClearBrowserData).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const { rerender } = render(<CurrentTask />);
    fireEvent.click(await screen.findByRole("button", { name: "清除任务浏览器数据" }));
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    rerender(<CurrentTask sessionId="b" />);
    fireEvent.click(await screen.findByRole("checkbox"));
    await screen.findByText("访问范围已更新。");
    await act(async () => fail(new Error("旧任务错误")));
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(screen.queryByText(/旧任务错误/)).toBeNull();
  });

  it.each([true,false])("内网访问的确认在网页侧栏可见，批准=%s 后才变更范围",async approved=>{
    let approve!:(status:AutomationStatus)=>void,deny!:(error:Error)=>void;
    vi.mocked(client.automationSetPrivateNetwork).mockImplementationOnce((id)=>{
      const response=new Promise<AutomationStatus>((resolve,reject)=>{approve=resolve;deny=reject;});
      vi.mocked(client.onAutomationApproval).mock.calls[0][0]({requestId:"network",sessionId:id,tool:"automation_set_private_network",title:"允许访问本机和内网",description:"请确认当前任务确实需要此权限。",details:{allowed:true}});
      return response;
    });
    vi.mocked(client.automationResolveApproval).mockImplementationOnce(async(_,accepted)=>{
      if(accepted)approve({...status,allowPrivateNetwork:true});else deny(new Error("未获批准，访问范围未改变"));return true;
    });
    render(<CurrentTask />);fireEvent.click(await screen.findByRole("checkbox"));
    const card=await screen.findByRole("region",{name:"操作授权"});expect(card.closest(".browser-preview__task-controls")).not.toBeNull();
    expect(screen.getByRole("checkbox")).not.toBeChecked();expect(screen.getByRole("checkbox")).toBeDisabled();
    fireEvent.click(screen.getByRole("button",{name:approved?"允许一次":"拒绝"}));
    await waitFor(()=>expect(screen.queryByRole("region",{name:"操作授权"})).toBeNull());
    if(approved)expect(screen.getByRole("checkbox")).toBeChecked();else {expect(screen.getByRole("checkbox")).not.toBeChecked();expect(screen.getByRole("alert")).toHaveTextContent("未获批准");}
    expect(screen.getByRole("checkbox")).toBeEnabled();
  });

  it("配对前说明网络边界，生成地址后可主动取消并使用任务浏览器",async()=>{
    render(<CurrentTask />);
    expect(await screen.findByText(/沿用原浏览器的网络权限/)).toBeVisible();
    fireEvent.click(screen.getByRole("button",{name:"连接已登录浏览器"}));
    expect(await screen.findByRole("textbox",{name:"浏览器连接地址"})).toHaveValue("ws://127.0.0.1:12345/owned-ticket");
    expect(screen.getByRole("checkbox",{name:/允许导航到本机与内网页面/})).not.toBeChecked();
    expect(screen.getByText(/页面自身的请求不受此开关限制/)).toBeVisible();
    expect(client.automationUseIsolatedBrowser).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"使用任务浏览器"}));
    await waitFor(()=>expect(client.automationUseIsolatedBrowser).toHaveBeenCalledWith("a"));
    expect(await screen.findByText("已切换当前任务的浏览器。")).toBeVisible();
    expect(screen.queryByRole("textbox",{name:"浏览器连接地址"})).toBeNull();
    expect(screen.getByRole("checkbox",{name:/允许访问本机与内网/})).toBeVisible();
  });

  it("意外断连不自动换登录环境，并保留重连和主动切换入口",async()=>{
    vi.mocked(client.automationStatus).mockResolvedValue({...extensionStatus,extensionConnected:true});
    render(<CurrentTask />);
    await screen.findByText("已连接所选浏览器标签页");
    await act(async()=>vi.mocked(client.onAutomationStatus).mock.calls[0][0](extensionStatus));
    expect(screen.getByText("浏览器尚未连接，可重新连接或使用任务浏览器")).toBeVisible();
    expect(screen.getByRole("button",{name:"重新生成连接地址"})).toBeEnabled();
    expect(screen.getByRole("button",{name:"使用任务浏览器"})).toBeEnabled();
    expect(client.automationUseIsolatedBrowser).not.toHaveBeenCalled();
  });

  it("过期地址不再展示为可用连接，并提供重新生成和取消入口",async()=>{
    vi.mocked(client.automationPairBrowser).mockImplementationOnce(async()=>{
      vi.mocked(client.automationStatus).mockResolvedValue(extensionStatus);
      return {endpoint:"expired-ticket",extensionPath:"/synthetic/extension",expiresInSeconds:0};
    });
    render(<CurrentTask />);
    fireEvent.click(await screen.findByRole("button",{name:"连接已登录浏览器"}));
    expect(await screen.findByText("连接地址已过期，请重新生成连接地址，或使用任务浏览器。")).toBeVisible();
    expect(screen.queryByRole("textbox",{name:"浏览器连接地址"})).toBeNull();
    expect(screen.getByRole("button",{name:"重新生成连接地址"})).toBeEnabled();
    expect(screen.getByRole("button",{name:"使用任务浏览器"})).toBeEnabled();
  });

  it("连接成功后移除配对地址，复制地址有明确反馈",async()=>{
    const copy=vi.fn().mockResolvedValue(undefined);
    const original=Object.getOwnPropertyDescriptor(navigator,"clipboard");
    Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:copy}});
    try {
      render(<CurrentTask />);
      fireEvent.click(await screen.findByRole("button",{name:"连接已登录浏览器"}));
      fireEvent.click(await screen.findByRole("button",{name:"复制连接地址"}));
      expect(await screen.findByText("连接地址已复制。")).toBeVisible();
      expect(copy).toHaveBeenCalledWith("ws://127.0.0.1:12345/owned-ticket");
      await act(async()=>vi.mocked(client.onAutomationStatus).mock.calls[0][0]({...extensionStatus,extensionConnected:true}));
      expect(screen.queryByRole("textbox",{name:"浏览器连接地址"})).toBeNull();
      expect(screen.getByText("已连接所选浏览器标签页")).toBeVisible();
    } finally {
      if(original)Object.defineProperty(navigator,"clipboard",original);
      else Reflect.deleteProperty(navigator,"clipboard");
    }
  });

  it("切换失败保留当前浏览器与地址，允许重试",async()=>{
    vi.mocked(client.automationUseIsolatedBrowser).mockRejectedValueOnce(new Error("停止尚未确认"));
    render(<CurrentTask />);
    fireEvent.click(await screen.findByRole("button",{name:"连接已登录浏览器"}));
    fireEvent.click(await screen.findByRole("button",{name:"使用任务浏览器"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("停止尚未确认");
    expect(screen.getByRole("textbox",{name:"浏览器连接地址"})).toBeVisible();
    expect(screen.getByRole("button",{name:"使用任务浏览器"})).toBeEnabled();
  });

  it("模型空档仍有执行权时不允许更改浏览器来源",async()=>{
    vi.mocked(client.automationStatus).mockResolvedValue({...extensionStatus,task:{phase:"running",authorized:true,reason:null,scope:"桌面任务",generation:1},paused:false});
    render(<CurrentTask />);
    expect(await screen.findByRole("button",{name:"重新生成连接地址"})).toBeDisabled();
    expect(screen.getByRole("button",{name:"使用任务浏览器"})).toBeDisabled();
  });

});
