import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Composer } from "../Composer";
import { changeShortcut, useKeyboardShortcuts } from "@/lib/keyboard-shortcuts";
import {
  createWebSpeechAsrProvider, registerAsrProvider, resetVoiceRegistry,
  type AsrProvider, type SpeechRecognitionLike,
} from "@/lib/voice-contract";

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke,
}));

const props = { streaming: false, apiReady: true, onSend: vi.fn(() => true), onCancel: vi.fn() };
const microphone = () => screen.getByRole("button", { name: "语音输入" });
const input = () => screen.getByRole("textbox");
const result = (text: string, isFinal = true) => ({ resultIndex: 0, results: [{ isFinal, 0: { transcript: text } }] });
const alt = { key: "Alt", code: "AltLeft", altKey: true };
const altRelease = { ...alt, altKey: false };
const holdAlt = () => act(() => vi.advanceTimersByTime(350));

function dictation() {
  const rounds: SpeechRecognitionLike[] = [];
  registerAsrProvider(createWebSpeechAsrProvider({
    isAvailable: () => true,
    createRecognition: () => {
      const rec: SpeechRecognitionLike = {
        lang: "", continuous: false, interimResults: false,
        start: vi.fn(), stop: vi.fn(), abort: vi.fn(),
        onresult: null, onerror: null, onend: null,
      };
      rounds.push(rec);
      return rec;
    },
  }));
  return rounds;
}

