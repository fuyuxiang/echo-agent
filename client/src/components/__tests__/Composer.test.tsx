import { describe, it, expect, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { FileText } from "lucide-react";
import userEvent from "@testing-library/user-event";
import { Composer } from "../Composer";
import * as agentClient from "@/lib/agent-client";

const base = { streaming: false, onSend: vi.fn(), onCancel: vi.fn() };

describe("Composer", () => {
  it("已绑定目录的会话底栏不显示目录控件", () => {
    const cwd = "/EchoAgent/Tasks/c2856c21-0e33-43a3-8541-bc06cebcdc89";
    render(<Composer {...base} showMeta compact cwd={cwd} />);
    expect(screen.getByRole("group", { name: "任务执行设置" })).not.toHaveTextContent(/工作目录|任务文件夹|c2856c21/);
  });

  it("会话加载完成、任务开始/结束、模型切换都自动同步容量", async () => {
    const info = (usagePct: number) => ({ context: { total: 100000, used: usagePct * 1000, usagePct } });
    const read = vi.spyOn(agentClient, "agentSessionInfo").mockResolvedValue({} as never);
    try {
      const view = render(<Composer {...base} usageSessionId="a" modelId="small" modelLoading />);
      await waitFor(() => expect(read).toHaveBeenCalledWith("a"));
      read.mockResolvedValue(info(30) as never);
      view.rerender(<Composer {...base} usageSessionId="a" modelId="small" modelLoading={false} />);
      await screen.findByRole("button", { name: "上下文已使用 30%" });
      read.mockResolvedValue(info(60) as never);
      view.rerender(<Composer {...base} streaming usageSessionId="a" modelId="small" />);
      await screen.findByRole("button", { name: "上下文已使用 60%" });
      read.mockResolvedValue(info(95) as never);
      view.rerender(<Composer {...base} usageSessionId="a" modelId="small" />);
      await screen.findByRole("button", { name: "上下文已使用 95%" });
      read.mockResolvedValue(info(20) as never);
      view.rerender(<Composer {...base} usageSessionId="a" modelId="large" />);
      await screen.findByRole("button", { name: "上下文已使用 20%" });
      view.unmount();
    } finally {
      read.mockRestore();
    }
  });

  it("停止请求等待期间阻止重复操作，保留新输入的草稿", async () => {
    let finish!: (accepted: boolean) => void;
    const onCancel = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const onEnqueue = vi.fn();
    render(<Composer {...base} streaming onCancel={onCancel} onEnqueue={onEnqueue} />);
    fireEvent.click(screen.getByRole("button", {name:"停止任务"}));
    expect(onCancel).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", {name:"正在停止"}));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, {target:{value:"保留补充要求"}});
    expect(screen.getByRole("button", {name:"加入队列"})).toBeDisabled();
    fireEvent.keyDown(input, {key:"Enter"});
    expect(onEnqueue).not.toHaveBeenCalled();
    await act(async () => finish(false));
    expect(screen.getByRole("button", {name:"加入队列"})).toBeEnabled();
    expect(input).toHaveValue("保留补充要求");
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("目录不可用时仍可以停止当前执行", async () => {
    const onCancel = vi.fn(async () => true);
    render(<Composer {...base} streaming sendDisabled onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("button", {name:"停止任务"}));
    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
  });

  it("普通回合正在被替换时保留停止按钮的等待状态", () => {
    render(<Composer {...base} streaming sendNowPending />);
    const stop = screen.getByRole("button", { name: "停止任务" });
    expect(stop).toBeDisabled();
    expect(stop).toHaveAttribute("aria-busy", "true");
  });

  it.each(["", "草稿"])("长期目标等待独立回合期间可停止，仍禁止重复入队：%s", async draft => {
    const onCancel = vi.fn(async () => true);
    const onEnqueue = vi.fn();
    render(<Composer {...base} streaming sendNowPending goalActive onCancel={onCancel} onEnqueue={onEnqueue}
      draft={draft} draftKey="goal" />);
    const stop = screen.getByRole("button", { name: "停止任务" });
    expect(stop).toBeEnabled();
    expect(stop).toHaveAttribute("aria-busy", "false");
    if (draft) {
      expect(screen.getByRole("button", { name: "加入队列" })).toBeDisabled();
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    }
    await act(async () => { fireEvent.click(stop); });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onEnqueue).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue(draft);
  });

  it("切换任务后，旧任务的停止请求不会阻止新任务发送", async () => {
    let finish!: () => void;
    const onCancel = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const onSend = vi.fn(async () => true);
    const view = render(<Composer {...base} streaming draftKey="old" onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("button", { name: "停止任务" }));
    view.rerender(<Composer {...base} draftKey="new" draft="新任务" onCancel={onCancel} onSend={onSend} />);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith("新任务", []));
    await act(async () => finish());
  });

  it("旧任务停止完成时不会解除新任务正在等待的停止操作", async () => {
    const completions: (() => void)[] = [];
    const onCancel = vi.fn(() => new Promise<void>(resolve => { completions.push(resolve); }));
    const view = render(<Composer {...base} streaming draftKey="old" onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("button", { name: "停止任务" }));
    view.rerender(<Composer {...base} streaming draftKey="new" onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("button", { name: "停止任务" }));
    expect(onCancel).toHaveBeenCalledTimes(2);
    await act(async () => completions[0]());
    expect(screen.getByRole("button", { name: "正在停止" })).toBeDisabled();
    await act(async () => completions[1]());
    expect(screen.getByRole("button", { name: "停止任务" })).toBeEnabled();
  });

  it("选择文件夹期间不能发送；取消后保留草稿并恢复提交", async () => {
    let resolve!: (cwd: string | null) => void;
    const picker = vi.spyOn(agentClient, "filesystemPickDirectory").mockImplementationOnce(() => new Promise(accept => { resolve = accept; }));
    const send = vi.fn(async () => true);
    render(<Composer {...base} onSend={send} showMeta cwd="/original" onSelectWorkspace={vi.fn()} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, {target:{value:"保留需求"}});
    fireEvent.click(screen.getByRole("button", {name:/工作目录：/}));
    fireEvent.keyDown(input, {key:"Enter"});
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByRole("button", {name:"发送"})).toBeDisabled();
    resolve(null);
    await waitFor(() => expect(screen.getByRole("button", {name:"发送"})).toBeEnabled());
    expect(input).toHaveValue("保留需求");
    fireEvent.keyDown(input, {key:"Enter"});
    await waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith("保留需求", []));
    picker.mockRestore();
  });

  it("相对文件引用切换目录前确认，普通文字与绝对引用直接切换并保留草稿附件", async () => {
    const picker = vi.spyOn(agentClient, "filesystemPickDirectory").mockResolvedValue("/other");
    const select = vi.fn();
    const view = render(<Composer {...base} showMeta draftKey="new-task" cwd="/original" defaultWorkspaceCwd="/default"
      onSelectWorkspace={select} externalText="请检查 @src/index.ts" externalAttachments={["/original/brief.md"]} externalTextNonce={1} />);
    try {
      const input = screen.getByRole("textbox");
      fireEvent.click(screen.getByRole("button", { name: /^工作目录：/ }));
      const dialog = await screen.findByRole("dialog", { name: "更改草稿的工作目录？" });
      expect(select).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
      expect(input).toHaveValue("请检查 @src/index.ts");
      expect(screen.getByRole("button", { name: "移除附件" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /^工作目录：/ }));
      fireEvent.click(await screen.findByRole("button", { name: "切换目录" }));
      await waitFor(() => expect(select).toHaveBeenCalledWith("/other", expect.any(HTMLButtonElement)));
      expect(input).toHaveValue("请检查 @src/index.ts");
      select.mockClear();
      fireEvent.change(input, { target: { value: "请检查 @/original/brief.md" } });
      fireEvent.click(screen.getByRole("button", { name: /^工作目录：/ }));
      await waitFor(() => expect(select).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByRole("button", { name: "移除附件" })).toBeInTheDocument();
      expect(input).toHaveValue("请检查 @/original/brief.md");
      fireEvent.change(input, { target: { value: "请检查 @src/index.ts" } });
      fireEvent.click(screen.getByRole("button", { name: "取消选择工作目录" }));
      await screen.findByRole("dialog", { name: "更改草稿的工作目录？" });
      view.rerender(<Composer {...base} showMeta draftKey="another-task" cwd="/original" defaultWorkspaceCwd="/default" onSelectWorkspace={select} />);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(select).toHaveBeenCalledTimes(1);
    } finally { view.unmount(); picker.mockRestore(); }
  });

  it("目录不可用时仍可编辑草稿，所有发送入口保持禁用", () => {
    const send = vi.fn();
    render(<Composer {...base} onSend={send} sendDisabled />);
    const input = screen.getByRole("textbox");
    expect(input).toBeEnabled();
    fireEvent.change(input, {target:{value:"恢复后继续"}});
    fireEvent.keyDown(input, {key:"Enter"});
    expect(send).not.toHaveBeenCalled();
    expect(input).toHaveValue("恢复后继续");
    expect(screen.getByRole("button", {name:"发送"})).toBeDisabled();
  });

  it("运行时 Enter 和主按钮都只入队，中文组合输入和换行不会提交", () => {
    const onEnqueue = vi.fn();
    const onCancel = vi.fn();
    render(<Composer {...base} streaming onEnqueue={onEnqueue} onCancel={onCancel} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, {target: {value: "下一步核验"}});
    fireEvent.keyDown(input, {key:"Enter", keyCode:229});
    fireEvent.keyDown(input, {key:"Enter", shiftKey:true});
    expect(onEnqueue).not.toHaveBeenCalled();
    fireEvent.keyDown(input, {key:"Enter"});
    expect(onEnqueue).toHaveBeenCalledExactlyOnceWith("下一步核验", []);
    fireEvent.change(input, {target: {value: "再生成报告"}});
    fireEvent.click(screen.getByRole("button", {name:"加入队列"}));
    expect(onEnqueue).toHaveBeenLastCalledWith("再生成报告", []);
    expect(input).toHaveValue("");
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", {name:"发送选项"})).toBeNull();
  });

  it("异步入队失败保留正文和附件，重试成功后才清空；等待期间不能重复提交", async () => {
    let finish!: (accepted: boolean) => void;
    const onEnqueue = vi.fn().mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }))
      .mockReturnValueOnce(true);
    render(<Composer {...base} streaming onEnqueue={onEnqueue}
      externalText="待保存" externalAttachments={["/tmp/方案.docx"]} externalTextNonce={1} />);
    const button = screen.getByRole("button", {name:"加入队列"});
    fireEvent.click(button);
    fireEvent.keyDown(screen.getByRole("textbox"), {key:"Enter"});
    expect(onEnqueue).toHaveBeenCalledOnce();
    expect(button).toBeDisabled();
    await act(async () => finish(false));
    expect(screen.getByRole("textbox")).toHaveValue("待保存");
    expect(screen.getByText("方案.docx")).toBeVisible();
    fireEvent.click(button);
    expect(onEnqueue).toHaveBeenLastCalledWith("待保存", ["/tmp/方案.docx"]);
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.getByRole("button", {name:"停止任务"})).toBeEnabled();
  });

  it("个人助理只把已确认接收方和阅读偏好绑定到当前附件，取消后保留草稿", async () => {
    const probe = vi.spyOn(agentClient, "documentCapabilities").mockResolvedValue({
      revision: "r1", planner: true, source: "local", status: "verified", directVision: true, maxImages: 2,
      recipient: "example.test / actual", scopedPdf: false,
    });
    try {
      const attachments = ["/tmp/报告.pptx"];
      const onSend = vi.fn(async () => false);
      render(<Composer {...base} onSend={onSend} assistantChat modelId="chosen" externalText="只看第 2 页"
        externalAttachments={attachments} externalTextNonce={1} />);
      const analysis = await screen.findByRole("button", { name: /附件分析/ });
      expect(analysis).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByText(/example.test/)).toBeNull();
      fireEvent.click(analysis);
      expect(await screen.findByText(/example.test.*不发原件/)).toHaveTextContent("发送后无法收回");
      fireEvent.click(screen.getByRole("radio", { name: "仅文字" }));
      fireEvent.click(analysis);
      expect(analysis).toHaveTextContent("仅文字");
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
      await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith("只看第 2 页", attachments,
        { modelId: "chosen", revision: "r1", mode: "text" }));
      expect(screen.getByRole("textbox")).toHaveValue("只看第 2 页");
      expect(screen.getByText("报告.pptx")).toBeVisible();
    } finally { probe.mockRestore(); }
  });

  it("后续会话不可复用首次领取的群附件，本轮须选择附件", async () => {
    const onSend = vi.fn(async () => true);
    const onToast = vi.fn();
    const { rerender } = render(<Composer {...base} sharedTask onSend={onSend} onToast={onToast}
      externalText="/read-all 核对" externalTextNonce={1} />);
    await screen.findByDisplayValue("/read-all 核对");
    expect(screen.queryByRole("button", { name: /全文核对任务附件/ })).toBeNull();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("群附件仅在首次执行时可用"));
    expect(onSend).not.toHaveBeenCalled();
    rerender(<Composer key="team" {...base} sharedTask onSend={onSend} onToast={onToast}
      externalAttachments={["/tmp/本轮.txt"]} externalTextNonce={1} />);
    await screen.findByText("本轮.txt");
    const readAll = screen.getByRole("button", { name: "全文核对任务附件（仅可见正文）" });
    expect(readAll).toHaveTextContent(/^全文核对$/);
    fireEvent.click(readAll);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith("/read-all", ["/tmp/本轮.txt"]));
    rerender(<Composer key="local" {...base} onSend={onSend} onToast={onToast}
      externalText="/read-all 核对" externalTextNonce={1} />);
    await screen.findByDisplayValue("/read-all 核对");
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(onToast).toHaveBeenCalledWith("请先选择可全文核对的文档或纯文本附件");
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("共享任务不将普通会话支持的 JSON 附件误报为可全文核对", async () => {
    const onSend = vi.fn(), onToast = vi.fn();
    render(<Composer {...base} sharedTask onSend={onSend} onToast={onToast} externalText="/read-all 核对"
      externalAttachments={["/tmp/rows.json"]} externalTextNonce={1} />);
    await screen.findByText("rows.json");
    expect(screen.queryByRole("button", { name: /全文核对任务附件/ })).toBeNull();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("团队全文核对仅支持"));
    expect(onSend).not.toHaveBeenCalled();
  });

  it("选择全文核对后按 Enter 提交正文和附件", async () => {
    const onSend = vi.fn(async () => true);
    const attachments = ["/tmp/样本.csv"];
    render(<Composer {...base} onSend={onSend} externalText="核对所有行"
      externalAttachments={attachments} externalTextNonce={1} />);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    await screen.findByRole("button", { name: "全文核对附件" });
    fireEvent.click(screen.getByRole("button", { name: "全文核对附件" }));
    const request = "/read-all 核对所有行";
    await waitFor(() => expect(input.selectionStart).toBe(request.length));
    expect(input).toHaveValue(request);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith(request, attachments));
  });

  it("空文本且无附件时不可发送", () => {
    const onSend = vi.fn();
    render(<Composer {...base} onSend={onSend} />);
    const input = screen.getByRole("textbox");
    const send = screen.getByRole("button", { name: "发送" });
    expect(send).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter", shiftKey: false });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("输入后 Enter 发送", () => {
    const onSend = vi.fn();
    render(<Composer {...base} onSend={onSend} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "你好 EchoAgent" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: false });
    expect(onSend).toHaveBeenCalledWith("你好 EchoAgent", []);
  });

  it("发送粘贴的中文技能指令，并将场景标签放在命令参数中", () => {
    const onSend = vi.fn();
    render(<Composer {...base} onSend={onSend} sceneTag={{ label: "报告", icon: FileText }} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "/PPT 制作 做季度汇报" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledExactlyOnceWith("/echo-presentation-outline 【报告】 做季度汇报", []);
  });

  it("apiReady=false 时输入禁用并显示配置提示,点击触发 onOpenSettings", () => {
    const onOpenSettings = vi.fn();
    render(<Composer {...base} apiReady={false} onOpenSettings={onOpenSettings} />);
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("暂无可用模型");
    fireEvent.click(screen.getByRole("button", { name: "打开模型设置" }));
    expect(onOpenSettings).toHaveBeenCalled();
  });

  it("会话加载只显示一处状态提示，不引导用户配置模型", () => {
    render(<Composer {...base} apiReady={false} setupHint="正在加载会话信息…" modelLoading models={[{ id: "model-a" }]} onModelChange={vi.fn()} />);
    expect(screen.getAllByText("正在加载会话信息…")).toHaveLength(1);
    expect(screen.getByRole("textbox")).toHaveAttribute("placeholder", "");
    expect(screen.getByRole("button", { name: "正在同步模型…" })).toBeDisabled();
    expect(screen.queryByText("请选择模型")).toBeNull();
  });

  it("配置按钮支持键盘打开设置", async () => {
    const onOpenSettings = vi.fn();
    render(<Composer {...base} apiReady={false} onOpenSettings={onOpenSettings} />);
    const user = userEvent.setup();
    await user.tab();
    expect(screen.getByRole("button", { name: "打开模型设置" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });

  it("支持在未配置模型时显示定制引导", () => {
    render(
      <Composer
        {...base}
        apiReady={false}
        setupHint="请先在「设置 → 模型」配置模型"
      />,
    );
    expect(screen.getByText("请先在「设置 → 模型」配置模型")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeDisabled();
  });

  it("模型不可用时任务执行设置整体禁用", () => {
    const props = { ...base, showMeta: true, onSelectWorkspace: vi.fn(), defaultWorkspaceCwd: "/default", onOpenSettings: vi.fn() };
    const view = render(<Composer {...props} apiReady={false} />);
    expect(screen.getByRole("button", { name: /^工作目录/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "请求批准" })).toBeDisabled();
    view.rerender(<Composer {...props} apiReady />);
    expect(screen.getByRole("button", { name: /^工作目录/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: "请求批准" })).toBeEnabled();
  });

  it("showMeta 时渲染权限模式选择器（PermissionPicker）", () => {
    // 未创建的当前任务默认 ask → 触发器显示"请求批准"。
    render(<Composer {...base} showMeta onPlaceholder={vi.fn()} />);
    expect(screen.getByText(/请求批准/)).toBeInTheDocument();
  });

  it("未传入工作空间数据时不展示无效入口", () => {
    render(<Composer {...base} showMeta />);
    expect(screen.queryByText("选择工作空间")).toBeNull();
  });

  it("首页布局由 homeLayout 显式控制，不由 showMeta 与 compact 推导", () => {
    const view = render(<Composer {...base} showMeta />);
    expect(view.container.querySelector(".echo-composer")).not.toHaveClass("echo-composer--home");
    expect(view.container.querySelector(".echo-composer-wrap")).not.toHaveClass("echo-composer-wrap--home");
    view.rerender(<Composer {...base} showMeta homeLayout />);
    expect(view.container.querySelector(".echo-composer")).toHaveClass("echo-composer--home");
    expect(view.container.querySelector(".echo-composer-wrap")).toHaveClass("echo-composer-wrap--home");
  });

  it("后端拒绝发送时保留输入与草稿", async () => {
    const onDraftChange = vi.fn();
    const onSend = vi.fn().mockResolvedValue(false);
    render(
      <Composer
        {...base}
        onSend={onSend}
        draft="不能丢失"
        draftKey="s1"
        onDraftChange={onDraftChange}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("不能丢失");
    expect(onDraftChange).not.toHaveBeenCalledWith("");
  });

  it("streaming 时显示停止按钮", () => {
    const onCancel = vi.fn();
    render(<Composer {...base} streaming onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("button", { name: "停止任务" }));
    expect(onCancel).toHaveBeenCalled();
  });

  it.each([
    ["补充要求", []],
    ["", ["/tmp/方案.docx"]],
    ["补充要求", ["/tmp/方案.docx"]],
  ])("正文或附件可入队，同时保留停止入口：%s %j", (draft, attachments) => {
    const onCancel = vi.fn();
    const onEnqueue = vi.fn();
    const { container } = render(<Composer {...base} streaming onCancel={onCancel} onEnqueue={onEnqueue}
      externalText={draft} externalAttachments={attachments} externalTextNonce={1} />);
    expect(container.querySelectorAll(".echo-composer__send")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "停止任务" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "加入队列" }), { detail: 1 });
    expect(onEnqueue).toHaveBeenCalledExactlyOnceWith(draft || "请分析附件。", attachments);
    fireEvent.click(screen.getByRole("button", { name: "停止任务" }), { detail: 2 });
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  it.each(["Enter", "click"])("运行中用 %s 提交 /stop 会停止并清除命令草稿", async (method) => {
    const onControl = vi.fn().mockResolvedValue(true);
    const onEnqueue = vi.fn();
    render(
      <Composer
        {...base}
        streaming
        onControl={onControl}
        onEnqueue={onEnqueue}
      />,
    );
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "/stop" } });
    if (method === "Enter") fireEvent.keyDown(input, { key: "Enter", shiftKey: false });
    else fireEvent.click(screen.getByRole("button", { name: "停止任务" }));
    await waitFor(() => expect(onControl).toHaveBeenCalledWith("stop"));
    expect(onEnqueue).not.toHaveBeenCalled();
    expect((input as HTMLTextAreaElement).value).toBe("");
  });

  it("运行中输入普通短句仍按消息排队，不取消任务", async () => {
    const onControl = vi.fn();
    const onEnqueue = vi.fn().mockResolvedValue(true);
    render(<Composer {...base} streaming onControl={onControl} onEnqueue={onEnqueue} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "停一下" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onEnqueue).toHaveBeenCalledOnce());
    expect(onEnqueue.mock.calls[0][0]).toBe("停一下");
    expect(onControl).not.toHaveBeenCalled();
  });

  it("缺少队列能力时保留草稿，不能退回隐式中断发送", () => {
    const onSend = vi.fn();
    render(<Composer {...base} streaming onSend={onSend} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "选择 2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("button", {name:"加入队列"})).toBeDisabled();
    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue("选择 2");
  });

  it("结构化提问待回答时由问题卡片独占交互", () => {
    const onEnqueue = vi.fn();
    render(
      <Composer
        {...base}
        streaming
        awaitingQuestion
        onEnqueue={onEnqueue}
        draft="保留的草稿"
        draftKey="s1"
      />,
    );
    const input = screen.getByRole("textbox");
    expect(input).toBeDisabled();
    expect(screen.queryByRole("button", { name: "中断当前回复并立即发送" })).toBeNull();
    expect((input as HTMLTextAreaElement).value).toBe("保留的草稿");
  });

  it("取消请求进行中禁用停止按钮，避免重复提交", () => {
    const onCancel = vi.fn();
    render(<Composer {...base} streaming cancelling onCancel={onCancel} />);
    const stop = screen.getByRole("button", { name: "正在停止" });
    expect(stop).toBeDisabled();
    fireEvent.click(stop);
    expect(onCancel).not.toHaveBeenCalled();
  });

  // ---------- 按会话持久化草稿 ----------
  it("draft + draftKey 初始回填草稿内容", () => {
    render(
      <Composer
        {...base}
        draft="北京天气怎么样"
        draftKey="s1"
      />,
    );
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "北京天气怎么样",
    );
  });

  it("draftKey 变化时回填新草稿(切会话场景)", () => {
    const { rerender } = render(
      <Composer {...base} draft="会话A草稿" draftKey="s1" />,
    );
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "会话A草稿",
    );
    rerender(<Composer {...base} draft="会话B草稿" draftKey="s2" />);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "会话B草稿",
    );
  });

  it("用户输入触发 onDraftChange 并带上最新文本", () => {
    const onDraftChange = vi.fn();
    render(
      <Composer {...base} draft="" draftKey="s1" onDraftChange={onDraftChange} />,
    );
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "你好" },
    });
    expect(onDraftChange).toHaveBeenCalledWith("你好");
  });

  it("草稿回填(draftKey 变化)不触发 onDraftChange(避免把恢复内容当用户输入回写)", () => {
    const onDraftChange = vi.fn();
    const { rerender } = render(
      <Composer {...base} draft="" draftKey="s1" onDraftChange={onDraftChange} />,
    );
    onDraftChange.mockClear();
    rerender(
      <Composer {...base} draft="恢复出来的字" draftKey="s2" onDraftChange={onDraftChange} />,
    );
    expect(onDraftChange).not.toHaveBeenCalled();
  });

  it("发送后清空草稿(onDraftChange 收到空串)", () => {
    const onDraftChange = vi.fn();
    render(
      <Composer {...base} draft="待发送" draftKey="s1" onDraftChange={onDraftChange} />,
    );
    onDraftChange.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onDraftChange).toHaveBeenLastCalledWith("");
  });

  // ---------- 消息队列:流式时入队 ----------
  it("将中文技能指令按运行时命令加入队列", () => {
    const onEnqueue = vi.fn();
    render(<Composer {...base} streaming onEnqueue={onEnqueue} draft="/发票识别 整理台账" draftKey="s1" />);
    fireEvent.click(screen.getByRole("button", { name: "加入队列" }));
    expect(onEnqueue).toHaveBeenCalledExactlyOnceWith("/echo-invoice-recognition 整理台账", []);
  });

  it("streaming + onEnqueue 时显示入队按钮,点击触发 onEnqueue 并清空输入", () => {
    const onEnqueue = vi.fn();
    const onDraftChange = vi.fn();
    render(
      <Composer
        {...base}
        streaming
        onEnqueue={onEnqueue}
        draft="排队中"
        draftKey="s1"
        onDraftChange={onDraftChange}
      />,
    );
    // 入队按钮可访问名 = "加入队列"。
    const btn = screen.getByRole("button", { name: "加入队列" });
    fireEvent.click(btn);
    expect(onEnqueue).toHaveBeenCalledWith("排队中", []);
    expect(onDraftChange).toHaveBeenLastCalledWith("");
  });

  it("streaming 但文本为空时不渲染入队按钮", () => {
    render(
      <Composer {...base} streaming onEnqueue={vi.fn()} draft="" draftKey="s1" />,
    );
    expect(screen.queryByRole("button", { name: "加入队列" })).toBeNull();
    // 停止按钮仍在。
    expect(screen.getByRole("button", { name: "停止任务" })).toBeInTheDocument();
  });

  it("未传 onEnqueue 时 streaming 主按钮显示不可用的入队状态", () => {
    render(<Composer {...base} streaming draft="x" draftKey="s1" />);
    expect(screen.getByRole("button", { name: "加入队列" })).toBeDisabled();
  });

  // ---------- 输入历史(arrow-key recall)----------
  it("发送后按 ↑ 召回上一条历史,按 ↓ 回到输入框", () => {
    const onSend = vi.fn();
    render(<Composer {...base} onSend={onSend} />);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    // 发送一条。
    fireEvent.change(input, { target: { value: "第一条" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: false });
    expect(onSend).toHaveBeenCalledWith("第一条", []);
    // 输入框已清空;按 ↑ 召回「第一条」。
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("第一条");
    // 按 ↓ 回到输入框(空)。
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  it("多次发送后 ↑ 连续上翻历史", () => {
    const onSend = vi.fn();
    render(<Composer {...base} onSend={onSend} />);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "a" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: false });
    fireEvent.change(input, { target: { value: "b" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: false });
    // ↑ → b(最新),再 ↑ → a。
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("b");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("a");
  });

  // ---------- 桌面 Slash 命令 ----------
  it("桌面 Slash 命令由客户端处理，不会作为普通消息发送", async () => {
    const onSend = vi.fn();
    const onClientSlashCommand = vi.fn().mockResolvedValue(true);
    const onDraftChange = vi.fn();
    render(
      <Composer
        {...base}
        onSend={onSend}
        onClientSlashCommand={onClientSlashCommand}
        onDraftChange={onDraftChange}
      />,
    );
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "/settings model" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: false });

    await waitFor(() => expect(onClientSlashCommand).toHaveBeenCalledWith({
      name: "settings",
      args: "model",
    }));
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe("");
    expect(onDraftChange).toHaveBeenLastCalledWith("");
  });

  it("客户端拒绝 Slash 命令时保留输入", async () => {
    const onSend = vi.fn();
    const onClientSlashCommand = vi.fn().mockResolvedValue(false);
    render(
      <Composer
        {...base}
        draft="/plan maybe"
        draftKey="s1"
        onSend={onSend}
        onClientSlashCommand={onClientSlashCommand}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(onClientSlashCommand).toHaveBeenCalled());
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("/plan maybe");
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each(["flush", "dream"])("记忆命令 /%s 由维护接口处理，不会误发给模型", async name => {
    const onSend = vi.fn();
    const onClientSlashCommand = vi.fn().mockResolvedValue(true);
    render(<Composer {...base} draft={`/${name}`} draftKey="s1" onSend={onSend} onClientSlashCommand={onClientSlashCommand} />);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(onClientSlashCommand).toHaveBeenCalledWith({ name, args: "" }));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  it.each(["flush", "dream", "plan"])("多会话容器关闭 Slash 控制后，/%s 保留为消息内容", async name => {
    const onSend = vi.fn();
    const onClientSlashCommand = vi.fn();
    const onToast = vi.fn();
    render(<Composer {...base} slashCommandsEnabled={false} draft={`/${name}`} draftKey="group:one"
      onSend={onSend} onClientSlashCommand={onClientSlashCommand} onToast={onToast} />);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith(`/${name}`, []));
    expect(onClientSlashCommand).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalledWith(expect.stringContaining(`/${name}`));
  });

  it("运行时 Slash 命令仍按原始文本交给 Agent", () => {
    const onSend = vi.fn();
    const onClientSlashCommand = vi.fn();
    render(
      <Composer
        {...base}
        draft="/acme:review staged"
        draftKey="s1"
        onSend={onSend}
        onClientSlashCommand={onClientSlashCommand}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onClientSlashCommand).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledWith("/acme:review staged", []);
  });

  // ---------- 已选专家取消 ----------
  it("只在编辑区上方显示已选专家", () => {
    const onDismissExpert = vi.fn();
    render(
      <Composer
        {...base}
        activeExpertName="小坦克"
        onDismissExpert={onDismissExpert}
      />,
    );
    const badge = screen.getByRole("button", { name: "移除已选专家" }).closest(".echo-composer__expert-badge");
    expect(badge).toHaveTextContent("小坦克");
    expect(badge?.closest(".echo-composer__footer")).toBeNull();
    expect((badge!.compareDocumentPosition(screen.getByRole("textbox")) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);
  });

  it("点击顶部 chip 的移除按钮触发 onDismissExpert 且不影响输入框文本", () => {
    const onDismissExpert = vi.fn();
    render(
      <Composer
        {...base}
        activeExpertName="小坦克"
        draft="已预填的 quickPrompt"
        draftKey="s1"
        onDismissExpert={onDismissExpert}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "移除已选专家" }));
    expect(onDismissExpert).toHaveBeenCalledTimes(1);
    // 输入框文本保留:dismiss 只撤销专家身份,不破坏用户已输入/预填的内容。
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "已预填的 quickPrompt",
    );
  });

  it("未传 onDismissExpert 时仍显示徽标,不抛错(向下兼容旧调用方)", () => {
    expect(() =>
      render(<Composer {...base} activeExpertName="小坦克" />),
    ).not.toThrow();
    // 没有移除按钮 — 旧路径下行为不变。
    expect(screen.queryByRole("button", { name: "移除已选专家" })).toBeNull();
  });

  it("恢复草稿中的行内技能并发送原有命令文本", async () => {
    const skills = vi.spyOn(agentClient, "skillsList").mockResolvedValue([
      { name: "factory-acceptance", displayName: "软件交付验收", enabled: true },
    ]);
    const onSend = vi.fn();
    const draft = "请用 /factory-acceptance 核对交付结果";
    try {
      render(<Composer {...base} draftKey="skill-draft" draft={draft} onSend={onSend} />);
      const chip = await screen.findByText("软件交付验收");
      expect(screen.getByRole("textbox")).toContainElement(chip);
      expect(chip.closest(".echo-composer__skill")).toHaveAttribute("title", "/factory-acceptance");
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
      expect(onSend).toHaveBeenCalledExactlyOnceWith(draft, []);
    } finally {
      skills.mockRestore();
    }
  });

  it("编辑重发时同时恢复正文和附件", () => {
    const onSend = vi.fn();
    render(
      <Composer
        {...base}
        onSend={onSend}
        externalText="请继续优化"
        externalAttachments={["/tmp/方案.docx"]}
        externalTextNonce={1}
      />,
    );
    expect(screen.getByText("方案.docx")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledWith("请继续优化", ["/tmp/方案.docx"]);
  });
});

