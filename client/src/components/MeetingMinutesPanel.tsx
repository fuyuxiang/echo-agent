import { Input } from "@/components/ui/input";
import { InlineButton } from "@/components/Button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { Button as MaiaButton } from "@/components/ui/button";
import { meetingSendWeixin } from "@/lib/assistant-client";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  CircleStop,
  Copy,
  Download,
  FileText,
  Headphones,
  Loader2,
  Mic,
  MonitorPlay,
  Pause,
  Play,
  Trash2,
  Check,
  X,
  RotateCcw,
  RefreshCw,
  Search,
  Pencil,
  ArrowDown,
} from "lucide-react";
import { copyShareText } from "@/lib/share";
import { SIDEBAR_MENU_ITEMS } from "@/lib/sidebar-menu";
import { ManagementAction, ManagementToolbar } from "./PageToolbar";
import { meetingDrafts, type MeetingDraftConflict } from "@/lib/meeting-drafts";
import {
  formatMeetingDuration,
  MAX_MEETING_RECORDING_SAMPLES,
  MEETING_SAMPLE_RATE,
  meetingCaptureSupport,
  meetingDelete,
  meetingExport,
  meetingGet,
  meetingJobActive,
  meetingList,
  meetingMinutesTarget,
  meetingProcess,
  meetingRecorder,
  meetingRegenerateMinutes,
  meetingUpdate,
  meetingRestoreMinutes,
  type MeetingRecord,
  type MeetingMinutesTarget,
  type RecordingSource,
  type CaptureSupport,
  type TranscriptSegment,
} from "@/lib/meeting-minutes";
import { MeetingAudioPlayer, type MeetingSeek, type MeetingPlayerHandle } from "./MeetingAudioPlayer";
import { MeetingTranscriptPassage } from "./MeetingTranscriptPassage";
import { Markdown } from "./markdown/Markdown";
import { useStickToBottom } from "./use-stick-to-bottom";

interface MeetingMinutesPanelProps {
  onToast?: (message: string) => void;
  onOpenModelSettings?: () => void;
}

type DetailTab = "minutes" | "transcript";

const STATUS_LABELS: Record<string, string> = {
  recording: "录音中",
  paused: "已暂停",
  interrupted: "录音已中断",
  importing: "正在导入",
  recorded: "等待转写",
  transcribing: "正在转写",
  summarizing: "正在生成纪要",
  transcribed: "转写已完成",
  partial: "部分转写失败",
  failed: "处理失败",
  completed: "已完成",
};

const NATIVE_JOB_STATUSES = ["importing", "transcribing", "summarizing"];

function needsLocalTranscription(record: MeetingRecord) {
  if (!record.recordedSamples) return false;
  if (!record.transcript.length) return true;
  if (record.live) return record.live.processedSamples < record.recordedSamples;
  return ["recorded", "partial", "failed", "interrupted", "importing", "transcribing"].includes(record.status)
    || record.chunks.some(chunk => chunk.status !== "completed");
}

function meetingStatusLabel(record: MeetingRecord) {
  if (["transcribed", "completed"].includes(record.status) && needsLocalTranscription(record)) return "待补齐转写";
  if (record.status === "completed" && record.minutes) return "纪要已生成";
  return STATUS_LABELS[record.status] ?? record.status;
}

const SOURCE_LABELS: Record<RecordingSource, string> = {
  microphone: "麦克风",
  system: "系统声音",
  both: "麦克风 + 系统声音",
};

const RECORDING_SOURCES = [
  { id: "microphone", label: "麦克风", detail: "仅录制麦克风采集的声音", icon: Mic },
  { id: "system", label: "电脑声音", detail: "仅录制电脑播放的声音", icon: MonitorPlay },
  { id: "both", label: "麦克风和电脑声音", detail: "将两路声音合并为一条音轨", icon: Headphones },
] as const;

const MEETING_TIME = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" });
const MEETING_WEEKDAY = new Intl.DateTimeFormat("zh-CN", { weekday: "short" });
const MEETING_DATE = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" });
const MEETING_FULL_DATE = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric" });

function groupMeetings(records: MeetingRecord[], query: string) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const monday = new Date(today);
  monday.setDate(today.getDate() - (today.getDay() + 6) % 7);
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  const groups = [
    { title: "今天", rows: [] as { record: MeetingRecord; date: string }[] },
    { title: "本周", rows: [] as { record: MeetingRecord; date: string }[] },
    { title: "更早", rows: [] as { record: MeetingRecord; date: string }[] },
  ];
  const search = query.trim().toLocaleLowerCase();
  for (const record of records.filter(record => record.title.toLocaleLowerCase().includes(search)).sort((a, b) => b.createdAt - a.createdAt)) {
    const date = new Date(record.createdAt);
    if (!Number.isFinite(date.getTime())) {
      groups[2].rows.push({ record, date: "" });
      continue;
    }
    const time = MEETING_TIME.format(date);
    if (date >= today && date < tomorrow) {
      groups[0].rows.push({ record, date: time });
    } else if (date >= monday && date < today) {
      groups[1].rows.push({ record, date: `${MEETING_WEEKDAY.format(date)} ${time}` });
    } else {
      const formatter = date.getFullYear() === today.getFullYear() ? MEETING_DATE : MEETING_FULL_DATE;
      groups[2].rows.push({ record, date: `${formatter.format(date)} ${time}` });
    }
  }
  return groups.filter(group => group.rows.length);
}

function errorText(error: unknown): string {
  return String(error).replace(/^Error:\s*/, "");
}

function defaultMeetingTitle(): string {
  return `会议 ${new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date())}`;
}

