// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  meetingList: vi.fn(),
  captureSupport: vi.fn(),
  recorderStart: vi.fn(),
  recorderCurrent: vi.fn(),
  clearDeletedMeeting: vi.fn(),
  retryTranscription: vi.fn(),
  meetingGet: vi.fn(),
  meetingUpdate: vi.fn(),
  meetingDelete: vi.fn(),
  meetingRestoreMinutes: vi.fn(),
  meetingJobActive: vi.fn(),
  meetingProcess: vi.fn(),
  meetingMinutesTarget: vi.fn(),
  meetingRegenerateMinutes: vi.fn(),
  player: vi.fn(),
  listener: null as null | ((snapshot: unknown) => void),
}));

vi.mock("@/lib/meeting-minutes", () => ({
  MAX_MEETING_RECORDING_SAMPLES: 16_000 * 60 * 60 * 24,
  MEETING_SAMPLE_RATE: 16_000,
  meetingList: mocks.meetingList,
  meetingCaptureSupport: mocks.captureSupport,
  meetingGet: mocks.meetingGet,
  meetingUpdate: mocks.meetingUpdate,
  meetingDelete: mocks.meetingDelete,
  meetingRestoreMinutes: mocks.meetingRestoreMinutes,
  meetingJobActive: mocks.meetingJobActive,
  meetingProcess: mocks.meetingProcess,
  meetingMinutesTarget: mocks.meetingMinutesTarget,
  meetingRegenerateMinutes: mocks.meetingRegenerateMinutes,
  meetingRecorder: {
    current: mocks.recorderCurrent,
    clearDeletedMeeting: mocks.clearDeletedMeeting,
    subscribe: (listener: (snapshot: unknown) => void) => { mocks.listener = listener; return () => { mocks.listener = null; }; },
    syncNative: async () => {},
    start: mocks.recorderStart,
    retryTranscription: mocks.retryTranscription,
  },
  formatMeetingDuration: () => "00:00:00",
}));

vi.mock("../MeetingAudioPlayer", () => ({ MeetingAudioPlayer: (props: unknown) => { mocks.player(props); return null; } }));

import { MeetingMinutesPanel } from "../MeetingMinutesPanel";
import { meetingDrafts } from "@/lib/meeting-drafts";

const idleRecorder = { meeting: null, active: false, paused: false, level: 0, error: null, source: null };
const target = { modelId: "review/chat", recipient: "https://review.example", revision: "revision-1" };

function meetings() {
  return within(screen.getByRole("region", { name: "会议记录" }));
}

async function openMeeting(title: string) {
  fireEvent.click(await meetings().findByText(title, { exact: true }));
  await screen.findByRole("heading", { name: title });
}

function returnToMeetings() {
  fireEvent.click(screen.getByRole("button", { name: "返回会议列表" }));
}

function renameMeeting(title: string) {
  fireEvent.click(screen.getByRole("button", { name: "重命名录音" }));
  fireEvent.change(screen.getByRole("textbox", { name: "录音名称" }), { target: { value: title } });
  fireEvent.click(screen.getByRole("button", { name: "保存录音名称" }));
}

beforeEach(() => {
  // A test interrupted before consuming a deferred response must not leave
  // that one-shot response as the next test's startup snapshot.
  vi.resetAllMocks();
  meetingDrafts.clear();
  mocks.recorderCurrent.mockReturnValue(idleRecorder);
  mocks.meetingMinutesTarget.mockResolvedValue(target);
});
afterEach(() => vi.restoreAllMocks());