it("输入卡空白可聚焦，按钮和已有选区保持各自交互", () => {
  const {container} = render(<Composer {...base} />);
  const input = screen.getByRole("textbox") as HTMLTextAreaElement;
  const card = container.querySelector(".echo-composer")!;
  fireEvent.click(card);
  expect(input).toHaveFocus();
  fireEvent.change(input, {target:{value:"保留选中的中文"}});
  input.setSelectionRange(0, 2);
  input.blur();
  fireEvent.click(card);
  expect(input).not.toHaveFocus();
  expect(input.selectionStart).toBe(0);
  expect(input.selectionEnd).toBe(2);
});

it("中文组合输入 Enter 不发送，Shift+Enter 不发送", () => {
  const onSend = vi.fn();
  render(<Composer {...base} onSend={onSend} />);
  const input = screen.getByRole("textbox");
  fireEvent.change(input, {target:{value:"中文输入"}});
  fireEvent.keyDown(input, {key:"Enter", isComposing:true});
  fireEvent.keyDown(input, {key:"Enter", shiftKey:true});
  expect(onSend).not.toHaveBeenCalled();
});

it("WebView2 组合状态与最终 229 Enter 都不误发送或选择命令", () => {
  const onSend = vi.fn();
  render(<Composer {...base} onSend={onSend} />);
  const input = screen.getByRole("textbox");
  fireEvent.change(input, {target:{value:"中文候选"}});
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, {key:"Enter", isComposing:false});
  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, {key:"Enter", keyCode:229});
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.keyDown(input, {key:"Enter"});
  expect(onSend).toHaveBeenCalledWith("中文候选", []);
});