function MeetingRecordTitle({ title, readOnly, onRename }: {
  title: string;
  readOnly: boolean;
  onRename: (title: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mounted = useRef(true);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (editing) { input.current?.focus(); input.current?.select(); }
    else if (wasEditing.current) trigger.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  const cancel = () => {
    if (savingRef.current) return;
    setEditing(false);
    setError(null);
  };
  const save = async () => {
    if (readOnly || savingRef.current) return;
    const next = value.trim();
    if (!next) { setError("录音名称不能为空"); input.current?.focus(); return; }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await onRename(next);
      if (mounted.current) setEditing(false);
    } catch (error) {
      if (mounted.current) setError(errorText(error));
    } finally {
      savingRef.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  return <div className="meeting-title">
    {editing ? <div className="meeting-title__editor">
      <div className="meeting-title__controls">
        <Input embedded ref={input} aria-label="录音名称" aria-invalid={!!error} value={value} disabled={readOnly || saving}
          onChange={event => { setValue(event.target.value); setError(null); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") { event.preventDefault(); void save(); }
            if (event.key === "Escape") { event.preventDefault(); cancel(); }
          }} />
        <InlineButton type="button" className="meeting-icon-button" aria-label="保存录音名称" title="保存" disabled={readOnly || saving || !value.trim()} onClick={() => void save()}>{saving ? <Loader2 size={16} className="meeting-spin" /> : <Check size={16} />}</InlineButton>
        <InlineButton type="button" className="meeting-icon-button" aria-label="取消重命名" title="取消" disabled={saving} onClick={cancel}><X size={16} /></InlineButton>
      </div>
      {error && <p className="meeting-title__error" role="alert">{error}</p>}
    </div> : <h2 aria-label={title}><InlineButton ref={trigger} type="button" className="meeting-title__trigger" aria-label="重命名录音" title="点击重命名" disabled={readOnly}
      onClick={() => { setValue(title); setError(null); setEditing(true); }}><span>{title}</span><Pencil size={18} aria-hidden="true" /></InlineButton></h2>}
  </div>;
}

export function MeetingMinutesPanel({
  onToast,
  onOpenModelSettings,
}: MeetingMinutesPanelProps) {
  const tabPrefix = useId().replace(/:/g, "");
  const [selected, setSelected] = useState<MeetingRecord | null>(null);
  const selectedId = selected?.id ?? null;
  const inLibrary = selectedId === null;
  const [records, setRecords] = useState<MeetingRecord[]>([]);
  const listRefreshRef = useRef(0);
  const selectedIdRef = useRef<string | null>(null);
  const activeRecordingIdRef = useRef<string | null>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const openedRow = useRef<HTMLButtonElement | null>(null);
  const navigationFocus = useRef<"list" | "detail" | null>(null);
  const [transcriptConflict, setTranscriptConflict] = useState<MeetingDraftConflict | undefined>();
  const [minutesConflict, setMinutesConflict] = useState<MeetingDraftConflict | undefined>();
  const [hasMinutesDraft, setHasMinutesDraft] = useState(false);
  const [hasTranscriptDraft, setHasTranscriptDraft] = useState(false);
  const [editingMinutes, setEditingMinutes] = useState(false);
  const [draftMinutes, setDraftMinutes] = useState("");
  const [tab, setTab] = useState<DetailTab>("minutes");
  const [busyByRecord, setBusyByRecord] = useState<Record<string, string>>({});
  const busy = selectedId ? busyByRecord[selectedId] ?? null : null;
  const [startingRecording, setStartingRecording] = useState(false);
  const [listLoading, setListLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [, setDraftRevision] = useState(0);
  const [draftTranscript, setDraftTranscript] = useState<TranscriptSegment[]>([]);
  const [recorder, setRecorder] = useState(meetingRecorder.current());
  const [activeJobs, setActiveJobs] = useState<Record<string, boolean | undefined>>({});
  const [recordingSource, setRecordingSource] = useState<RecordingSource>(() => { try { const stored = localStorage.getItem("echo.meeting.recording-source"); if (stored === "system" || stored === "both") return stored; } catch { /* use microphone */ } return "microphone"; });
  const [captureSupport, setCaptureSupport] = useState<CaptureSupport | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [minutesTarget, setMinutesTarget] = useState<MeetingMinutesTarget | null>();
  const [targetCheck, setTargetCheck] = useState(0);
  const [listQuery, setListQuery] = useState("");
  const [query, setQuery] = useState("");
  const [editingTranscript, setEditingTranscript] = useState(false);
  const [seekRequest, setSeekRequest] = useState<MeetingSeek>();
  const playerControl = useRef<MeetingPlayerHandle | null>(null);
  const seekSequence = useRef(0);
  const [playPosition, setPlayPosition] = useState(-1);
  const [followPlayback, setFollowPlayback] = useState(true);
  const [menu, setMenu] = useState<"export" | null>(null);
  const [sendingRecording, setSendingRecording] = useState(false);
  const rowRefs = useRef(new Map<number, HTMLDivElement>());
  const tabTouched = useRef(false);

  const applyRecord = useCallback((record: MeetingRecord) => {
    const transcript = meetingDrafts.transcript(record);
    const minutes = meetingDrafts.minutes(record);
    setSelected(record);
    setDraftTranscript(transcript.value);
    setTranscriptConflict(transcript.conflict);
    setDraftMinutes(minutes.value);
    setMinutesConflict(minutes.conflict);
    setHasMinutesDraft(meetingDrafts.hasMinutes(record.id));
    setHasTranscriptDraft(meetingDrafts.hasTranscript(record.id));
    if (minutes.conflict) setEditingMinutes(false);
  }, []);

  useEffect(() => {
    void meetingCaptureSupport().then(support => { setCaptureSupport(support); if (!support.systemAudio) setRecordingSource("microphone"); }).catch(() => { setCaptureSupport({ systemAudio: false, detail: "无法检测系统声音采集能力" }); setRecordingSource("microphone"); });
    void meetingRecorder.syncNative().catch(() => undefined);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setMinutesTarget(undefined);
    void meetingMinutesTarget().then(target => {
      if (!cancelled) setMinutesTarget(target);
    }).catch(() => {
      if (!cancelled) setMinutesTarget(null);
    });
    return () => { cancelled = true; };
  }, [inLibrary, targetCheck]);

  const refreshJobState = useCallback(async (record: MeetingRecord) => {
    if (!NATIVE_JOB_STATUSES.includes(record.status)) {
      setActiveJobs((current) => current[record.id] === false ? current : { ...current, [record.id]: false });
      return;
    }
    setActiveJobs((current) => ({ ...current, [record.id]: undefined }));
    try {
      const active = await meetingJobActive(record.id);
      setActiveJobs((current) => ({ ...current, [record.id]: active }));
    } catch {
      setActiveJobs((current) => current[record.id] === false ? current : { ...current, [record.id]: false });
    }
  }, []);

  const resetRecordInteraction = useCallback(() => {
    setEditingMinutes(false);
    setEditingTranscript(false);
    setMenu(null);
    setQuery("");
    setPlayPosition(-1);
    setSeekRequest(undefined);
    tabTouched.current = false;
  }, []);

  const refreshList = useCallback(async (preferId?: string, expectedSelectedId?: string) => {
    const request = ++listRefreshRef.current;
    const recorderAtRequest = meetingRecorder.current();
    setListLoading(true);
    setLoadError(null);
    try {
      const next = await meetingList();
      if (request !== listRefreshRef.current) return;
      const cachedId = recorderAtRequest.meeting?.id;
      if (!recorderAtRequest.active && cachedId && cachedId !== preferId && !next.some(item => item.id === cachedId)) {
        meetingRecorder.clearDeletedMeeting(cachedId);
      }
      const { active, meeting } = meetingRecorder.current();
      setRecords(active && meeting && !next.some(item => item.id === meeting.id) ? [meeting, ...next] : next);
      const currentId = selectedIdRef.current;
      if (!currentId || expectedSelectedId !== undefined && currentId !== expectedSelectedId) return;
      const target = preferId ?? currentId;
      const liveRecord = active && meeting?.id === target ? meeting : null;
      const record = liveRecord ?? next.find(item => item.id === target) ?? (preferId ? await meetingGet(preferId) : null);
      if (request !== listRefreshRef.current || selectedIdRef.current !== currentId) return;

      const recordId = record?.id ?? null;
      if (recordId !== currentId) resetRecordInteraction();
      selectedIdRef.current = recordId;
      if (record) {
        if (recordId !== currentId) setTab(record.minutes ? "minutes" : "transcript");
        applyRecord(record);
        void refreshJobState(record);
      } else {
        setSelected(null);
        setDraftTranscript([]);
      }
    } catch (error) {
      if (request === listRefreshRef.current) setLoadError(errorText(error));
    } finally {
      if (request === listRefreshRef.current) setListLoading(false);
    }
  }, [applyRecord, refreshJobState, resetRecordInteraction]);

  useEffect(() => {
    void refreshList();
  // Initial native hydration only. Selection changes are loaded explicitly.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => meetingRecorder.subscribe((snapshot) => {
    setRecorder(snapshot);
    const record = snapshot.meeting;
    const activeId = snapshot.active ? record?.id ?? null : null;
    const recordingStarted = activeId !== null && activeRecordingIdRef.current !== activeId;
    activeRecordingIdRef.current = activeId;
    if (record) {
      // Level and PCM progress belong to the recorder; browsing or editing
      // another meeting must retain its selection and unsaved draft.
      if (recordingStarted && !selectedIdRef.current) {
        resetRecordInteraction();
        selectedIdRef.current = record.id;
        setTab("transcript");
      }
      if (selectedIdRef.current === record.id) {
        applyRecord(record);
        if (!snapshot.active && record.minutes && !tabTouched.current) setTab("minutes");
      }
      void refreshJobState(record);
      setRecords(current => [record, ...current.filter(item => item.id !== record.id)]);
    }
  }), [applyRecord, refreshJobState, resetRecordInteraction]);

  useEffect(() => {
    const processing = selected && (NATIVE_JOB_STATUSES.includes(selected.status) || recorder.processingIds?.includes(selected.id));
    const selectedJobActive = selected ? activeJobs[selected.id] : false;
    if ((!processing || selectedJobActive === false && !recorder.processingIds?.includes(selected?.id ?? "")) && !busy?.startsWith("process:")) return;
    const timer = window.setInterval(() => {
      if (!selectedId) return;
      void meetingGet(selectedId).then((record) => {
        if (selectedIdRef.current !== record.id) return;
        applyRecord(record);
        if (record.minutes && !tabTouched.current && !editingMinutes && !editingTranscript) setTab("minutes");
        setRecords((current) => current.map((item) => item.id === record.id ? record : item));
        void refreshJobState(record);
      }).catch(() => {});
    }, 1_500);
    return () => window.clearInterval(timer);
  }, [activeJobs[selectedId ?? ""], applyRecord, busy, refreshJobState, selected?.id, selected?.status, selectedId, recorder.processingIds, editingMinutes, editingTranscript]);

  const chooseRecord = (record: MeetingRecord, row?: HTMLButtonElement) => {
    if (row) openedRow.current = row;
    navigationFocus.current = "detail";
    resetRecordInteraction();
    selectedIdRef.current = record.id;
    applyRecord(record);
    void refreshJobState(record);
    setTab(record.minutes ? "minutes" : "transcript");
  };

  const returnToLibrary = () => {
    navigationFocus.current = "list";
    selectedIdRef.current = null;
    setSelected(null);
    resetRecordInteraction();
  };

  useEffect(() => {
    if (navigationFocus.current === "detail" && selectedId) {
      backButton.current?.focus();
    } else if (navigationFocus.current === "list" && !selectedId) {
      const row = openedRow.current;
      (row?.isConnected ? row : startButton.current)?.focus();
      openedRow.current = null;
    } else {
      return;
    }
    navigationFocus.current = null;
  }, [selectedId]);

  const applyUpdatedRecord = (record: MeetingRecord) => {
    setRecords(current => current.map(item => item.id === record.id ? record : item));
    if (selectedIdRef.current === record.id) applyRecord(record);
  };

  const setRecordBusy = (recordId: string, action: string | null) => {
    setBusyByRecord(current => {
      if (action) return { ...current, [recordId]: action };
      const next = { ...current };
      delete next[recordId];
      return next;
    });
  };

  const retryTranscription = async () => {
    if (!selectedId) return;
    setRecordBusy(selectedId, "retry-transcription");
    try {
      await meetingRecorder.retryTranscription();
    } catch (error) {
      onToast?.(`重试转写失败：${errorText(error)}`);
    } finally {
      setRecordBusy(selectedId, null);
    }
  };

  const startRecording = async () => {
    if (minutesTarget === undefined || startingRecording || recorder.active) return;
    if (minutesTarget && !window.confirm(
      `录音结束后，将把会议标题和转写原文发送给 ${minutesTarget.modelId}（${minutesTarget.recipient}）生成纪要。\n开始录音？`,
    )) return;
    setStartingRecording(true);
    navigationFocus.current = "detail";
    setCaptureError(null);
    try {
      const title = defaultMeetingTitle();
      const record = minutesTarget
        ? await meetingRecorder.start(title, recordingSource, minutesTarget)
        : await meetingRecorder.start(title, recordingSource);
      if (selectedIdRef.current !== record.id) chooseRecord(record);
      setTab("transcript"); setFollowPlayback(true); tabTouched.current = false;
      await refreshList(record.id, record.id);
      try { localStorage.setItem("echo.meeting.recording-source", recordingSource); } catch { /* recording remains usable in private storage */ }
    } catch (error) {
      navigationFocus.current = null;
      await refreshList();
      setCaptureError(errorText(error));
      onToast?.(`开始录音失败：${errorText(error)}`);
    } finally {
      setStartingRecording(false);
    }
  };

  const stopRecording = async () => {
    if (!selectedId) return;
    setRecordBusy(selectedId, "stop");
    try {
      const record = await meetingRecorder.stop();
      await refreshList(record.id, record.id);
    } catch (error) {
      if (!meetingRecorder.current().meeting) await refreshList();
      onToast?.(`结束录音失败：${errorText(error)}`);
    } finally {
      setRecordBusy(selectedId, null);
    }
  };

  const togglePause = async () => {
    if (!selectedId) return;
    setRecordBusy(selectedId, "pause");
    try {
      await meetingRecorder.setPaused(!recorder.paused);
    } catch (error) {
      onToast?.(`切换录音状态失败：${errorText(error)}`);
    } finally {
      setRecordBusy(selectedId, null);
    }
  };

  const processMeeting = async (record: MeetingRecord) => {
    setRecordBusy(record.id, `process:${record.id}`);
    setActiveJobs((current) => ({ ...current, [record.id]: undefined }));
    setSelected({ ...record, status: "transcribing", error: undefined });
    setTab("transcript");
    try {
      const completed = await meetingProcess(record.id);
      await refreshList(completed.id, record.id);
      if (selectedIdRef.current === record.id && completed.minutes) setTab("minutes");
    } catch (error) {
      await refreshList(record.id, record.id);
      onToast?.(`处理失败：${errorText(error)}`);
    } finally {
      setRecordBusy(record.id, null);
    }
  };

  const regenerate = async () => {
    if (!selected) return;
    if (hasTranscriptDraft) {
      onToast?.("请先保存转写校对，再生成会议纪要");
      return;
    }
    setRecordBusy(selected.id, "regenerate");
    try {
      const target = await meetingMinutesTarget();
      setMinutesTarget(target);
      if (selectedIdRef.current !== selected.id) return;
      const replacement = selected.minutes ? "生成后可恢复上次纪要。\n" : "";
      if (!window.confirm(`将「${selected.title}」的标题和转写原文发送给 ${target.modelId}（${target.recipient}）生成纪要。\n${replacement}继续生成？`)) return;
      const record = await meetingRegenerateMinutes(selected.id, target);
      await refreshList(record.id, record.id);
      if (selectedIdRef.current === record.id) setTab("minutes");
    } catch (error) {
      await refreshList(selected.id, selected.id);
      onToast?.(`重新生成失败：${errorText(error)}`);
    } finally {
      setRecordBusy(selected.id, null);
    }
  };

  const saveTranscript = async () => {
    if (!selected || transcriptConflict || busy || activeJobs[selected.id] !== false) return;
    const submitted = draftTranscript;
    const renames = meetingDrafts.transcript(selected).speakerRenames;
    setRecordBusy(selected.id, "save-transcript");
    try {
      const record = await meetingUpdate(selected.id, { transcript: submitted,
        expectedContent: { transcript: selected.transcript, minutes: selected.minutes ?? null, ...(renames?.length && { speakerRenames: renames }) } });
      meetingDrafts.savedTranscript(record, submitted);
      await refreshList(record.id, record.id);
      onToast?.("校对已保存，请重新生成会议纪要");
      if (selectedIdRef.current === record.id) setEditingTranscript(false);
      return record;
    } catch (error) {
      await refreshList(selected.id, selected.id);
      onToast?.(`保存转写失败：${errorText(error)}`);
    } finally {
      setRecordBusy(selected.id, null);
    }
  };

  const changeTranscript = (update: (current: TranscriptSegment[]) => TranscriptSegment[], rename?: [string, string]) => {
    if (!selected || transcriptConflict || busy || activeJobs[selected.id] !== false) return;
    const next = update(draftTranscript);
    meetingDrafts.editTranscript(selected, next, rename);
    setDraftTranscript(next);
    setHasTranscriptDraft(meetingDrafts.hasTranscript(selected.id));
  };

  const saveMinutes = async () => {
    if (!selected || minutesConflict || hasTranscriptDraft || busy || activeJobs[selected.id] !== false) return;
    const submitted = draftMinutes;
    setRecordBusy(selected.id, "save-minutes");
    try {
      const record = await meetingUpdate(selected.id, { minutes: submitted,
        expectedContent: { transcript: selected.transcript, minutes: selected.minutes ?? null } });
      meetingDrafts.savedMinutes(record, submitted);
      if (selectedIdRef.current === record.id) setEditingMinutes(false);
      await refreshList(record.id, record.id);
      return record;
    } catch (error) {
      await refreshList(selected.id, selected.id);
      onToast?.(`保存纪要失败：${errorText(error)}`);
    } finally {
      setRecordBusy(selected.id, null);
    }
  };

  const copyMinutes = async () => {
    const content = editingMinutes ? draftMinutes : selected?.minutes;
    if (!content) return;
    const copied = await copyShareText(content);
    onToast?.(copied ? "会议纪要已复制" : "复制失败，请使用导出保存会议纪要");
  };

  const doExport = async (kind: "audio" | "minutes" | "minutes_docx" | "minutes_pdf" | "transcript" | "srt") => {
    if (!selected) return;
    try {
      if (kind.startsWith("minutes") && hasMinutesDraft && !await saveMinutes()) return;
      if ((kind === "transcript" || kind === "srt") && hasTranscriptDraft && !await saveTranscript()) return;
      const path = await meetingExport(selected.id, kind);
      if (path) onToast?.(`已导出“${path.split(/[\\/]/).pop()}”`);
    } catch (error) {
      onToast?.(`导出失败：${errorText(error)}`);
    }
  };

  const removeMeeting = async () => {
    if (!selected || meetingRecorder.current().meeting?.id === selected.id && meetingRecorder.current().active) {
      onToast?.("请先结束正在进行的录音");
      return;
    }
    if (!window.confirm(`删除《${selected.title}》及本地录音？文件将移入系统回收站。`)) return;
    try {
      await meetingDelete(selected.id);
      meetingRecorder.clearDeletedMeeting(selected.id);
      meetingDrafts.remove(selected.id);
      setRecords(current => current.filter(record => record.id !== selected.id));
      if (selectedIdRef.current === selected.id) returnToLibrary();
      await refreshList();
    } catch (error) {
      onToast?.(`删除失败：${errorText(error)}`);
    }
  };

  const recordingThis = recorder.active && recorder.meeting?.id === selected?.id;
  const { scrollRef: liveScrollRef, contentRef: liveContentRef, following: followingLive, scrollToBottom } = useStickToBottom({
    contentVersion: recordingThis ? selected?.transcript : undefined,
    sessionId: recordingThis ? selectedId : null,
    streaming: recordingThis,
  });
  const captureIssues = selected?.captureIssues ?? [];
  const unstableSources = [...new Set(captureIssues.filter(issue => issue.occurrences > 1)
    .map(issue => SOURCE_LABELS[issue.source]))];
  const processingThis = Boolean(selected && (recorder.processingIds?.includes(selected.id) || NATIVE_JOB_STATUSES.includes(selected.status) && activeJobs[selected.id] !== false));
  const selectedJobActive = selected ? activeJobs[selected.id] : false;
  const readOnly = recordingThis || processingThis || busy !== null || selectedJobActive === undefined;
  const needsTranscription = Boolean(selected && needsLocalTranscription(selected));
  const awaitingImportedTranscription = selected?.captureSource === "imported"
    && !selected.transcript.length && !selected.error;
  const canGenerateMinutes = Boolean(selected?.transcript.length && !needsTranscription);
  const retryLocalTranscription = selected && (selected.error || ["failed", "partial"].includes(selected.status)
    || selected.chunks.some(chunk => chunk.status === "failed"));
  const seekTo = useCallback((time: number, autoplay: boolean) => {
    setTab("transcript"); setQuery(""); setPlayPosition(time); setFollowPlayback(true);
    const request = { time, autoplay, sequence: ++seekSequence.current };
    playerControl.current?.seek(request);
    setSeekRequest(request);
    tabTouched.current = true;
  }, []);
  const activeSegment = selected?.transcript.find(segment => playPosition >= segment.start && playPosition < segment.end)?.id;
  useEffect(() => {
    if (recordingThis || !followPlayback || editingTranscript || tab !== "transcript") return;
    if (activeSegment !== undefined) rowRefs.current.get(activeSegment)?.scrollIntoView?.({ block: "nearest" });
  }, [followPlayback, editingTranscript, tab, recordingThis, selected?.transcript, activeSegment]);
  useEffect(() => {
    if (recorder.processingIds) void refreshList();
  }, [recorder.processingIds, refreshList]);

  const minutesMarkup = useMemo(() => (selected?.minutes ?? "").replace(/\[(\d{2}:\d{2}:\d{2})\](?!\()/g, (match, stamp: string) => {
    const parts = stamp.split(":").map(Number);
    const time = parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (!selected?.transcript.some(segment => time >= Math.floor(segment.start) && time <= Math.ceil(segment.end))) return match;
    return `[${stamp}](#meeting-time-${time})`;
  }), [selected?.minutes, selected?.transcript]);
  const transcriptRows = useMemo(() => (editingTranscript ? draftTranscript : selected?.transcript ?? []).filter(segment => !query || `${segment.speaker} ${segment.text}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())), [editingTranscript, draftTranscript, selected?.transcript, query]);
  const changeRef = useRef(changeTranscript); changeRef.current = changeTranscript;
  const changeText = useCallback((id: number, text: string) => changeRef.current(current => current.map(item => item.id === id ? { ...item, text } : item)), []);
  const changeSpeaker = useCallback((id: number, name: string) => changeRef.current(current => current.map(item => item.id === id ? { ...item, speaker: name } : item)), []);
  const originalSpeakers = useMemo(() => new Map(selected?.transcript.map(segment => [segment.id, segment.speaker])), [selected?.transcript]);
  const renameSpeaker = useCallback((from: string, to: string) => {
    changeRef.current(current => current.map(item => originalSpeakers.get(item.id) === from ? { ...item, speaker: to } : item), [from, to]);
  }, [originalSpeakers]);
  const registerRow = useCallback((id: number, node: HTMLDivElement | null) => { if (node) rowRefs.current.set(id, node); else rowRefs.current.delete(id); }, []);
  const switchTab = (next: DetailTab) => { setTab(next); setMenu(null); tabTouched.current = true; };
  const exportedDraft = tab === "minutes" ? hasMinutesDraft : hasTranscriptDraft;
  const listReady = !listLoading && !loadError;
  const groups = useMemo(() => groupMeetings(records, listQuery), [listQuery, records]);
  const source = RECORDING_SOURCES.find(item => item.id === recordingSource) ?? RECORDING_SOURCES[0];
  const recordingState = recorder.pendingSave ? "等待保存" : recorder.paused ? "已暂停" : "录音中";
  const transcriptionState = recorder.transcription?.state === "unavailable" ? "转写等待恢复"
    : recorder.transcription?.state === "recognizing" ? "正在识别短句" : "实时转写";
  const label = SIDEBAR_MENU_ITEMS.meetings.label;
  const listErrorNotice = loadError && <div className="meeting-workbench__notice" role="alert">纪要列表读取失败：{loadError}<InlineButton type="button" onClick={() => void refreshList()}>重试</InlineButton></div>;
  const draftRecoveryNotice = meetingDrafts.persistenceError() && <div className="meeting-workbench__notice meeting-error-text" role="alert">
    {meetingDrafts.persistenceError()}
    <InlineButton type="button" onClick={() => {
      try { meetingDrafts.ensureDurable();  }
      catch (error) { onToast?.(String(error).replace(/^Error:\s*/, "")); }
      if (selected) applyRecord(selected);
      setDraftRevision(value => value + 1);
    }}>重试保存草稿</InlineButton>
    {meetingDrafts.recoveryBytes() !== null && <details>
      <summary>恢复原始草稿数据</summary>
      <p>可复制原始数据自行恢复；重新开始前会保留本地恢复副本。</p>
      <Textarea embedded readOnly aria-label="原始会议草稿数据" value={meetingDrafts.recoveryBytes() ?? ""} />
      <InlineButton type="button" onClick={() => {
        if (!window.confirm("重新开始会议草稿？请先确认原始数据已保留。本机会保留恢复副本。")) return;
        try { meetingDrafts.resetUnreadable(); if (selected) applyRecord(selected); setDraftRevision(value => value + 1); }
        catch (error) { onToast?.(`无法重新开始：${String(error)}`); }
      }}>保留恢复副本并重新开始</InlineButton>
    </details>}
  </div>;

  return <section className="meeting-workbench" aria-label={label}>
    <ManagementToolbar title={inLibrary ? label : undefined} className="meeting-workbench__toolbar">
      {!inLibrary && <InlineButton ref={backButton} type="button" className="meeting-workbench__back" aria-label="返回会议列表" onClick={returnToLibrary}><ArrowLeft size={16} aria-hidden="true" />{label}</InlineButton>}
      {recordingThis ? <div className="meeting-workbench__actions meeting-recording-controls" aria-label="录音控制" role="group">
        <span className={`meeting-live-status${recordingState === "录音中" ? " is-recording" : ""}`} role="status">{recordingState}</span>
        <strong>{formatMeetingDuration(recorder.meeting?.durationSeconds ?? 0)}</strong>
        {!recorder.pendingSave && <InlineButton type="button" disabled={busy !== null || Boolean(recorder.error) && recorder.source !== "microphone"} onClick={() => void togglePause()}>
          {recorder.paused ? <Play size={15} aria-hidden="true" /> : <Pause size={15} aria-hidden="true" />}{recorder.paused ? "继续录音" : "暂停录音"}
        </InlineButton>}
        <InlineButton type="button" className="meeting-stop" disabled={busy !== null} onClick={() => void stopRecording()}>
          {busy === "stop" ? <Loader2 size={15} className="meeting-spin" aria-hidden="true" /> : <CircleStop size={15} aria-hidden="true" />}{recorder.pendingSave ? "重试保存" : "结束录音"}
        </InlineButton>
      </div> : recorder.active ? <div className="meeting-workbench__actions">
        <InlineButton type="button" ref={inLibrary ? startButton : undefined} onClick={() => recorder.meeting && chooseRecord(recorder.meeting)}>返回正在录音</InlineButton>
      </div> : inLibrary && <div className="meeting-workbench__actions">
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger type="button" render={<InlineButton />} className="meeting-source-trigger" aria-label={`录音来源：${source.label}`} disabled={startingRecording}>
            <source.icon size={16} aria-hidden="true" /><span>{source.label}</span><ChevronDown size={14} aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent className="meeting-source-menu" aria-label="录音来源" align="end" sideOffset={6}>
            <DropdownMenuRadioGroup value={recordingSource} onValueChange={value => {
              const next = RECORDING_SOURCES.find(item => item.id === value);
              if (next) { setRecordingSource(next.id); setCaptureError(null); }
            }}>
              {RECORDING_SOURCES.map(item => <DropdownMenuRadioItem key={item.id} value={item.id} disabled={item.id !== "microphone" && !captureSupport?.systemAudio}>
                <item.icon size={16} aria-hidden="true" /><span className="meeting-source-menu__option"><strong>{item.label}</strong><small>{item.detail}</small></span>
              </DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
            {captureSupport?.systemAudio === false && captureSupport.detail && <p>{captureSupport.detail}</p>}
          </DropdownMenuContent>
        </DropdownMenu>
        <ManagementAction ref={startButton} loading={startingRecording} disabled={minutesTarget === undefined || recordingSource !== "microphone" && !captureSupport?.systemAudio} onClick={() => void startRecording()}>
          <Mic size={16} aria-hidden="true" />开始录音
        </ManagementAction>
      </div>}
    </ManagementToolbar>
    <div className="meeting-workbench__body">
      <section className="meeting-library" aria-label="会议记录" hidden={!inLibrary}>
        {inLibrary && listErrorNotice}
        {inLibrary && draftRecoveryNotice}
        {captureError && <div className="meeting-workbench__notice meeting-error-text" role="alert">录音未开始：{captureError}</div>}
        {minutesTarget === null && !recorder.active && <div className="meeting-library__minutes">
          <p className="meeting-muted">当前可录音并在本机转写。配置可用模型后，可在详情页生成纪要。</p>
          <div>
            <InlineButton type="button" onClick={() => setTargetCheck(value => value + 1)}>重新检查纪要模型</InlineButton>
            {onOpenModelSettings && <InlineButton type="button" onClick={onOpenModelSettings}>模型设置</InlineButton>}
          </div>
        </div>}
        {records.length > 0 && <div className="meeting-library__header">
          <h2 className="meeting-library__heading">最近会议</h2>
          <label className="meeting-search"><Search size={15} aria-hidden="true" /><Input embedded type="search" aria-label="搜索会议名称" placeholder="搜索会议" value={listQuery} onChange={event => setListQuery(event.target.value)} /></label>
        </div>}
        {groups.map(group => <div className="meeting-library__group" key={group.title}>
          <h3>{group.title}</h3>
          <ul>{group.rows.map(({ record, date }) => {
            const status = recorder.meeting?.id === record.id && recorder.pendingSave ? "等待保存"
              : recorder.processingIds?.includes(record.id) && !NATIVE_JOB_STATUSES.includes(record.status) ? "处理中"
              : record.error || !["completed", "transcribed"].includes(record.status) || needsLocalTranscription(record) ? meetingStatusLabel(record) : null;
            return <li key={record.id}>
              <InlineButton type="button" className="meeting-library__item" onClick={event => chooseRecord(record, event.currentTarget)}>
                <FileText size={16} aria-hidden="true" /><span className="meeting-library__item-label"><strong>{record.title}</strong>{date && <small>{date}</small>}</span>
                <span className="meeting-library__item-meta"><span className={status ? "meeting-library__status" : undefined}>{status ?? formatMeetingDuration(record.durationSeconds)}</span></span>
                <ChevronRight size={15} aria-hidden="true" />
              </InlineButton>
            </li>;
          })}</ul>
        </div>)}
        {listLoading && !records.length && <p className="meeting-muted" role="status">正在读取会议纪要…</p>}
        {listReady && !records.length && <div className="meeting-library__empty">
          <h2>暂无会议纪要</h2>
          <p className="meeting-muted">录音结束后，纪要和转写原文会出现在这里。</p>
        </div>}
        {listReady && records.length > 0 && !groups.length && <p className="meeting-muted" role="status">没有找到匹配的会议</p>}
      </section>
      {selected && <section className="meeting-workbench__detail" aria-label="会议详情">
          <div className="meeting-workbench__detail-body">
          {listErrorNotice}
          {draftRecoveryNotice}
          <header className="meeting-workbench__record-header">
            <div className="meeting-workbench__record-info">
              <MeetingRecordTitle key={selected.id} title={selected.title} readOnly={readOnly} onRename={async title => {
                try {
                  const record = await meetingUpdate(selected.id, { title });
                  applyUpdatedRecord(record);
                  void refreshList(record.id, record.id);
                } catch (error) { onToast?.(errorText(error)); throw error; }
              }} />
              <p className="meeting-muted meeting-workbench__record-meta">{recordingThis ? <>
                <span>{SOURCE_LABELS[recorder.source ?? "microphone"]} · {transcriptionState}</span>
                <meter aria-label="输入电平" min="0" max="1" value={recorder.level} />
                <span>{recorder.pendingSave ? "等待保存" : recorder.error ? "保存需要处理" : recorder.meeting?.recordedSamples ? "音频持续保存在本机" : "正在收音"}</span>
              </> : <>
                <span>{new Date(selected.createdAt).toLocaleString("zh-CN")} · {formatMeetingDuration(selected.durationSeconds)}</span>
                <span className={`meeting-status${["failed", "partial"].includes(selected.status) ? " meeting-status--error" : ""}`}>{meetingStatusLabel(selected)}</span>
              </>}</p>
            </div>
            {!recordingThis && <div className="meeting-workbench__record-actions">
              <InlineButton type="button" onClick={() => void (tab === "minutes" ? copyMinutes() : copyShareText((editingTranscript ? draftTranscript : selected.transcript).map(segment => `${segment.speaker}: ${segment.text}`).join("\n")).then(ok => onToast?.(ok ? "原文已复制" : "复制失败，请重试")))} disabled={tab === "minutes" && !selected.minutes}><Copy size={18} />复制</InlineButton>
              <InlineButton type="button" aria-expanded={menu === "export"} onClick={() => setMenu(value => value === "export" ? null : "export")}><Download size={18} />{exportedDraft ? "保存并导出" : "导出"}</InlineButton>
              <InlineButton type="button" className="meeting-delete" aria-label="删除录音" disabled={readOnly} onClick={() => void removeMeeting()}><Trash2 size={18} />删除</InlineButton>
              {!selected.minutes && (tab === "transcript" || !canGenerateMinutes) && <InlineButton type="button" className="meeting-workbench__generate" disabled={readOnly || hasTranscriptDraft || !canGenerateMinutes} onClick={() => void regenerate()}>生成会议纪要</InlineButton>}
            </div>}
          </header>
          {menu === "export" && <div className="meeting-workbench__menu" aria-label="导出选项">
            {selected.minutes && <>{(["minutes_docx", "minutes_pdf", "minutes"] as const).map((kind, index) => <InlineButton key={kind} type="button" disabled={readOnly || hasTranscriptDraft || !!minutesConflict} onClick={() => void doExport(kind)}>{["Word", "PDF", "Markdown"][index]}</InlineButton>)}</>}
            <InlineButton type="button" disabled={readOnly || !selected.transcript.length || !!transcriptConflict} onClick={() => void doExport("transcript")}>原文 TXT</InlineButton><InlineButton type="button" disabled={readOnly || !selected.transcript.length || !!transcriptConflict} onClick={() => void doExport("srt")}>字幕 SRT</InlineButton><InlineButton type="button" disabled={!selected.recordedSamples} onClick={() => void doExport("audio")}>音频</InlineButton>
            <InlineButton type="button" disabled={!selected.recordedSamples || readOnly || sendingRecording} onClick={() => {
              setSendingRecording(true);
              void meetingSendWeixin(selected.id).then(parts => {
                setMenu(null);
                onToast?.(parts > 1 ? `录音已拆成 ${parts} 段并加入微信发送队列` : "录音已加入微信发送队列");
              }, error => onToast?.(errorText(error))).finally(() => setSendingRecording(false));
            }}>{sendingRecording ? "正在准备发送…" : "录音发到微信"}</InlineButton>
            {hasTranscriptDraft && <span className="meeting-muted">原文尚有校对草稿，请保存原文并更新纪要后再导出纪要。</span>}
          </div>}
          {!recordingThis && <nav className="meeting-tabs" aria-label="会议内容">
            <div role="tablist" aria-label="会议内容" onKeyDown={event => { if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return; event.preventDefault(); const next = event.key === "Home" ? "minutes" : event.key === "End" ? "transcript" : tab === "minutes" ? "transcript" : "minutes"; switchTab(next); event.currentTarget.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus(); }}><InlineButton type="button" role="tab" data-tab="minutes" id={`${tabPrefix}-minutes`} aria-controls={`${tabPrefix}-content`} aria-selected={tab === "minutes"} className={tab === "minutes" ? "is-active" : ""} onClick={() => switchTab("minutes")}>会议纪要</InlineButton><InlineButton type="button" role="tab" data-tab="transcript" id={`${tabPrefix}-transcript`} aria-controls={`${tabPrefix}-content`} aria-selected={tab === "transcript"} className={tab === "transcript" ? "is-active" : ""} onClick={() => switchTab("transcript")}>转写原文</InlineButton></div>
            {tab === "minutes" && (selected.minutes || selected.previousMinutes) && <div className="meeting-tabs__actions">
              {selected.minutes && <InlineButton type="button" disabled={readOnly || hasTranscriptDraft || needsTranscription || !selected.transcript.length} onClick={() => void regenerate()}><RefreshCw size={18} />重新生成纪要</InlineButton>}
              {selected.previousMinutes && <InlineButton type="button" disabled={readOnly || hasMinutesDraft} onClick={() => void meetingRestoreMinutes(selected.id).then(applyUpdatedRecord).catch(error => onToast?.(errorText(error)))}><RotateCcw size={18} />恢复上次纪要</InlineButton>}
              {selected.minutes && <InlineButton type="button" disabled={readOnly || hasTranscriptDraft || !!minutesConflict} onClick={() => setEditingMinutes(true)}><Pencil size={18} />编辑纪要</InlineButton>}
            </div>}
          </nav>}
          {!recordingThis && tab === "transcript" && <div className="meeting-transcript-toolbar">
            <label className="meeting-search"><Search size={14} /><Input embedded aria-label="查找原文" placeholder="查找转写原文" value={query} onChange={event => setQuery(event.target.value)} /></label>
            <InlineButton type="button" disabled={readOnly || !!transcriptConflict || !selected.transcript.length} onClick={() => setEditingTranscript(true)}><Pencil size={18} />校对原文</InlineButton>
          </div>}
          {recordingThis && unstableSources.length > 0 && <div className="meeting-workbench__notice meeting-workbench__notice--quality" role="status">
            {unstableSources.join("、")}曾多次出现采集异常，部分声音可能缺失。{!recorder.paused && !recorder.error && !recorder.pendingSave && "录音仍在进行。"}
          </div>}
          {!recordingThis && captureIssues.length > 0 && <div className="meeting-workbench__notice meeting-workbench__notice--quality">
            <details>
              <summary>可能缺少部分声音 · 查看片段</summary>
              <ul className="meeting-capture-issues">
                {captureIssues.map(issue => {
                  const start = issue.startSample / MEETING_SAMPLE_RATE;
                  const end = Math.ceil(issue.endSample / MEETING_SAMPLE_RATE);
                  const label = `${SOURCE_LABELS[issue.source]} · 约 ${formatMeetingDuration(start)}–${formatMeetingDuration(end)}`;
                  return <li key={`${issue.source}-${issue.startSample}`}>
                    <span>{label}</span>
                    {!recorder.active && <InlineButton type="button" aria-label={`回听 ${label}`} onClick={() => seekTo(Math.max(0, start - 1), true)}>回听</InlineButton>}
                  </li>;
                })}
              </ul>
              {recorder.active && <p>结束当前录音后可回听。</p>}
            </details>
          </div>}
          {recordingThis && recorder.transcription?.state === "unavailable" && <div className="meeting-workbench__notice" role="status">
            <span>本地短句转写暂不可用，录音继续保存在本机。</span>
            <InlineButton type="button" disabled={busy!==null||recorder.pendingSave} onClick={()=>void retryTranscription()}>{busy==='retry-transcription'?'正在重试…':'重试转写'}</InlineButton>
            {recorder.transcription.error && <details><summary>原因详情</summary><p>{recorder.transcription.error}</p></details>}
          </div>}
          {recordingThis && recorder.error && <div className="meeting-workbench__notice meeting-error-text" role="alert">{recorder.error}</div>}
          {processingThis && <div className="meeting-workbench__notice" role="status"><Loader2 size={15} className="meeting-spin" />{selected.status === "summarizing" || busy === "regenerate" ? "音频与原文已保存，正在整理纪要…" : "录音已保存，正在补齐本地转写…"}可以先查看原文或离开页面。</div>}
          {!recordingThis && selected.captureSource !== "imported" && selected.recordedSamples >= MAX_MEETING_RECORDING_SAMPLES &&
            <div className="meeting-workbench__notice" role="status">已达到 24 小时录音上限，音频已保存到上限处。</div>}
          {!recordingThis && !processingThis && (selected.error || needsTranscription) && <div className="meeting-workbench__notice meeting-workbench__notice--recovery" role="status">
            <div className="meeting-workbench__notice-copy">
              {needsTranscription ? <>
                <p>{awaitingImportedTranscription ? "音频已导入，可在本机转写。" : "录音已保存，尚有内容需要转写。"}</p>
                {!awaitingImportedTranscription && <p className="meeting-muted">可回听现有录音，或重试未完成部分。</p>}
              </> : <p>{canGenerateMinutes ? "本次纪要生成失败，录音和转写原文可以继续使用。" : "录音处理未完成。"}</p>}
            </div>
            {needsTranscription && <InlineButton type="button" disabled={busy !== null} onClick={() => void processMeeting(selected)}>
              {awaitingImportedTranscription ? "开始本地转写" : retryLocalTranscription ? "重试未完成部分" : "继续本地转写"}
            </InlineButton>}
            {!needsTranscription && canGenerateMinutes && <InlineButton type="button" disabled={busy !== null || hasTranscriptDraft} onClick={() => void regenerate()}>重试生成纪要</InlineButton>}
            {canGenerateMinutes && selected.error && onOpenModelSettings && <InlineButton type="button" onClick={onOpenModelSettings}>检查默认纪要模型</InlineButton>}
            {selected.error && <details><summary>错误详情</summary><p>{selected.error}</p></details>}
          </div>}
          {hasTranscriptDraft && tab === "minutes" && <div className="meeting-workbench__notice" role="status">原文校对尚未保存，请先保存校对并更新纪要。</div>}
          {selected.minutesStale && !processingThis && <div className="meeting-workbench__notice" role="status">当前纪要需要根据原文核对或更新。<InlineButton type="button" disabled={readOnly || hasTranscriptDraft || hasMinutesDraft || needsTranscription} onClick={() => void regenerate()}>更新纪要</InlineButton></div>}
                        {transcriptConflict && <div className="meeting-draft-notice" role="alert">
                <p>最新转写与原校对草稿有冲突。已保留原草稿，确认前不会覆盖已保存内容。
                  {!transcriptConflict.canKeep && " 部分段落已重新划分，请先复制原草稿，再选择使用最新转写并重新校对。"}</p>
                <div>
                  <InlineButton type="button" disabled={busy !== null} onClick={() => void copyShareText(transcriptConflict.original)
                    .then((copied) => onToast?.(copied ? "原校对草稿已复制" : "复制失败，请重试"))}>复制原校对草稿</InlineButton>
                  {transcriptConflict.canKeep && <InlineButton type="button" disabled={busy !== null || selectedJobActive !== false} onClick={() => {
                    meetingDrafts.acceptTranscript(selected);
                    applyRecord(selected);
                    setTab("transcript");
                  }}>保留我的校对并合并新段落</InlineButton>}
                  <InlineButton type="button" disabled={busy !== null || selectedJobActive !== false} onClick={() => {
                    meetingDrafts.discardTranscript(selected.id);
                    applyRecord(selected);
                    setTab("transcript");
                  }}>舍弃校对，使用最新转写</InlineButton>
                </div>
              </div>}
              {minutesConflict && <div className="meeting-draft-notice" role="alert">
                <p>纪要或转写已更新，原纪要草稿已保留。当前预览为最新已保存内容，请核对后选择。</p>
                <div>
                  <InlineButton type="button" disabled={busy !== null} onClick={() => void copyShareText(minutesConflict.original)
                    .then((copied) => onToast?.(copied ? "原纪要草稿已复制" : "复制失败，请重试"))}>复制原纪要草稿</InlineButton>
                  <InlineButton type="button" disabled={busy !== null || selectedJobActive !== false || hasTranscriptDraft} onClick={() => {
                    meetingDrafts.acceptMinutes(selected);
                    applyRecord(selected);
                    setEditingMinutes(true);
                    setTab("minutes");
                  }}>保留原草稿并编辑</InlineButton>
                  <InlineButton type="button" disabled={busy !== null || selectedJobActive !== false} onClick={() => {
                    meetingDrafts.discardMinutes(selected.id);
                    applyRecord(selected);
                  }}>舍弃草稿，使用最新纪要</InlineButton>
                </div>
              </div>}


          <div className="meeting-tab-region">
          <div className="meeting-tab-content" id={`${tabPrefix}-content`} role={recordingThis ? "log" : "tabpanel"} aria-label={recordingThis ? "实时转写" : undefined} aria-labelledby={recordingThis ? undefined : `${tabPrefix}-${tab}`} aria-live={recordingThis ? "polite" : undefined} aria-relevant="additions text"
            ref={recordingThis ? liveScrollRef : undefined}
            onWheel={recordingThis ? undefined : () => setFollowPlayback(false)}
            onTouchMove={recordingThis ? undefined : () => setFollowPlayback(false)}
            onPointerDown={event => { if (!recordingThis && event.target === event.currentTarget) setFollowPlayback(false); }}>
            {tab === "minutes" && !recordingThis ? selected.minutes || editingMinutes ? <div className="meeting-minutes">
              {editingMinutes ? <div className="meeting-minutes__editor"><Textarea embedded aria-label="编辑会议纪要" rows={18} value={draftMinutes} disabled={readOnly || !!minutesConflict} onChange={event => { setDraftMinutes(event.target.value); meetingDrafts.editMinutes(selected, event.target.value); setHasMinutesDraft(meetingDrafts.hasMinutes(selected.id)); }} />
                <p className="meeting-muted" role="status">{meetingDrafts.persistenceError() ? "草稿尚未保存，请重试保存。" : "草稿自动保存在此设备，保存后更新正式纪要。"}</p><div className="meeting-edit-actions"><MaiaButton variant="default" type="button" className="meeting-primary" disabled={readOnly || !!minutesConflict || !draftMinutes.trim()} onClick={() => void saveMinutes()}>保存纪要</MaiaButton><InlineButton type="button" onClick={() => setEditingMinutes(false)}>返回阅读（保留草稿）</InlineButton></div>
              </div> : <><Markdown complete markdownTheme="loose" config={{ onLinkClick: ({ href }) => { const match = /^#meeting-time-(\d+)$/.exec(href); if (match) { seekTo(Number(match[1]), false); return false; } } }}>{minutesMarkup}</Markdown>{hasMinutesDraft && <p className="meeting-muted">有尚未应用的纪要草稿。<InlineButton type="button" onClick={() => setEditingMinutes(true)}>继续编辑</InlineButton></p>}</>}
            </div> : <div className="meeting-workbench__empty"><h3>{processingThis ? "正在处理录音" : "尚未生成会议纪要"}</h3><p>{processingThis ? "原文和录音已保留，可以切换到转写原文查看。" : !canGenerateMinutes ? "有转写原文后即可生成会议纪要。" : minutesTarget ? `使用 ${minutesTarget.modelId}（${minutesTarget.recipient}）整理摘要、结论与待办。` : "会议纪要使用设置中的默认模型。生成前可确认接收方。"}</p>{!processingThis && canGenerateMinutes && <MaiaButton variant="default" type="button" className="meeting-primary" disabled={readOnly || hasTranscriptDraft} onClick={() => void regenerate()}>生成会议纪要</MaiaButton>}</div> : <div className="meeting-transcript" ref={recordingThis ? liveContentRef : undefined}>
              {editingTranscript && <div className="meeting-edit-actions"><span className="meeting-muted" role="status">{meetingDrafts.persistenceError() ? "草稿尚未保存" : "校对草稿已保存在此设备"}</span><MaiaButton variant="default" type="button" className="meeting-primary" disabled={readOnly || !!transcriptConflict} onClick={() => void saveTranscript()}>保存校对</MaiaButton><InlineButton type="button" onClick={() => setEditingTranscript(false)}>返回阅读（保留草稿）</InlineButton></div>}
              {!editingTranscript && hasTranscriptDraft && <p className="meeting-muted">有尚未应用的原文校对草稿。<InlineButton type="button" disabled={readOnly} onClick={() => setEditingTranscript(true)}>继续校对</InlineButton></p>}
              {transcriptRows.map((segment, index) => <MeetingTranscriptPassage key={segment.id} segment={segment} originalSpeaker={editingTranscript ? originalSpeakers.get(segment.id) : undefined} index={index} active={activeSegment === segment.id && !recordingThis} editing={editingTranscript} disabled={readOnly || !!transcriptConflict} recording={recorder.active} register={registerRow} onSeek={seekTo} onText={changeText} onSpeaker={changeSpeaker} onRenameSpeaker={renameSpeaker} />)}
              {!transcriptRows.length && <div className="meeting-workbench__empty"><h3>{query ? "没有匹配的原文" : recordingThis ? "正在聆听" : "尚无转写内容"}</h3><p>{recordingThis ? "开始说话后，文字会按短句出现在这里。" : "音频仍保存在本机，可以回听或重试转写。"}</p></div>}
              {recordingThis && !recorder.paused && <p className="meeting-transcript__pending" role="status">{recorder.transcription?.state === "recognizing" ? "正在识别最近一段语音…" : "等待下一段语音，文字按短句更新"}</p>}
            </div>}
          </div>
          {recordingThis && !followingLive && transcriptRows.length > 0 && (
            <InlineButton type="button" className="chatview__jump-latest" onClick={scrollToBottom} aria-label="回到最新" title="回到最新">
              <ArrowDown size={20} strokeWidth={1.75} aria-hidden="true" />
            </InlineButton>
          )}
          </div>
          </div>
          {!recordingThis && !followPlayback && playPosition >= 0 && tab === "transcript" && <InlineButton type="button" className="meeting-follow" onClick={() => setFollowPlayback(true)}><ArrowDown size={14} />跟随播放</InlineButton>}
          {!recorder.active && selected.recordedSamples > 0 && <MeetingAudioPlayer key={selected.id} control={playerControl} record={selected} request={seekRequest} onPosition={setPlayPosition} onToast={onToast} />}
      </section>}
    </div>
  </section>;
}