describe("MeetingMinutesPanel recording first workflow", () => {
  beforeEach(() => {
    localStorage.removeItem("echo.meeting.recording-source");
    mocks.meetingList.mockResolvedValue([]);
    mocks.captureSupport.mockResolvedValue({ systemAudio: true });
    mocks.meetingJobActive.mockResolvedValue(false);
    vi.spyOn(window, "confirm").mockReturnValue(true);
  });
  it("offers recording in the toolbar and shows a quiet empty history", async () => {
    render(<MeetingMinutesPanel />);
    const header = screen.getByRole("heading", { name: "会议纪要", level: 1 }).closest("header")!;
    await waitFor(() => expect(within(header).getByRole("button", { name: "开始录音" })).toBeEnabled());
    expect(within(header).getByRole("button", { name: "录音来源：麦克风" })).toBeVisible();
    expect(await meetings().findByText("暂无会议纪要")).toBeVisible();
    expect(meetings().queryByRole("searchbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "导入音频" })).toBeNull();
  });

  it("describes the audio captured by each source without a standing permission notice", async () => {
    const detail = "首次使用需允许系统音频录制";
    mocks.captureSupport.mockResolvedValue({ systemAudio: true, detail });
    render(<MeetingMinutesPanel />);
    fireEvent.click(screen.getByRole("button", { name: "录音来源：麦克风" }));
    const menu = within(await screen.findByRole("menu", { name: "录音来源" }));
    expect(menu.getByText("仅录制麦克风采集的声音")).toBeVisible();
    expect(menu.getByText("仅录制电脑播放的声音")).toBeVisible();
    expect(menu.getByText("将两路声音合并为一条音轨")).toBeVisible();
    expect(menu.queryByText(detail)).not.toBeInTheDocument();
  });

  it("explains why the computer audio sources are disabled when unsupported", async () => {
    const detail = "系统声音采集需要 macOS 14.6 或更高版本";
    mocks.captureSupport.mockResolvedValue({ systemAudio: false, detail });
    render(<MeetingMinutesPanel />);
    fireEvent.click(screen.getByRole("button", { name: "录音来源：麦克风" }));
    const menu = within(await screen.findByRole("menu", { name: "录音来源" }));
    expect(await menu.findByText(detail)).toBeVisible();
    const disabledSources = menu.getAllByRole("menuitemradio", { name: /电脑声音/ });
    expect(disabledSources).toHaveLength(2);
    for (const source of disabledSources) expect(source).toHaveAttribute("aria-disabled", "true");
  });

  it("only shows an empty library after the list request succeeds", async () => {
    let failRead!: (error: Error) => void;
    let finishRetry!: (records: never[]) => void;
    mocks.meetingList.mockImplementationOnce(() => new Promise((_, reject) => { failRead = reject; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishRetry = resolve; }));
    render(<MeetingMinutesPanel />);
    expect(screen.getByText("正在读取会议纪要…")).toBeVisible();
    expect(screen.queryByText("暂无会议纪要")).toBeNull();

    await act(async () => failRead(new Error("无法读取本地纪要")));
    expect(screen.getByRole("alert")).toHaveTextContent("纪要列表读取失败：无法读取本地纪要");
    expect(screen.queryByText("暂无会议纪要")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(screen.getByText("正在读取会议纪要…")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("暂无会议纪要")).toBeNull();

    await act(async () => finishRetry([]));
    expect(screen.getByText("暂无会议纪要")).toBeVisible();
  });

  it("offers local transcription for previously imported audio", async () => {
    const imported = {
      id: "imported", title: "产品访谈", createdAt: 0, updatedAt: 0, status: "recorded",
      captureSource: "imported", transcript: [], chunks: [], durationSeconds: 2, recordedSamples: 32_000,
    };
    mocks.meetingList.mockResolvedValue([imported]);
    mocks.meetingProcess.mockResolvedValueOnce({ ...imported, status: "transcribed" });
    render(<MeetingMinutesPanel />);
    await openMeeting(imported.title);
    expect(screen.getByText("音频已导入，可在本机转写。")).toBeVisible();
    expect(screen.queryByRole("button", { name: "导入音频" })).toBeNull();
    expect(mocks.meetingProcess).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "开始本地转写" }));
    await waitFor(() => expect(mocks.meetingProcess).toHaveBeenCalledExactlyOnceWith("imported"));
  });
  it("opens in history, groups recordings and preserves search and row focus after viewing a detail", async () => {
    const today = { id: "today", title: "项目评审", createdAt: Date.now(), durationSeconds: 60, status: "completed", minutes: "# 结论", transcript: [], chunks: [] };
    const old = { ...today, id: "old", title: "产品复盘", createdAt: 0 };
    mocks.meetingList.mockResolvedValue([old, today]);
    render(<MeetingMinutesPanel />);
    expect(await meetings().findByRole("heading", { name: "今天" })).toBeVisible();
    expect(meetings().getByRole("heading", { name: "更早" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "会议详情" })).not.toBeInTheDocument();
    const search = meetings().getByRole("searchbox", { name: "搜索会议名称" });
    fireEvent.change(search, { target: { value: " 评审 " } });
    expect(meetings().queryByRole("button", { name: /产品复盘/ })).not.toBeInTheDocument();
    const row = meetings().getByRole("button", { name: /项目评审/ });
    await openMeeting(today.title);
    expect(screen.getByRole("tab", { name: "会议纪要" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("region", { name: "会议记录" })).not.toBeInTheDocument();
    returnToMeetings();
    expect(meetings().getByRole("searchbox", { name: "搜索会议名称" })).toBe(search);
    expect(row).toHaveFocus();
    expect(search).toHaveValue(" 评审 ");
  });
  it("can record without any configured model", async () => {
    mocks.meetingMinutesTarget.mockRejectedValue(new Error("默认模型不可用"));
    mocks.recorderStart.mockResolvedValue({ id: "local", title: "离线录音", transcript: [], chunks: [], status: "recording", recordedSamples: 0 });
    mocks.meetingList.mockResolvedValue([]);
    render(<MeetingMinutesPanel />);
    await screen.findByText(/当前可录音并在本机转写/);
    fireEvent.click(screen.getByRole("button", { name: "开始录音" }));
    await waitFor(() => expect(mocks.recorderStart).toHaveBeenCalledWith(expect.any(String), "microphone"));
    expect(window.confirm).not.toHaveBeenCalled();
  });
  it("binds automatic minutes by default once the user confirms the recipient", async () => {
    mocks.recorderStart.mockResolvedValue({ id: "automatic", title: "自动纪要", transcript: [], chunks: [], status: "recording", recordedSamples: 0 });
    render(<MeetingMinutesPanel />);
    await waitFor(() => expect(screen.getByRole("button", { name: "开始录音" })).toBeEnabled());
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "开始录音" }));
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining(`${target.modelId}（${target.recipient}）`));
    await waitFor(() => expect(mocks.recorderStart).toHaveBeenCalledWith(expect.any(String), "microphone", target));
  });
  it("waits for the model check and leaves recording stopped when confirmation is cancelled", async () => {
    let resolveTarget!: (value: typeof target) => void;
    mocks.meetingMinutesTarget.mockImplementationOnce(() => new Promise(resolve => { resolveTarget = resolve; }));
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    render(<MeetingMinutesPanel />);
    const start = screen.getByRole("button", { name: "开始录音" });
    expect(start).toBeDisabled();
    await act(async () => resolveTarget(target));
    expect(start).toBeEnabled();
    fireEvent.click(start);
    expect(window.confirm).toHaveBeenCalledOnce();
    expect(mocks.recorderStart).not.toHaveBeenCalled();
    expect(start).toBeEnabled();
  });
  it("shows a local inference error and retries without reconfiguring capture", async () => {
    mocks.retryTranscription.mockResolvedValue(undefined);
    render(<MeetingMinutesPanel />);
    await screen.findByRole("button", { name: "开始录音" });
    await act(async () => mocks.listener?.({ active: true, paused: false, level: .1, source: "both", error: null,
      transcription: { state: "unavailable", error: "本地转写程序意外退出，可重试" },
      meeting: { id: "live-retry", title: "正在录音", status: "recording", createdAt: 0,
        recordedSamples: 64000, durationSeconds: 4, transcript: [], chunks: [] } }));
    expect(screen.getByText(/本地短句转写暂不可用/)).toBeInTheDocument();
    expect(screen.getByText("本地转写程序意外退出，可重试")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试转写" }));
    await waitFor(() => expect(mocks.retryTranscription).toHaveBeenCalledWith());
  });
  it("reports repeated capture issues by source without disabling recording controls", async () => {
    render(<MeetingMinutesPanel />);
    await screen.findByRole("button", { name: "开始录音" });
    const snapshot = { active: true, paused: false, level: .6, source: "both", error: null };
    const issue = { source: "system", startSample: 16_000, endSample: 17_600, occurrences: 1 };
    const meeting = { id: "live-quality", title: "正在录音", status: "recording", createdAt: 0,
      recordedSamples: 32_000, durationSeconds: 2, transcript: [], chunks: [] };
    act(() => mocks.listener?.({ ...snapshot, meeting: { ...meeting, captureIssues: [issue] } }));
    expect(screen.queryByText(/曾多次出现采集异常/)).toBeNull();

    act(() => mocks.listener?.({ ...snapshot, meeting: { ...meeting, captureIssues: [{ ...issue, occurrences: 2 }] } }));
    expect(screen.getByText(/系统声音曾多次出现采集异常/)).toHaveAttribute("role", "status");
    expect(screen.getByRole("button", { name: "暂停录音" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "结束录音" })).toBeEnabled();
  });
  it("passes the mixed audio source without a model binding", async () => {
    mocks.meetingMinutesTarget.mockRejectedValue(new Error("默认模型不可用"));
    const record = { id: "record-1", title: "测试会议", status: "recording", transcript: [], chunks: [], recordedSamples: 0 };
    mocks.recorderStart.mockResolvedValue(record);
    render(<MeetingMinutesPanel />);
    await waitFor(() => expect(screen.getByRole("button", { name: "开始录音" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "录音来源：麦克风" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /麦克风和电脑声音/ }));
    fireEvent.click(screen.getByRole("button", { name: "开始录音" }));
    await waitFor(() => expect(mocks.recorderStart).toHaveBeenCalledWith(expect.any(String), "both"));
  });
  it("retries historical recordings independently of their old binding", async () => {
    const record = { id: "failed-binding", title: "需要恢复的会议", createdAt: 0, status: "failed", modelId: "legacy/MiniMax", providerId: "legacy", transcript: [], chunks: [], recordedSamples: 16000, durationSeconds: 1 };
    mocks.meetingList.mockResolvedValue([record]); mocks.meetingProcess.mockResolvedValue(record);
    render(<MeetingMinutesPanel />);
    await openMeeting(record.title);
    fireEvent.click(screen.getByRole("button", { name: "重试未完成部分" }));
    await waitFor(() => expect(mocks.meetingProcess).toHaveBeenCalledWith(record.id));
  });
  it("regenerates minutes without using the deleted legacy connection", async () => {
    const record = { id: "deleted-binding", title: "连接已删除", createdAt: 0, status: "completed", modelId: "deleted/MiniMax", providerId: "deleted", minutes: "# 原纪要", transcript: [{ id: 0, start: 0, end: 1, text: "已有转写", speaker: "说话人1" }], chunks: [], recordedSamples: 16000, durationSeconds: 1 };
    mocks.meetingList.mockResolvedValue([record]); mocks.meetingRegenerateMinutes.mockResolvedValue(record);
    render(<MeetingMinutesPanel />);
    await openMeeting(record.title);
    fireEvent.click(screen.getByRole("button", { name: "重新生成纪要" }));
    await waitFor(() => expect(mocks.meetingRegenerateMinutes).toHaveBeenCalledWith(record.id, target));
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining(target.recipient));
  });
  it("generates minutes from saved text without a speech capability probe", async () => {
    const record = { id: "text-only", title: "已有原文", createdAt: 0, status: "transcribed", transcript: [{ id: 0, start: 0, end: 1, text: "已有转写", speaker: "说话人1" }], chunks: [], recordedSamples: 16000, durationSeconds: 1 };
    mocks.meetingList.mockResolvedValue([record]); mocks.meetingRegenerateMinutes.mockResolvedValue(record);
    render(<MeetingMinutesPanel />);
    await openMeeting(record.title);
    fireEvent.click(screen.getByRole("tab", { name: "会议纪要" }));
    fireEvent.click(screen.getByRole("button", { name: "生成会议纪要" }));
    await waitFor(() => expect(mocks.meetingRegenerateMinutes).toHaveBeenCalledWith(record.id, target));
  });
  it("resumes an unfinished saved recording before generating a summary of its partial transcript", async () => {
    const record = { id: "exit-recovery", title: "退出后恢复", createdAt: 0, status: "transcribed", transcript: [{ id:0,start:0,end:4,speaker:"S1",text:"仅识别了前半段" }], live: { processedSamples:64000 }, chunks: [], recordedSamples:128000, durationSeconds:8 };
    mocks.meetingList.mockResolvedValue([record]);mocks.meetingProcess.mockResolvedValue(record);
    render(<MeetingMinutesPanel/>);
    await openMeeting(record.title);
    fireEvent.click(screen.getByRole("button", { name: "继续本地转写" }));
    await waitFor(()=>expect(mocks.meetingProcess).toHaveBeenCalledWith(record.id));
    expect(mocks.meetingRegenerateMinutes).not.toHaveBeenCalled();
  });
  it("keeps the transcript local when the user declines the generation prompt", async () => {
    const record = { id: "local-only", title: "私密会议", createdAt: 0, status: "transcribed", transcript: [{ id: 0, start: 0, end: 1, text: "本地文字", speaker: "" }], chunks: [], recordedSamples: 16000, live: { processedSamples: 16000 } };
    mocks.meetingList.mockResolvedValue([record]);
    vi.mocked(window.confirm).mockReturnValue(false);
    render(<MeetingMinutesPanel />);
    await openMeeting(record.title);
    fireEvent.click(screen.getByRole("tab", { name: "会议纪要" }));
    fireEvent.click(screen.getByRole("button", { name: "生成会议纪要" }));
    await waitFor(() => expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining(target.recipient)));
    expect(mocks.meetingRegenerateMinutes).not.toHaveBeenCalled();
  });
});