beforeEach(() => {
  localStorage.clear();
  useKeyboardShortcuts.setState({ shortcuts: {} });
  resetVoiceRegistry();
  vi.clearAllMocks();
  invoke.mockReset().mockResolvedValue(null);
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  resetVoiceRegistry();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Composer continuous voice input", () => {
  it("starts on a deliberate Alt hold and ends on release without sending", () => {
    const rounds = dictation();
    render(<Composer {...props} />);
    const field = input();
    field.focus();
    const alt = { key: "Alt", code: "AltLeft", altKey: true };
    fireEvent.keyDown(field, alt);
    act(() => vi.advanceTimersByTime(100));
    fireEvent.keyUp(field, { ...alt, altKey: false });
    act(() => vi.advanceTimersByTime(500));
    expect(rounds).toHaveLength(0);

    fireEvent.keyDown(field, alt);
    act(() => vi.advanceTimersByTime(350));
    expect(microphone()).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("正在聆听")).toBeVisible();
    fireEvent.keyUp(field, { ...alt, altKey: false });
    expect(rounds[0].stop).toHaveBeenCalledOnce();
    act(() => { rounds[0].onresult?.(result("语音草稿")); rounds[0].onend?.(); });
    expect(screen.queryByText("正在聆听")).not.toBeInTheDocument();
    expect(field).toHaveValue("语音草稿");
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("does not turn a modifier chord or a blurred input into a recording", () => {
    const rounds = dictation();
    render(<Composer {...props} />);
    const field = input();
    field.focus();
    const alt = { key: "Alt", code: "AltLeft", altKey: true };
    fireEvent.keyDown(field, alt);
    fireEvent.keyDown(field, { key: "a", code: "KeyA", altKey: true });
    act(() => vi.advanceTimersByTime(600));
    fireEvent.keyDown(field, alt);
    fireEvent.blur(field);
    act(() => vi.advanceTimersByTime(600));
    expect(rounds).toHaveLength(0);
  });

  it("refines only the completed dictation across recognition rounds and keeps the earlier draft", async () => {
    const rounds = dictation();
    const refined = "将登录失败提示放在密码框下方，并补充测试。";
    invoke.mockResolvedValue(refined);
    render(<Composer {...props} modelId="personal/model" />);
    fireEvent.change(input(), { target: { value: "已有草稿" } });
    fireEvent.click(microphone());
    act(() => {
      rounds[0].onresult?.(result("登录失败提示放顶部，"));
      rounds[0].onend?.();
      vi.advanceTimersByTime(300);
    });
    expect(invoke).not.toHaveBeenCalledWith("refine_dictation", expect.anything());
    fireEvent.click(microphone());
    await act(async () => {
      rounds[1].onresult?.(result("哦不对，放密码框下面，再补个测试。"));
      rounds[1].onend?.();
    });
    expect(invoke.mock.calls.filter(([command]) => command === "refine_dictation")).toEqual([
      ["refine_dictation", {
        transcript: "登录失败提示放顶部，哦不对，放密码框下面，再补个测试。",
        modelId: "personal/model",
      }],
    ]);
    expect(input()).toHaveValue(`已有草稿 ${refined}`);
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("keeps the visible raw transcript when refinement fails", async () => {
    const rounds = dictation();
    invoke.mockImplementation(command => command === "refine_dictation"
      ? Promise.reject(new Error("model timed out")) : Promise.resolve(null));
    render(<Composer {...props} />);
    fireEvent.click(microphone());
    fireEvent.click(microphone());
    await act(async () => {
      rounds[0].onresult?.(result("原始语音草稿"));
      rounds[0].onend?.();
    });
    expect(input()).toHaveValue("原始语音草稿");
  });

  it.each([
    ["edit", "我修改的草稿"],
    ["send", ""],
    ["switch", "另一条草稿"],
  ])("ignores a pending refinement after a draft %s", async (action, expected) => {
    const rounds = dictation();
    let resolveRefinement!: (text: string) => void;
    invoke.mockImplementation(command => command === "refine_dictation"
      ? new Promise<string>(resolve => { resolveRefinement = resolve; }) : Promise.resolve(null));
    const view = render(<Composer {...props} />);
    fireEvent.click(microphone());
    fireEvent.click(microphone());
    act(() => {
      rounds[0].onresult?.(result("原始语音草稿"));
      rounds[0].onend?.();
    });
    expect(input()).toHaveValue("原始语音草稿");
    if (action === "edit") {
      fireEvent.change(input(), { target: { value: "我修改的草稿" } });
    } else if (action === "send") {
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "发送" })));
      expect(props.onSend).toHaveBeenCalledExactlyOnceWith("原始语音草稿", []);
    } else {
      view.rerender(<Composer {...props} draftKey="another" draft="另一条草稿" />);
    }
    await act(async () => resolveRefinement("迟到的整理结果"));
    expect(input()).toHaveValue(expected);
  });

  it("starts a hold-to-talk dictation while the task input is not focused", () => {
    const rounds = dictation();
    render(<Composer {...props} />);
    const alt = { key: "Alt", code: "AltLeft", altKey: true };
    fireEvent.keyDown(document.body, alt);
    act(() => vi.advanceTimersByTime(350));
    expect(rounds).toHaveLength(1);
    // 落点必须可见:任务输入框接管焦点,用户能看到识别文字写在哪里。
    expect(input()).toHaveFocus();
    expect(microphone()).toHaveAttribute("aria-pressed", "true");
    act(() => rounds[0].onresult?.(result("在输入框外说的话")));
    expect(input()).toHaveValue("在输入框外说的话");
    fireEvent.keyUp(document.body, { ...alt, altKey: false });
    expect(rounds[0].stop).toHaveBeenCalledOnce();
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("does not take the keyboard away from another text field", () => {
    const rounds = dictation();
    render(<><input aria-label="其它输入框" /><Composer {...props} /></>);
    const other = screen.getByLabelText("其它输入框");
    other.focus();
    const alt = { key: "Alt", code: "AltLeft", altKey: true };
    fireEvent.keyDown(other, alt);
    act(() => vi.advanceTimersByTime(600));
    expect(rounds).toHaveLength(0);
    expect(other).toHaveFocus();
  });

  it("can release the recording after focus has moved to another field", () => {
    const rounds = dictation();
    render(<><input aria-label="查找会话" /><Composer {...props} /></>);
    const field = screen.getByRole("textbox", { name: "输入问题或任务" });
    const search = screen.getByRole("textbox", { name: "查找会话" });
    act(() => field.focus());
    fireEvent.keyDown(field, alt);
    holdAlt();
    act(() => search.focus());
    expect(rounds[0].stop).not.toHaveBeenCalled();
    fireEvent.keyUp(search, altRelease);
    expect(rounds[0].stop).toHaveBeenCalledOnce();
    expect(search).toHaveFocus();
    expect(screen.getByText("正在结束")).toBeVisible();
    act(() => { rounds[0].onresult?.(result("语音草稿")); rounds[0].onend?.(); });
    expect(field).toHaveValue("语音草稿");
    expect(screen.queryByText("正在结束")).not.toBeInTheDocument();
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("cancels a pending hold when another field takes focus", () => {
    const rounds = dictation();
    render(<><input aria-label="查找会话" /><Composer {...props} /></>);
    const search = screen.getByRole("textbox", { name: "查找会话" });
    fireEvent.keyDown(document.body, alt);
    act(() => search.focus());
    holdAlt();
    expect(search).toHaveFocus();
    expect(rounds).toHaveLength(0);

    act(() => search.blur());
    fireEvent.keyUp(document.body, altRelease);
    fireEvent.keyDown(document.body, alt);
    holdAlt();
    expect(rounds).toHaveLength(1);
  });

  it.each(["pending", "listening"])("ends a %s hold when the draft is hidden", async phase => {
    const rounds = dictation();
    const draft = (hidden: boolean) => <div hidden={hidden}><Composer {...props} /></div>;
    const view = render(draft(false));
    fireEvent.keyDown(document.body, alt);
    if (phase === "listening") holdAlt();
    await act(async () => view.rerender(draft(true)));
    holdAlt();
    if (phase === "listening") expect(rounds[0].stop).toHaveBeenCalledOnce();
    else expect(rounds).toHaveLength(0);
  });

  it("stops a hold when the window loses focus even without an Alt keyup", () => {
    const rounds = dictation();
    render(<Composer {...props} />);
    fireEvent.keyDown(document.body, alt);
    holdAlt();
    fireEvent.blur(window);
    fireEvent.keyUp(document.body, altRelease);
    expect(rounds[0].stop).toHaveBeenCalledOnce();
  });

  it("does not carry a pending hold over to a different draft", () => {
    const rounds = dictation();
    const view = render(<Composer {...props} draftKey="first" />);
    fireEvent.keyDown(document.body, alt);
    view.rerender(<Composer {...props} draftKey="second" draft="另一个任务" />);
    holdAlt();
    expect(rounds).toHaveLength(0);
    expect(input()).toHaveValue("另一个任务");
  });

  it("keeps the current focus if the shortcut cannot start speech recognition", () => {
    vi.stubGlobal("SpeechRecognition", undefined);
    vi.stubGlobal("webkitSpeechRecognition", undefined);
    const onToast = vi.fn();
    render(<><button type="button">会话列表</button><Composer {...props} onToast={onToast} /></>);
    const button = screen.getByRole("button", { name: "会话列表" });
    act(() => button.focus());
    fireEvent.keyDown(button, alt);
    holdAlt();
    expect(button).toHaveFocus();
    expect(onToast).toHaveBeenCalledExactlyOnceWith("当前环境不支持语音输入");
  });

  it("does not start dictation behind an open dialog or a blocked task input", () => {
    const rounds = dictation();
    const { unmount } = render(<><div role="dialog" aria-label="弹窗" /><Composer {...props} /></>);
    const alt = { key: "Alt", code: "AltLeft", altKey: true };
    fireEvent.keyDown(document.body, alt);
    act(() => vi.advanceTimersByTime(600));
    expect(rounds).toHaveLength(0);
    unmount();

    render(<Composer {...props} awaitingQuestion />);
    fireEvent.keyDown(document.body, alt);
    act(() => vi.advanceTimersByTime(600));
    expect(rounds).toHaveLength(0);
  });

  it("preserves manual edits after release even when final recognition arrives later", () => {
    const rounds = dictation();
    render(<Composer {...props} />);
    const field = input();
    fireEvent.change(field, { target: { value: "原草稿" } });
    field.focus();
    const alt = { key: "Alt", code: "AltLeft", altKey: true };
    fireEvent.keyDown(field, alt);
    act(() => vi.advanceTimersByTime(350));
    const lateResult = rounds[0].onresult!;
    act(() => lateResult(result("语音草稿", false)));
    fireEvent.keyUp(field, { ...alt, altKey: false });
    expect(rounds[0].stop).toHaveBeenCalledOnce();

    fireEvent.change(field, { target: { value: "原草稿 语音草稿，手动补充" } });
    act(() => lateResult(result("最终识别")));
    expect(field).toHaveValue("原草稿 语音草稿，手动补充");
    expect(microphone()).toHaveAttribute("aria-pressed", "false");
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("uses the configured voice chord and keeps the microphone button after clearing it", () => {
    const rounds = dictation();
    expect(changeShortcut("voice", "Alt+Shift+KeyV")).toBeUndefined();
    render(<Composer {...props} />);
    const chord = { key: "v", code: "KeyV", altKey: true, shiftKey: true };
    fireEvent.keyDown(input(), chord);
    expect(rounds).toHaveLength(1);
    fireEvent.keyDown(input(), chord);
    expect(rounds[0].stop).toHaveBeenCalledOnce();
    act(() => { rounds[0].onend?.(); changeShortcut("voice", null); });
    fireEvent.keyDown(input(), chord);
    expect(rounds).toHaveLength(1);
    fireEvent.click(microphone());
    expect(rounds).toHaveLength(2);
  });

  it("leaves Enter on a focused button when voice is bound to Enter", async () => {
    vi.useRealTimers();
    const rounds = dictation();
    const onClick = vi.fn();
    expect(changeShortcut("send", "Ctrl+Enter")).toBeUndefined();
    expect(changeShortcut("voice", "Enter")).toBeUndefined();
    render(<><button type="button" onClick={onClick}>新建任务</button><Composer {...props} /></>);
    const button = screen.getByRole("button", { name: "新建任务" });
    act(() => button.focus());
    await userEvent.keyboard("{Enter}");
    expect(onClick).toHaveBeenCalledOnce();
    expect(button).toHaveFocus();
    expect(rounds).toHaveLength(0);
  });

  it("uses a bound Enter once without picking an open file suggestion", async () => {
    vi.useRealTimers();
    const rounds = dictation();
    expect(changeShortcut("send", "Ctrl+Enter")).toBeUndefined();
    expect(changeShortcut("voice", "Enter")).toBeUndefined();
    render(<Composer {...props} cwd="/work" filePaths={["report.md"]} />);
    const field = input();
    act(() => field.focus());
    fireEvent.change(field, { target: { value: "核对 @rep" } });
    await screen.findByRole("option", { name: /report.md/ });
    await userEvent.keyboard("{Enter}");
    expect(rounds).toHaveLength(1);
    expect(rounds[0].abort).not.toHaveBeenCalled();
    expect(field).toHaveValue("核对 @rep");
    expect(microphone()).toHaveAttribute("aria-pressed", "true");
  });

  it("uses the configured send and newline shortcuts", async () => {
    expect(changeShortcut("send", "Ctrl+Enter")).toBeUndefined();
    expect(changeShortcut("newline", "Alt+Enter")).toBeUndefined();
    render(<Composer {...props} />);
    const field = input() as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "第一行" } });
    field.setSelectionRange(3, 3);
    const enter = { key: "Enter", code: "Enter" };
    fireEvent.keyDown(field, enter);
    expect(props.onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { ...enter, altKey: true });
    expect(field).toHaveValue("第一行\n");
    fireEvent.change(field, { target: { value: "第一行\n第二行" } });
    await act(async () => { fireEvent.keyDown(field, { ...enter, ctrlKey: true }); });
    expect(props.onSend).toHaveBeenCalledExactlyOnceWith("第一行\n第二行", []);
  });

  it("keeps listening after a pause and appends the second sentence without duplication or sending", () => {
    const rounds = dictation();
    const onToast = vi.fn();
    render(<Composer {...props} onToast={onToast} />);
    fireEvent.click(microphone());
    act(() => rounds[0].onresult?.(result("你好。")));
    act(() => {
      rounds[0].onend?.();
      vi.advanceTimersByTime(300);
    });
    expect(microphone()).toHaveAttribute("aria-pressed", "true");
    expect(microphone()).toHaveAttribute("title", "停止语音输入");
    act(() => {
      rounds[1].onresult?.(result("今天天气怎么样", false));
      rounds[1].onresult?.(result("今天天气怎么样？"));
      rounds[1].onresult?.(result("今天天气怎么样？"));
    });
    expect(input()).toHaveValue("你好。今天天气怎么样？");
    expect(props.onSend).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });

  it("ends on an explicit click, collects the final result, and does not restart", () => {
    const rounds = dictation();
    render(<Composer {...props} />);
    fireEvent.click(microphone());
    act(() => rounds[0].onresult?.(result("最后一句", false)));
    fireEvent.click(microphone());
    expect(rounds[0].stop).toHaveBeenCalledOnce();
    act(() => {
      rounds[0].onresult?.(result("最后一句。"));
      rounds[0].onend?.();
      vi.advanceTimersByTime(1000);
    });
    expect(microphone()).toHaveAttribute("aria-pressed", "false");
    expect(input()).toHaveValue("最后一句。");
    expect(rounds).toHaveLength(1);
  });

  it("can stop while a restart is pending and ignores callbacks from an earlier dictation", () => {
    const rounds = dictation();
    render(<Composer {...props} />);
    fireEvent.click(microphone());
    const lateResult = rounds[0].onresult!;
    act(() => {
      rounds[0].onresult?.(result("第一轮。"));
      rounds[0].onend?.();
    });
    fireEvent.click(microphone());
    act(() => vi.advanceTimersByTime(1000));
    expect(rounds).toHaveLength(1);
    expect(microphone()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(microphone());
    act(() => {
      rounds[1].onresult?.(result("第二轮。"));
      lateResult(result("旧录音的迟到文字"));
    });
    expect(input()).toHaveValue("第一轮。 第二轮。");
    expect(microphone()).toHaveAttribute("aria-pressed", "true");
  });

  it.each([false, true])("sending or enqueueing stops dictation and cannot repopulate the consumed draft (streaming=%s)", async streaming => {
    const rounds = dictation();
    const onEnqueue = vi.fn(() => true);
    render(<Composer {...props} streaming={streaming} onEnqueue={onEnqueue} />);
    fireEvent.click(microphone());
    const lateResult = rounds[0].onresult!;
    const lateEnd = rounds[0].onend!;
    act(() => rounds[0].onresult?.(result("待发送语音", false)));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: streaming ? "加入队列" : "发送" })));
    expect(streaming ? onEnqueue : props.onSend).toHaveBeenCalledExactlyOnceWith("待发送语音", []);
    expect(rounds[0].abort).toHaveBeenCalledOnce();
    act(() => { lateResult(result("发送后的迟到文字")); lateEnd(); vi.advanceTimersByTime(1000); });
    expect(input()).toHaveValue("");
    expect(microphone()).toHaveAttribute("aria-pressed", "false");
    expect(rounds).toHaveLength(1);
  });

  it("switching drafts cancels a pending restart and unmount releases an active microphone", () => {
    const rounds = dictation();
    const view = render(<Composer {...props} draftKey="first" draft="" />);
    fireEvent.click(microphone());
    act(() => rounds[0].onend?.());
    view.rerender(<Composer {...props} draftKey="second" draft="其他任务的草稿" />);
    act(() => vi.advanceTimersByTime(1000));
    expect(rounds).toHaveLength(1);
    expect(input()).toHaveValue("其他任务的草稿");
    expect(microphone()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(microphone());
    view.unmount();
    expect(rounds[1].abort).toHaveBeenCalledOnce();
  });

  it("a permission failure stops the indicator and does not restart", () => {
    const rounds = dictation();
    const onToast = vi.fn();
    render(<Composer {...props} onToast={onToast} />);
    fireEvent.click(microphone());
    act(() => { rounds[0].onerror?.({ error: "not-allowed" }); vi.advanceTimersByTime(1000); });
    expect(microphone()).toHaveAttribute("aria-pressed", "false");
    expect(onToast).toHaveBeenCalledExactlyOnceWith("未授予麦克风或语音识别权限");
    expect(rounds).toHaveLength(1);
  });

  it("a synchronous startup error cannot turn the listening indicator back on", () => {
    const onToast = vi.fn();
    registerAsrProvider({ id: "startup-error", isAvailable: () => true, listen: (_, handlers) => {
      handlers.onError?.("start-failed");
      handlers.onEnd?.();
      return vi.fn<() => void>();
    } });
    render(<Composer {...props} onToast={onToast} />);
    fireEvent.click(microphone());
    expect(microphone()).toHaveAttribute("aria-pressed", "false");
    expect(onToast).toHaveBeenCalledExactlyOnceWith("无法启动语音识别，请重试");
  });

  it("an explicitly registered provider takes priority over the browser fallback", () => {
    const browserRecognition = vi.fn();
    vi.stubGlobal("SpeechRecognition", browserRecognition);
    const listen = vi.fn<AsrProvider["listen"]>(() => vi.fn<() => void>());
    registerAsrProvider({ id: "external", isAvailable: () => true, listen });
    render(<Composer {...props} />);
    fireEvent.click(microphone());
    expect(listen).toHaveBeenCalledOnce();
    expect(browserRecognition).not.toHaveBeenCalled();
    expect(microphone()).toHaveAttribute("aria-pressed", "true");
  });

  it("uses continuous browser recognition when no external provider is registered", () => {
    const rec: SpeechRecognitionLike = {
      lang: "", continuous: false, interimResults: false,
      start: vi.fn(), stop: vi.fn(), abort: vi.fn(),
      onresult: null, onerror: null, onend: null,
    };
    vi.stubGlobal("SpeechRecognition", class { constructor() { return rec; } });
    render(<Composer {...props} />);
    fireEvent.click(microphone());
    expect(rec.start).toHaveBeenCalledOnce();
    expect(rec.continuous).toBe(true);
    act(() => rec.onresult?.(result("浏览器语音")));
    expect(input()).toHaveValue("浏览器语音");
    expect(microphone()).toHaveAttribute("aria-pressed", "true");
  });

  it("cancels an external provider after an asynchronous error and rejects its late results", () => {
    let handlers!: Parameters<AsrProvider["listen"]>[1];
    const stopRecognition = Object.assign(vi.fn<() => void>(), { abort: vi.fn<() => void>() });
    registerAsrProvider({ id: "external-error", isAvailable: () => true, listen: (_, callbacks) => {
      handlers = callbacks;
      return stopRecognition;
    } });
    render(<Composer {...props} />);
    fireEvent.click(microphone());
    act(() => {
      handlers.onInterim?.("已有文字");
      handlers.onError?.("network");
      handlers.onFinal?.("错误后的迟到文字");
    });
    expect(stopRecognition.abort).toHaveBeenCalledOnce();
    expect(microphone()).toHaveAttribute("aria-pressed", "false");
    expect(input()).toHaveValue("已有文字");
  });
});