describe("meeting content preservation", () => {
  const historic = { id: "historic", title: "历史会议", createdAt: 0, status: "completed", minutes: "# 原纪要", transcript: [{ id: 0, start: 0, end: 1, text: "原转写", speaker: "说话人1" }], chunks: [], recordedSamples: 16000, durationSeconds: 1 };
  beforeEach(() => {
    mocks.meetingList.mockResolvedValue([historic]);
    mocks.meetingJobActive.mockResolvedValue(false);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mocks.captureSupport.mockResolvedValue({ systemAudio: true });
  });
  it("edits the title inline, rejects an empty name, and cancels without saving", async () => {
    render(<MeetingMinutesPanel />);
    await openMeeting(historic.title);
    expect(screen.queryByRole("button", { name: "更多录音操作" })).toBeNull();
    const trigger = screen.getByRole("button", { name: "重命名录音" });
    expect(trigger).toHaveAttribute("title", "点击重命名");
    fireEvent.click(trigger);
    const input = screen.getByRole("textbox", { name: "录音名称" });
    expect(input).toHaveFocus();
    expect(input).toHaveValue(historic.title);
    fireEvent.change(input, { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "保存录音名称" })).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent("录音名称不能为空");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.getByRole("heading", { name: historic.title })).toBeVisible();
    expect(screen.getByRole("button", { name: "重命名录音" })).toHaveFocus();
    expect(mocks.meetingUpdate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "重命名录音" }));
    fireEvent.change(screen.getByRole("textbox", { name: "录音名称" }), { target: { value: "不保存的名称" } });
    fireEvent.click(screen.getByRole("button", { name: "取消重命名" }));
    expect(screen.getByRole("heading", { name: historic.title })).toBeVisible();
    expect(mocks.meetingUpdate).not.toHaveBeenCalled();
  });
  it("keeps a failed inline rename for retry and submits Enter only once outside composition", async () => {
    let rejectRename!: (error: Error) => void;
    const renamed = { ...historic, title: "新的会议名称" };
    const toast = vi.fn();
    mocks.meetingUpdate.mockImplementationOnce(() => new Promise((_, reject) => { rejectRename = reject; }))
      .mockResolvedValueOnce(renamed);
    mocks.meetingList.mockResolvedValueOnce([historic]).mockResolvedValue([renamed]);
    render(<MeetingMinutesPanel onToast={toast} />);
    await openMeeting(historic.title);
    fireEvent.click(screen.getByRole("button", { name: "重命名录音" }));
    const input = screen.getByRole("textbox", { name: "录音名称" });
    fireEvent.change(input, { target: { value: `  ${renamed.title}  ` } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(mocks.meetingUpdate).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.meetingUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.meetingUpdate).toHaveBeenCalledWith(historic.id, { title: renamed.title });
    expect(input).toBeDisabled();
    await act(async () => rejectRename(new Error("磁盘已满")));
    expect(screen.getByRole("alert")).toHaveTextContent("磁盘已满");
    expect(input).toHaveValue(`  ${renamed.title}  `);
    expect(input).toBeEnabled();
    expect(toast).toHaveBeenCalledWith("磁盘已满");
    fireEvent.click(screen.getByRole("button", { name: "保存录音名称" }));
    await screen.findByRole("heading", { name: renamed.title });
    expect(screen.getByRole("button", { name: "重命名录音" })).toHaveFocus();
  });
  it("retains confirmation and failure recovery on the direct delete action", async () => {
    const toast = vi.fn();
    vi.mocked(window.confirm).mockReturnValueOnce(false).mockReturnValueOnce(true);
    mocks.meetingDelete.mockRejectedValueOnce(new Error("回收站不可用"));
    render(<MeetingMinutesPanel onToast={toast} />);
    await openMeeting(historic.title);
    fireEvent.click(screen.getByRole("button", { name: "删除录音" }));
    expect(mocks.meetingDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "删除录音" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("删除失败：回收站不可用"));
    expect(screen.getByRole("heading", { name: historic.title })).toBeVisible();
    expect(screen.getByRole("button", { name: "删除录音" })).toBeEnabled();
    expect(mocks.clearDeletedMeeting).not.toHaveBeenCalled();
  });
  it("clears the deleted recorder snapshot after a successful deletion", async () => {
    mocks.recorderCurrent.mockReturnValue({ ...idleRecorder, meeting: historic });
    let finishRefresh!: () => void;
    mocks.meetingList.mockResolvedValueOnce([historic]).mockImplementationOnce(() => new Promise(resolve => {
      finishRefresh = () => resolve([]);
    }));
    let finishDelete!: () => void;
    mocks.meetingDelete.mockImplementationOnce(() => new Promise<void>(resolve => { finishDelete = resolve; }));
    render(<MeetingMinutesPanel />);
    await openMeeting(historic.title);

    fireEvent.click(screen.getByRole("button", { name: "删除录音" }));
    expect(mocks.clearDeletedMeeting).not.toHaveBeenCalled();
    await act(async () => finishDelete());

    expect(mocks.clearDeletedMeeting).toHaveBeenCalledWith(historic.id);
    await act(async () => finishRefresh());
    expect(screen.getByText("暂无会议纪要")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
  it.each([false, true])("ignores a missing cached recording when refreshing the list (another record remains=%s)", async (hasRemaining) => {
    const remaining = { ...historic, id: "remaining", title: "保留的录音" };
    const stale = { ...idleRecorder, meeting: historic };
    mocks.recorderCurrent.mockReturnValue(stale);
    mocks.meetingGet.mockClear();
    let finishList!: () => void;
    mocks.meetingList.mockImplementationOnce(() => new Promise(resolve => {
      finishList = () => resolve(hasRemaining ? [remaining] : []);
    }));
    render(<MeetingMinutesPanel />);
    act(() => mocks.listener?.(stale));
    expect(meetings().getByText(historic.title)).toBeVisible();
    await act(async () => finishList());

    expect(mocks.meetingGet).not.toHaveBeenCalled();
    expect(mocks.clearDeletedMeeting).toHaveBeenCalledWith(historic.id);
    expect(screen.queryByRole("heading", { name: historic.title })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    if (hasRemaining) {
      expect(meetings().getByText(remaining.title)).toBeVisible();
    } else {
      expect(screen.getByText("暂无会议纪要")).toBeVisible();
      expect(screen.getByRole("button", { name: "开始录音" })).toBeEnabled();
    }
  });
  it("keeps a live recording when the refreshed list is temporarily empty", async () => {
    const recording = { ...historic, id: "live", title: "正在录制", status: "recording", minutes: undefined };
    const snapshot = { ...idleRecorder, meeting: recording, active: true, source: "microphone" };
    mocks.recorderCurrent.mockReturnValue(snapshot);
    mocks.meetingGet.mockClear();
    let finishList!: () => void;
    mocks.meetingList.mockImplementationOnce(() => new Promise(resolve => { finishList = () => resolve([]); }));
    render(<MeetingMinutesPanel />);
    act(() => mocks.listener?.(snapshot));
    await act(async () => finishList());

    expect(screen.getByRole("heading", { name: recording.title })).toBeVisible();
    expect(screen.getByRole("button", { name: "结束录音" })).toBeEnabled();
    expect(mocks.clearDeletedMeeting).not.toHaveBeenCalled();
    expect(mocks.meetingGet).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
  it("shows a real list error and lets the user retry", async () => {
    mocks.meetingList.mockRejectedValueOnce(new Error("数据目录无法读取")).mockResolvedValue([]);
    render(<MeetingMinutesPanel />);
    expect(await screen.findByRole("alert")).toHaveTextContent("纪要列表读取失败：数据目录无法读取");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText("暂无会议纪要")).toBeVisible();
  });
  it("keeps title and destructive operations read-only while processing and exposes conditional minutes recovery", async () => {
    const record = { ...historic, previousMinutes: "# 上一版", status: "summarizing" };
    mocks.meetingList.mockResolvedValue([record]);
    mocks.meetingJobActive.mockResolvedValue(true);
    render(<MeetingMinutesPanel />);
    await openMeeting(historic.title);
    expect(screen.getByRole("button", { name: "重命名录音" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "删除录音" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "重新生成纪要" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "恢复上次纪要" })).toBeDisabled();
  });
  it("keeps the previous minutes reachable even when the current generation has no minutes", async () => {
    const record = { ...historic, status: "failed", minutes: undefined, previousMinutes: "# 可恢复的纪要", error: "生成失败" };
    mocks.meetingList.mockResolvedValue([record]);
    mocks.meetingRestoreMinutes.mockResolvedValue({ ...record, minutes: record.previousMinutes });
    render(<MeetingMinutesPanel />);
    await openMeeting(historic.title);
    fireEvent.click(screen.getByRole("tab", { name: "会议纪要" }));
    fireEvent.click(screen.getByRole("button", { name: "恢复上次纪要" }));
    await screen.findByRole("heading", { name: "可恢复的纪要" });
    expect(mocks.meetingRestoreMinutes).toHaveBeenCalledWith(record.id);
  });
  it("reopens saved capture issues and seeks to the affected audio with context", async () => {
    const record = { ...historic, recordedSamples: 96_000, durationSeconds: 6,
      captureIssues: [{ source: "microphone", startSample: 64_000, endSample: 70_400, occurrences: 1 }] };
    mocks.meetingList.mockResolvedValue([record]);
    render(<MeetingMinutesPanel />);
    await openMeeting(record.title);
    fireEvent.click(screen.getByText(/查看片段/));
    fireEvent.click(screen.getByRole("button", { name: /回听 麦克风/ }));
    expect(screen.getByRole("tab", { name: "转写原文" })).toHaveAttribute("aria-selected", "true");
    expect(mocks.player).toHaveBeenLastCalledWith(expect.objectContaining({
      record: expect.objectContaining({ id: record.id }),
      request: expect.objectContaining({ time: 3, autoplay: true }),
    }));
  });
  it("retains historical selection and unsaved transcription during recorder updates", async () => {
    render(<MeetingMinutesPanel />);
    await openMeeting("历史会议");
    fireEvent.click(screen.getByRole("tab", { name: "转写原文" }));
    if (!screen.queryByRole("textbox", { name: "第 1 段转写" })) {
      const edit = screen.getByRole("button", { name: "校对原文" });
      await waitFor(() => expect(edit).toBeEnabled()); fireEvent.click(edit);
    }
    fireEvent.change(screen.getByRole("textbox", { name: "第 1 段转写" }), { target: { value: "校对草稿" } });
    act(() => mocks.listener?.({ meeting: { ...historic, id: "active", title: "活动会议", status: "recording" }, active: true, paused: false, level: 0.8, error: null, source: "microphone" }));
    expect(screen.getByRole("heading", { name: "历史会议" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "第 1 段转写" })).toHaveValue("校对草稿");
  });

  it.each(["重命名", "恢复上次纪要", "删除录音"] as const)("%s完成时保留此前已切换的另一场会议", async (action) => {
    const original = { ...historic, previousMinutes: "# 上一次纪要" };
    const first = { ...historic, id: "first", title: "列表第一场" };
    const other = { ...historic, id: "other", title: "切换后的会议", minutes: "# 另一场纪要" };
    const updated = action === "重命名" ? { ...original, title: "更新的名称" }
      : { ...original, minutes: original.previousMinutes };
    mocks.meetingList.mockResolvedValueOnce([original, first, other]).mockResolvedValue([
      ...(action === "删除录音" ? [] : [updated]), first, other,
    ]);
    const mutation = action === "重命名" ? mocks.meetingUpdate
      : action === "恢复上次纪要" ? mocks.meetingRestoreMinutes : mocks.meetingDelete;
    let finish!: () => void;
    mutation.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(action === "删除录音" ? undefined : updated);
    }));
    render(<MeetingMinutesPanel />);
    await openMeeting(original.title);
    if (action === "重命名") renameMeeting(updated.title);
    else fireEvent.click(screen.getByRole("button", { name: action }));
    expect(mutation).toHaveBeenCalledWith(original.id, ...(action === "重命名" ? [{ title: updated.title }] : []));
    returnToMeetings();
    await openMeeting(other.title);
    await act(async () => finish());
    expect(screen.getByRole("heading", { name: other.title })).toBeVisible();
    expect(screen.getByRole("heading", { name: "另一场纪要" })).toBeVisible();
    returnToMeetings();
    if (action === "删除录音") expect(meetings().queryByText(original.title)).toBeNull();
    if (action === "重命名") expect(meetings().getByText(updated.title)).toBeVisible();
  });

  it.each([true, false])("连续重命名后保留最新列表和详情（旧列表先返回=%s）", async (olderFirst) => {
    const older = { ...historic, title: "第一次命名" };
    const latest = { ...historic, title: "第二次命名" };
    let publishOlder!: () => void;
    let publishLatest!: () => void;
    mocks.meetingList.mockResolvedValueOnce([historic])
      .mockImplementationOnce(() => new Promise(resolve => { publishOlder = () => resolve([older]); }))
      .mockImplementationOnce(() => new Promise(resolve => { publishLatest = () => resolve([latest]); }));
    mocks.meetingUpdate.mockResolvedValueOnce(older).mockResolvedValueOnce(latest);
    render(<MeetingMinutesPanel />);
    await openMeeting(historic.title);
    renameMeeting(older.title);
    await act(async () => {});
    expect(publishOlder).toBeTypeOf("function");
    renameMeeting(latest.title);
    await act(async () => {});
    expect(publishLatest).toBeTypeOf("function");
    expect(mocks.meetingUpdate.mock.calls).toEqual([
      [historic.id, { title: older.title }],
      [historic.id, { title: latest.title }],
    ]);
    await act(async () => (olderFirst ? publishOlder() : publishLatest()));
    expect(screen.getByRole("heading", { name: latest.title })).toBeVisible();
    await act(async () => (olderFirst ? publishLatest() : publishOlder()));
    expect(screen.getByRole("heading", { name: latest.title })).toBeVisible();
    returnToMeetings();
    expect(meetings().getByText(latest.title)).toBeVisible();
  });

  it("相继删除两场会议且回执乱序时，留在包含剩余记录的列表", async () => {
    const second = { ...historic, id: "second", title: "第二场会议" };
    const remaining = { ...historic, id: "remaining", title: "剩余的会议" };
    let finishFirstDelete!: () => void;
    let finishSecondDelete!: () => void;
    let finishOlderList!: () => void;
    mocks.meetingDelete
      .mockImplementationOnce(() => new Promise(resolve => { finishFirstDelete = () => resolve(undefined); }))
      .mockImplementationOnce(() => new Promise(resolve => { finishSecondDelete = () => resolve(undefined); }));
    mocks.meetingList.mockResolvedValueOnce([historic, second, remaining])
      .mockImplementationOnce(() => new Promise(resolve => { finishOlderList = () => resolve([remaining]); }))
      .mockResolvedValueOnce([remaining]);
    render(<MeetingMinutesPanel />);
    await openMeeting(historic.title);
    const deleteSelected = () => {
      fireEvent.click(screen.getByRole("button", { name: "删除录音" }));
    };
    deleteSelected();
    returnToMeetings();
    await openMeeting(second.title);
    deleteSelected();
    expect(mocks.meetingDelete).toHaveBeenNthCalledWith(1, historic.id);
    expect(mocks.meetingDelete).toHaveBeenNthCalledWith(2, second.id);

    await act(async () => finishSecondDelete());
    expect(finishOlderList).toBeTypeOf("function");
    await act(async () => finishFirstDelete());
    await act(async () => finishOlderList());
    expect(meetings().getByText(remaining.title)).toBeVisible();
    expect(meetings().queryByText(second.title)).not.toBeInTheDocument();
    expect(meetings().queryByText(historic.title)).not.toBeInTheDocument();
  });

  it("旧会议校对保存后不会关闭新打开的校对编辑器", async () => {
    const other = { ...historic, id: "other", title: "另一场待校对会议" };
    const recording = { ...historic, id: "recording", title: "新录音", status: "recording", minutes: undefined };
    const saved = { ...historic, transcript: [{ ...historic.transcript[0], text: "已保存的校对" }] };
    let publishSavedList!: () => void;
    mocks.meetingList.mockResolvedValueOnce([historic, other])
      .mockImplementationOnce(() => new Promise(resolve => { publishSavedList = () => resolve([saved, other]); }))
      .mockResolvedValue([recording, saved, other]);
    mocks.meetingUpdate.mockResolvedValueOnce(saved);
    mocks.recorderStart.mockImplementationOnce(async () => {
      mocks.listener?.({ meeting: recording, active: true, paused: false, level: 0, error: null, source: "microphone" });
      return recording;
    });

    render(<MeetingMinutesPanel />);
    await openMeeting(historic.title);
    fireEvent.click(screen.getByRole("tab", { name: "转写原文" }));
    fireEvent.click(screen.getByRole("button", { name: "校对原文" }));
    fireEvent.change(screen.getByRole("textbox", { name: "第 1 段转写" }), { target: { value: saved.transcript[0].text } });
    fireEvent.click(screen.getByRole("button", { name: "保存校对" }));
    await waitFor(() => expect(mocks.meetingList).toHaveBeenCalledTimes(2));

    returnToMeetings();
    await waitFor(() => expect(screen.getByRole("button", { name: "开始录音" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "开始录音" }));
    await waitFor(() => expect(mocks.meetingList).toHaveBeenCalledTimes(3));
    await screen.findByRole("heading", { name: recording.title });
    returnToMeetings();
    expect(screen.getByRole("button", { name: "返回正在录音" })).toBeEnabled();
    await openMeeting(other.title);
    fireEvent.click(screen.getByRole("tab", { name: "转写原文" }));
    const edit = screen.getByRole("button", { name: "校对原文" });
    expect(edit).toBeEnabled();
    fireEvent.click(edit);
    fireEvent.change(screen.getByRole("textbox", { name: "第 1 段转写" }), { target: { value: "另一场校对草稿" } });

    await act(async () => publishSavedList());
    expect(screen.getByRole("heading", { name: other.title })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "第 1 段转写" })).toHaveValue("另一场校对草稿");
  });

  it("corrects one passage and applies a group rename only on an explicit action", async () => {
    const record = { ...historic, transcript: [
      { id: 0, start: 0, end: 1, text: "第一段", speaker: "" },
      { id: 1, start: 1, end: 2, text: "第二段", speaker: "Ann" },
      { id: 2, start: 2, end: 3, text: "第三段", speaker: "Ann" },
    ] };
    mocks.meetingList.mockResolvedValue([record]);
    render(<MeetingMinutesPanel />);
    await openMeeting(record.title);
    fireEvent.click(screen.getByRole("tab", { name: "转写原文" }));
    fireEvent.click(screen.getByRole("button", { name: "校对原文" }));
    const first = screen.getByRole("textbox", { name: "第 1 段说话人" });
    const second = screen.getByRole("textbox", { name: "第 2 段说话人" });
    const third = screen.getByRole("textbox", { name: "第 3 段说话人" });
    fireEvent.change(first, { target: { value: "Ann" } });
    fireEvent.change(first, { target: { value: "Annabel" } });
    expect(second).toHaveValue("Ann");
    expect(third).toHaveValue("Ann");
    fireEvent.change(second, { target: { value: "安" } });
    fireEvent.click(screen.getByRole("button", { name: "应用到所有「Ann」段落" }));
    expect(third).toHaveValue("安");
    expect(first).toHaveValue("Annabel");
    mocks.meetingUpdate.mockResolvedValue(record);
    fireEvent.click(screen.getByRole("button", { name: "保存校对" }));
    await waitFor(() => expect(mocks.meetingUpdate).toHaveBeenCalledWith(record.id, expect.objectContaining({
      expectedContent: expect.objectContaining({ speakerRenames: [["Ann", "安"]] }),
    })));
  });
  it("keeps processing polls running while another meeting emits frequent recording levels", async () => {
    vi.useFakeTimers();
    const processing = { ...historic, status: "transcribing", minutes: undefined };
    mocks.meetingList.mockResolvedValue([processing]);
    mocks.meetingGet.mockResolvedValue(processing);
    mocks.meetingJobActive.mockResolvedValue(true);
    const view = render(<MeetingMinutesPanel />);
    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      fireEvent.click(meetings().getByText(processing.title, { exact: true }));
      for (let index = 0; index < 20; index += 1) {
        await act(async () => {
          mocks.listener?.({ meeting: { ...historic, id: "other-active", status: "recording" }, active: true, paused: false, level: index / 20, error: null, source: "microphone" });
          await vi.advanceTimersByTimeAsync(100);
        });
      }
      expect(mocks.meetingGet).toHaveBeenCalledWith("historic");
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });
  it("preserves a minutes draft after leaving and returning to the page", async () => {
    const view = render(<MeetingMinutesPanel />);
    await openMeeting("历史会议");
    fireEvent.click(screen.getByRole("button", { name: "编辑纪要" }));
    fireEvent.change(screen.getByRole("textbox", { name: "编辑会议纪要" }), { target: { value: "跨页面草稿" } });
    view.unmount();
    render(<MeetingMinutesPanel />);
    await openMeeting("历史会议");
    fireEvent.click(screen.getByRole("button", { name: "编辑纪要" }));
    expect(screen.getByRole("textbox", { name: "编辑会议纪要" })).toHaveValue("跨页面草稿");
  });
  it("saves edited minutes through the native persistence command", async () => {
    const edited = { ...historic, minutes: "# 已校对纪要" };
    mocks.meetingUpdate.mockResolvedValue(edited);
    render(<MeetingMinutesPanel />);
    await openMeeting("历史会议");
    fireEvent.click(screen.getByRole("button", { name: "编辑纪要" }));
    fireEvent.change(screen.getByRole("textbox", { name: "编辑会议纪要" }), { target: { value: edited.minutes } });
    mocks.meetingList.mockResolvedValue([edited]);
    fireEvent.click(screen.getByRole("button", { name: "保存纪要" }));
    await waitFor(() => expect(mocks.meetingUpdate).toHaveBeenCalledWith("historic", expect.objectContaining({ minutes: edited.minutes,
      expectedContent: { transcript: historic.transcript, minutes: historic.minutes } })));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "编辑会议纪要" })).toBeNull());
    expect(screen.getByText("已校对纪要")).toBeInTheDocument();
  });

  it("重试部分转写后合并新增段落及原校对，并提交完整内容", async () => {
    const partial = { ...historic, id: "partial-retry", status: "partial", minutes: undefined };
    const completed = { ...partial, status: "completed", minutes: "# 新纪要", transcript: [
      ...partial.transcript, { id: 1, start: 1, end: 2, text: "新增转写", speaker: "说话人2" },
    ] };
    mocks.meetingList.mockResolvedValue([partial]);
    mocks.meetingJobActive.mockResolvedValue(false);
    mocks.meetingProcess.mockImplementationOnce(async () => {
      mocks.meetingList.mockResolvedValue([completed]); return completed;
    });
    mocks.meetingUpdate.mockResolvedValue({ ...completed, minutes: undefined });
    render(<MeetingMinutesPanel />);
    await openMeeting(partial.title);
    fireEvent.click(screen.getByRole("tab", { name: "转写原文" }));
    if (!screen.queryByRole("textbox", { name: "第 1 段转写" })) {
      const edit = screen.getByRole("button", { name: "校对原文" });
      await waitFor(() => expect(edit).toBeEnabled()); fireEvent.click(edit);
    }
    fireEvent.change(screen.getByRole("textbox", { name: "第 1 段转写" }), { target: { value: "人工校对" } });
    fireEvent.click(screen.getByRole("button", { name: "重试未完成部分" }));
    await screen.findByText("新纪要");
    fireEvent.click(screen.getByRole("button", { name: /^(保存并导出|导出)$/ }));
    expect(screen.getByRole("button", { name: "Word" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "重新生成纪要" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "编辑纪要" })).toBeDisabled();
    expect(screen.getByText(/原文校对尚未保存/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "转写原文" }));
    if (!screen.queryByRole("textbox", { name: "第 1 段转写" })) {
      const edit = screen.getByRole("button", { name: "校对原文" });
      await waitFor(() => expect(edit).toBeEnabled()); fireEvent.click(edit);
    }
    expect(screen.getByRole("textbox", { name: "第 1 段转写" })).toHaveValue("人工校对");
    expect(screen.getByRole("textbox", { name: "第 2 段转写" })).toHaveValue("新增转写");
    fireEvent.click(screen.getByRole("button", { name: "保存校对" }));
    await waitFor(() => expect(mocks.meetingUpdate).toHaveBeenCalledWith(partial.id, {
      transcript: [{ ...completed.transcript[0], text: "人工校对" }, completed.transcript[1]],
      expectedContent: { transcript: completed.transcript, minutes: completed.minutes },
    }));
  });

  it("历史记录已保存纪要但仍有失败分片时继续提供转写重试", async () => {
    mocks.meetingList.mockResolvedValue([{ ...historic, status: "completed", chunks: [
      { index: 0, start: 0, end: 1, status: "completed" },
      { index: 1, start: 1, end: 2, status: "failed", error: "连接中断" },
    ] }]);
    render(<MeetingMinutesPanel />);
    await openMeeting(historic.title);
    await waitFor(() => expect(screen.getByRole("button", { name: "重试未完成部分" })).toBeEnabled());
  });

  it("重新生成纪要后显示新预览和草稿冲突，明确选择后才编辑旧草稿", async () => {
    const original = { ...historic, id: "regenerated-draft" };
    const regenerated = { ...original, minutes: "# 最新纪要" };
    mocks.meetingList.mockResolvedValue([original]);
    mocks.meetingRegenerateMinutes.mockImplementationOnce(async () => {
      mocks.meetingList.mockResolvedValue([regenerated]); return regenerated;
    });
    render(<MeetingMinutesPanel />);
    await openMeeting(original.title);
    fireEvent.click(screen.getByRole("button", { name: "编辑纪要" }));
    fireEvent.change(screen.getByRole("textbox", { name: "编辑会议纪要" }), { target: { value: "旧版人工纪要" } });
    fireEvent.click(screen.getByRole("button", { name: /^(保存并导出|导出)$/ }));
    expect(screen.getByRole("button", { name: "Word" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "返回阅读（保留草稿）" }));
    fireEvent.click(screen.getByRole("button", { name: "重新生成纪要" }));
    await screen.findByText("最新纪要");
    expect(screen.getByRole("alert")).toHaveTextContent("原纪要草稿已保留");
    expect(screen.getByRole("button", { name: "编辑纪要" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "保留原草稿并编辑" }));
    expect(screen.getByRole("textbox", { name: "编辑会议纪要" })).toHaveValue("旧版人工纪要");
    fireEvent.click(screen.getByRole("button", { name: "返回阅读（保留草稿）" }));
    expect(screen.getByText("最新纪要")).toBeInTheDocument();
  });

  it("保存前内容已变化时重新读取并保留冲突草稿，不自动覆盖", async () => {
    const original = { ...historic, id: "changed-on-save" };
    const latest = { ...original, transcript: [{ ...historic.transcript[0], text: "最新服务端转写" }] };
    mocks.meetingList.mockResolvedValue([original]);
    mocks.meetingUpdate.mockImplementationOnce(async () => {
      mocks.meetingList.mockResolvedValue([latest]);
      throw new Error("会议内容已更新，请刷新后合并校对再保存");
    });
    render(<MeetingMinutesPanel />);
    await openMeeting(original.title);
    fireEvent.click(screen.getByRole("tab", { name: "转写原文" }));
    if (!screen.queryByRole("textbox", { name: "第 1 段转写" })) {
      const edit = screen.getByRole("button", { name: "校对原文" });
      await waitFor(() => expect(edit).toBeEnabled()); fireEvent.click(edit);
    }
    fireEvent.change(screen.getByRole("textbox", { name: "第 1 段转写" }), { target: { value: "人工校对" } });
    fireEvent.click(screen.getByRole("button", { name: "保存校对" }));
    await screen.findByText(/最新转写与原校对草稿有冲突/);
    expect(screen.getByRole("button", { name: "保存校对" })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "第 1 段转写" })).toHaveValue("人工校对");
    expect(screen.getByRole("textbox", { name: "第 1 段转写" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "舍弃校对，使用最新转写" }));
    expect(screen.getByRole("textbox", { name: "第 1 段转写" })).toHaveValue("最新服务端转写");
    expect(screen.getByRole("textbox", { name: "第 1 段转写" })).toBeEnabled();
    expect(mocks.meetingUpdate).toHaveBeenCalledTimes(1);
  });

  it("保存期间锁定校对输入，写入失败后恢复编辑并保留内容", async () => {
    let failSave!: (error: Error) => void;
    mocks.meetingUpdate.mockReturnValueOnce(new Promise((_, reject) => { failSave = reject; }));
    render(<MeetingMinutesPanel />);
    await openMeeting(historic.title);
    fireEvent.click(screen.getByRole("tab", { name: "转写原文" }));
    if (!screen.queryByRole("textbox", { name: "第 1 段转写" })) {
      const edit = screen.getByRole("button", { name: "校对原文" });
      await waitFor(() => expect(edit).toBeEnabled()); fireEvent.click(edit);
    }
    const input = screen.getByRole("textbox", { name: "第 1 段转写" });
    fireEvent.change(input, { target: { value: "不能丢失的校对" } });
    fireEvent.click(screen.getByRole("button", { name: "保存校对" }));
    expect(input).toBeDisabled();
    await act(async () => failSave(new Error("磁盘已满")));
    await waitFor(() => expect(input).toBeEnabled());
    expect(input).toHaveValue("不能丢失的校对");
  });
});
