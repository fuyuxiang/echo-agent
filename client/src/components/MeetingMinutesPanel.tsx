import { meetingSendWeixin } from "@/lib/assistant-client";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AudioLines,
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
  Sparkles,
  Trash2,
  PanelLeft,
  Check,
  X,
  RotateCcw,
  RefreshCw,
  Search,
  Pencil,
  ArrowDown,
} from "lucide-react";
import { copyShareText } from "@/lib/share";
import { filesystemPickFiles } from "@/lib/agent-client";
import { SIDEBAR_MENU_ITEMS } from "@/lib/sidebar-menu";
import { ManagementToolbar } from "./PageToolbar";
import { meetingDrafts, type MeetingDraftConflict } from "@/lib/meeting-drafts";
import {
  formatMeetingDuration,
  MAX_MEETING_RECORDING_SAMPLES,
  MEETING_SAMPLE_RATE,
  meetingCaptureSupport,
  meetingDelete,
  meetingExport,
  meetingGet,
  meetingImportAudio,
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
        <input ref={input} aria-label="录音名称" aria-invalid={!!error} value={value} disabled={readOnly || saving}
          onChange={event => { setValue(event.target.value); setError(null); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") { event.preventDefault(); void save(); }
            if (event.key === "Escape") { event.preventDefault(); cancel(); }
          }} />
        <button type="button" className="meeting-icon-button" aria-label="保存录音名称" title="保存" disabled={readOnly || saving || !value.trim()} onClick={() => void save()}>{saving ? <Loader2 size={16} className="meeting-spin" /> : <Check size={16} />}</button>
        <button type="button" className="meeting-icon-button" aria-label="取消重命名" title="取消" disabled={saving} onClick={cancel}><X size={16} /></button>
      </div>
      {error && <p className="meeting-title__error" role="alert">{error}</p>}
    </div> : <h2 aria-label={title}><button ref={trigger} type="button" className="meeting-title__trigger" aria-label="重命名录音" title="点击重命名" disabled={readOnly}
      onClick={() => { setValue(title); setError(null); setEditing(true); }}><span>{title}</span><Pencil size={18} aria-hidden="true" /></button></h2>}
  </div>;
}

export function MeetingMinutesPanel({
  onToast,
  onOpenModelSettings,
}: MeetingMinutesPanelProps) {
  const tabPrefix = useId().replace(/:/g, "");
  const [selected, setSelected] = useState<MeetingRecord | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [records, setRecords] = useState<MeetingRecord[]>([]);
  const listRefreshRef = useRef(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const [transcriptConflict, setTranscriptConflict] = useState<MeetingDraftConflict | undefined>();
  const [minutesConflict, setMinutesConflict] = useState<MeetingDraftConflict | undefined>();
  const [hasMinutesDraft, setHasMinutesDraft] = useState(false);
  const [hasTranscriptDraft, setHasTranscriptDraft] = useState(false);
  const [editingMinutes, setEditingMinutes] = useState(false);
  const [draftMinutes, setDraftMinutes] = useState("");
  const [title, setTitle] = useState(defaultMeetingTitle);
  const [tab, setTab] = useState<DetailTab>("minutes");
  const [busy, setBusy] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [, setDraftRevision] = useState(0);
  const [draftTranscript, setDraftTranscript] = useState<TranscriptSegment[]>([]);
  const [recorder, setRecorder] = useState(meetingRecorder.current());
  const [activeJobs, setActiveJobs] = useState<Record<string, boolean | undefined>>({});
  const [recordingSource, setRecordingSource] = useState<RecordingSource>(() => { try { const stored = localStorage.getItem("echo.meeting.recording-source"); if (stored === "system" || stored === "both") return stored; } catch { /* use microphone */ } return "microphone"; });
  const [captureSupport, setCaptureSupport] = useState<CaptureSupport | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const importInFlight = useRef(false);
  const [minutesTarget, setMinutesTarget] = useState<MeetingMinutesTarget | null>();
  const [targetCheck, setTargetCheck] = useState(0);
  const [autoMinutes, setAutoMinutes] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(true);
  const [listQuery, setListQuery] = useState("");
  const [query, setQuery] = useState("");
  const [editingTranscript, setEditingTranscript] = useState(false);
  const [seekRequest, setSeekRequest] = useState<MeetingSeek>();
  const playerControl = useRef<MeetingPlayerHandle | null>(null);
  const seekSequence = useRef(0);
  const [playPosition, setPlayPosition] = useState(-1);
  const [follow, setFollow] = useState(true);
  const [menu, setMenu] = useState<"export" | null>(null);
  const [sendingRecording, setSendingRecording] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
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
  }, [showCreate, targetCheck]);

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

  const refreshList = useCallback(async (preferId?: string | null, expectedSelectedId?: string | null) => {
    const request = ++listRefreshRef.current;
    const recorderAtRequest = meetingRecorder.current();
    try {
      const next = await meetingList();
      if (request !== listRefreshRef.current) return;
      setRecords(next);
      setLoadError(null);

      const cachedId = recorderAtRequest.meeting?.id;
      if (!recorderAtRequest.active && cachedId && cachedId !== preferId && !next.some(item => item.id === cachedId)) {
        meetingRecorder.clearDeletedMeeting(cachedId);
      }

      const currentId = selectedIdRef.current;
      const ownsSelection = expectedSelectedId === undefined || currentId === expectedSelectedId;
      if (currentId && !ownsSelection) return;
      const requested = ownsSelection ? preferId : null;
      const target = requested === null ? next[0]?.id : requested ?? currentId;
      const listedRecord = next.find(item => item.id === target);
      const { active, meeting } = meetingRecorder.current();
      const liveRecord = requested === undefined && active && meeting?.id === currentId ? meeting : null;
      // Passive refreshes select from the list or the active recording.
      const record = listedRecord ?? (requested ? await meetingGet(requested) : liveRecord ?? next[0]);
      if (request !== listRefreshRef.current || selectedIdRef.current !== currentId) return;

      const recordId = record?.id ?? null;
      if (recordId !== currentId) resetRecordInteraction();
      selectedIdRef.current = recordId;
      setSelectedId(recordId);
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
    }
  }, [applyRecord, refreshJobState, resetRecordInteraction]);

  useEffect(() => {
    void refreshList();
  // Initial native hydration only. Selection changes are loaded explicitly.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => meetingRecorder.subscribe((snapshot) => {
    setRecorder(snapshot);
    if (snapshot.meeting) {
      // Level and PCM progress belong to the recorder; browsing or editing
      // another meeting must retain its selection and unsaved draft.
      if (!selectedIdRef.current || selectedIdRef.current === snapshot.meeting.id) {
        selectedIdRef.current = snapshot.meeting.id;
        setSelectedId(snapshot.meeting.id);
        applyRecord(snapshot.meeting);
        if (!snapshot.active && snapshot.meeting.minutes && !tabTouched.current) setTab("minutes");
      }
      void refreshJobState(snapshot.meeting);
      setRecords((current) => {
        const without = current.filter((item) => item.id !== snapshot.meeting!.id);
        return [snapshot.meeting!, ...without];
      });
    }
  }), [applyRecord, refreshJobState]);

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

  const chooseRecord = async (record: MeetingRecord) => {
    setShowCreate(false);
    resetRecordInteraction();
    selectedIdRef.current = record.id;
    setSelectedId(record.id);
    applyRecord(record);
    void refreshJobState(record);
    setTab(record.minutes ? "minutes" : "transcript");
  };

  const applyUpdatedRecord = (record: MeetingRecord) => {
    setRecords(current => current.map(item => item.id === record.id ? record : item));
    if (selectedIdRef.current === record.id) applyRecord(record);
  };

  const importAudio = async () => {
    if (importInFlight.current || busy || meetingRecorder.current().active) return;
    importInFlight.current = true;
    setImporting(true);
    setImportError(null);
    const previousSelection = selectedIdRef.current;
    try {
      const [path] = await filesystemPickFiles({
        title: "选择要导入的音频",
        extensions: ["wav", "mp3", "m4a", "aac", "flac", "ogg"],
        multiple: false,
        maxFiles: 1,
      });
      if (!path) return;
      const name = path.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "");
      const record = await meetingImportAudio(path, name || defaultMeetingTitle());
      if (selectedIdRef.current === previousSelection) {
        await chooseRecord(record);
      }
      await refreshList();
    } catch (error) {
      setImportError(errorText(error));
      await refreshList();
    } finally {
      importInFlight.current = false;
      setImporting(false);
    }
  };

  const retryTranscription = async () => {
    setBusy("retry-transcription");
    try {
      await meetingRecorder.retryTranscription();
    } catch (error) {
      onToast?.(`重试转写失败：${errorText(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const startRecording = async () => {
    if (importInFlight.current) return;
    setBusy("start");
    setCaptureError(null);
    try {
      const record = autoMinutes && minutesTarget
        ? await meetingRecorder.start(title, recordingSource, minutesTarget)
        : await meetingRecorder.start(title, recordingSource);
      await refreshList(record.id);
      setTab("transcript"); setShowCreate(false); setFollow(true); tabTouched.current = false;
      try { localStorage.setItem("echo.meeting.recording-source", recordingSource); } catch { /* recording remains usable in private storage */ }
    } catch (error) {
      await refreshList(null);
      setCaptureError(errorText(error));
      onToast?.(`开始录音失败：${errorText(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const stopRecording = async () => {
    setBusy("stop");
    try {
      const record = await meetingRecorder.stop();
      await refreshList(record.id);
      setTitle(defaultMeetingTitle());
    } catch (error) {
      if (!meetingRecorder.current().meeting) await refreshList(null);
      onToast?.(`结束录音失败：${errorText(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const togglePause = async () => {
    setBusy("pause");
    try {
      await meetingRecorder.setPaused(!recorder.paused);
    } catch (error) {
      onToast?.(`切换录音状态失败：${errorText(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const processMeeting = async (record: MeetingRecord) => {
    setBusy(`process:${record.id}`);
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
      setBusy(null);
    }
  };

  const regenerate = async () => {
    if (!selected) return;
    if (hasTranscriptDraft) {
      onToast?.("请先保存转写校对，再生成会议纪要");
      return;
    }
    setBusy("regenerate");
    try {
      const target = await meetingMinutesTarget();
      setMinutesTarget(target);
      if (selectedIdRef.current !== selected.id) return;
      const replacement = selected.minutes ? "生成后可通过“恢复上次纪要”恢复当前纪要。\n" : "";
      if (!window.confirm(`将「${selected.title}」的标题和转写原文发送给 ${target.modelId}（${target.recipient}）生成纪要。\n${replacement}继续生成？`)) return;
      const record = await meetingRegenerateMinutes(selected.id, target);
      await refreshList(record.id, record.id);
      if (selectedIdRef.current === record.id) setTab("minutes");
    } catch (error) {
      await refreshList(selected.id, selected.id);
      onToast?.(`重新生成失败：${errorText(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const saveTranscript = async () => {
    if (!selected || transcriptConflict || busy || activeJobs[selected.id] !== false) return;
    const submitted = draftTranscript;
    const renames = meetingDrafts.transcript(selected).speakerRenames;
    setBusy("save-transcript");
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
      setBusy(null);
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
    setBusy("save-minutes");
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
      setBusy(null);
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
    if (!window.confirm(`确定删除《${selected.title}》及其本地录音吗？文件会移入系统回收站。`)) return;
    try {
      await meetingDelete(selected.id);
      meetingRecorder.clearDeletedMeeting(selected.id);
      meetingDrafts.remove(selected.id);
      setRecords(current => current.filter(record => record.id !== selected.id));
      if (selectedIdRef.current === selected.id) {
        selectedIdRef.current = null;
        setSelectedId(null);
        setSelected(null);
        resetRecordInteraction();
      }
      await refreshList(undefined, null);
    } catch (error) {
      onToast?.(`删除失败：${errorText(error)}`);
    }
  };

  const recordingThis = recorder.active && recorder.meeting?.id === selected?.id;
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
    setTab("transcript"); setQuery(""); setPlayPosition(time); setFollow(true);
    const request = { time, autoplay, sequence: ++seekSequence.current };
    playerControl.current?.seek(request);
    setSeekRequest(request);
    tabTouched.current = true;
  }, []);
  const activeSegment = selected?.transcript.find(segment => playPosition >= segment.start && playPosition < segment.end)?.id;
  useEffect(() => {
    if (!follow || editingTranscript || tab !== "transcript") return;
    const target = recordingThis ? selected?.transcript[selected.transcript.length - 1]?.id : activeSegment;
    if (target !== undefined) rowRefs.current.get(target)?.scrollIntoView?.({ block: "nearest" });
  }, [follow, editingTranscript, tab, recordingThis, selected?.transcript, activeSegment]);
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
  const beginCreate = () => { setAutoMinutes(false); setShowCreate(true); setMenu(null); setCaptureError(null); };
  const switchTab = (next: DetailTab) => { setTab(next); setMenu(null); tabTouched.current = true; };
  const exportedDraft = tab === "minutes" ? hasMinutesDraft : hasTranscriptDraft;
  const libraryToggleLabel = libraryOpen ? "收起录音列表" : "展开录音列表";
  const libraryId = `${tabPrefix}-library`;

  return <section className="meeting-workbench" aria-label={SIDEBAR_MENU_ITEMS.meetings.label}>
    <ManagementToolbar title={SIDEBAR_MENU_ITEMS.meetings.label}>
      <div className="meeting-workbench__actions">
        {recorder.active && !recordingThis && <button type="button" onClick={() => recorder.meeting && void chooseRecord(recorder.meeting)}>返回正在录音</button>}
        <button type="button" onClick={() => void importAudio()} disabled={recorder.active || busy !== null || importing}>
          {importing ? "正在导入…" : "导入音频"}
        </button>
        <button type="button" className="meeting-primary" onClick={beginCreate} disabled={recorder.active || busy === "start" || importing}>新建录音</button>
      </div>
    </ManagementToolbar>
    <div className="meeting-workbench__body">
      <aside className={`meeting-library${libraryOpen ? "" : " meeting-library--collapsed"}`} aria-label="录音列表">
        <div className="meeting-library__header">
          <button
            type="button"
            className="meeting-icon-button meeting-library__toggle"
            aria-label={libraryToggleLabel}
            title={libraryToggleLabel}
            aria-expanded={libraryOpen}
            aria-controls={libraryId}
            onClick={() => setLibraryOpen(open => !open)}
          >
            <PanelLeft size={18} aria-hidden="true" />
          </button>
          {libraryOpen && <h2 className="meeting-library__heading">录音列表({records.length})</h2>}
        </div>
        <div className="meeting-library__contents" id={libraryId} aria-hidden={!libraryOpen || undefined}>
          <label className="meeting-search"><Search size={15} /><input aria-label="搜索录音" placeholder="搜索录音名称" value={listQuery} onChange={event => setListQuery(event.target.value)} /></label>
          <div className="meeting-library__items">
            {records.filter(record => record.title.toLocaleLowerCase().includes(listQuery.toLocaleLowerCase())).map(record => <button type="button" key={record.id} className={`meeting-library__item${selected?.id === record.id && !showCreate ? " is-selected" : ""}`} aria-current={selected?.id === record.id && !showCreate ? "true" : undefined} onClick={() => void chooseRecord(record)}>
              <strong>{record.title}</strong><span>{formatMeetingDuration(record.durationSeconds)} · {recorder.processingIds?.includes(record.id) ? "处理中" : meetingStatusLabel(record)}</span><small>{new Date(record.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</small>
            </button>)}
            {!records.length && <div className="meeting-library__empty">
              <div className="meeting-library__empty-icon" aria-hidden="true"><AudioLines size={18} /></div>
              <strong>暂无录音</strong>
              <p className="meeting-muted">录音会自动保存在这里</p>
            </div>}
            {!!records.length && !records.some(record => record.title.toLocaleLowerCase().includes(listQuery.toLocaleLowerCase())) && <p className="meeting-muted">没有找到匹配的录音</p>}
          </div>
        </div>
      </aside>
      <section className="meeting-workbench__detail" aria-label="当前录音">
        {importing && <div className="meeting-workbench__notice" role="status">正在将音频导入本机。</div>}
        {importError && <div className="meeting-workbench__notice meeting-error-text" role="alert">
          <span>导入音频失败：{importError}</span>
          <button type="button" onClick={() => void importAudio()} disabled={recorder.active || busy !== null || importing}>
            重新选择音频
          </button>
        </div>}
        {loadError && <div className="meeting-workbench__notice" role="alert">录音列表读取失败：{loadError}<button type="button" onClick={() => void refreshList()}>重试</button></div>}
        {meetingDrafts.persistenceError() && <div className="meeting-error" role="alert">
          {meetingDrafts.persistenceError()}
          <button type="button" onClick={() => {
            try { meetingDrafts.ensureDurable();  }
            catch (error) { onToast?.(String(error).replace(/^Error:\s*/, "")); }
            if (selected) applyRecord(selected);
            setDraftRevision(value => value + 1);
          }}>重试保存草稿</button>
          {meetingDrafts.recoveryBytes() !== null && <details>
            <summary>恢复原始草稿数据</summary>
            <p>可复制原始数据自行恢复；重新开始前会保留本地恢复副本。</p>
            <textarea readOnly aria-label="原始会议草稿数据" value={meetingDrafts.recoveryBytes() ?? ""} />
            <button type="button" onClick={() => {
              if (!window.confirm("已确认保留原始数据后，重新开始会议草稿？本地将保留恢复副本。")) return;
              try { meetingDrafts.resetUnreadable(); if (selected) applyRecord(selected); setDraftRevision(value => value + 1); }
              catch (error) { onToast?.(`无法重新开始：${String(error)}`); }
            }}>保留恢复副本并重新开始</button>
          </details>}
        </div>}
        {(showCreate || !selected) && !recorder.active ? <div className="meeting-start">
          <div className="meeting-start__form">
            <header className="meeting-start__header">
              <h2>新建录音</h2>
              <p className="meeting-muted">录下会议讨论或个人口述，结束后可查看文字记录。</p>
            </header>
            <div className="meeting-start__sources" role="group" aria-label="录音来源">
              <h3>录音来源</h3>
              <div className="meeting-start__choices">
                {([
                  { id: "microphone" as const, label: "麦克风", detail: "面对面会议、个人口述", Icon: Mic },
                  { id: "system" as const, label: "电脑声音", detail: "电脑播放的声音", Icon: MonitorPlay },
                  { id: "both" as const, label: "两者都录", detail: "线上会议，记录双方", Icon: Headphones },
                ]).map(({ id, label, detail, Icon }) => <button
                  type="button"
                  key={id}
                  className="meeting-start__source"
                  aria-pressed={recordingSource === id}
                  disabled={busy === "start" || id !== "microphone" && !captureSupport?.systemAudio}
                  onClick={() => { setRecordingSource(id); setCaptureError(null); }}
                >
                  <Icon size={18} aria-hidden="true" />
                  <span><strong>{label}</strong><small>{detail}</small></span>
                </button>)}
              </div>
              <p className="meeting-muted">{recordingSource === "both" ? "建议佩戴耳机，避免声音重复收录。" : recordingSource === "system" ? "录制当前默认播放设备的声音。" : "使用当前默认麦克风。"}{captureSupport?.detail && ` ${captureSupport.detail}。`}</p>
            </div>
            <div className="meeting-start__minutes">
              {minutesTarget ? <>
                <input id={`${tabPrefix}-auto-minutes`} type="checkbox" checked={autoMinutes} disabled={busy === "start"} onChange={event => setAutoMinutes(event.target.checked)} />
                <label htmlFor={`${tabPrefix}-auto-minutes`}>结束后生成纪要</label>
              </> : minutesTarget === undefined ? <p className="meeting-muted" role="status">正在检查可用的纪要模型。可以先开始本地录音。</p> : <div>
                <p className="meeting-muted">当前可录音并在本机转写。需要纪要时可在详情页生成。</p>
                <div className="meeting-start__minutes-actions">
                  <button type="button" onClick={() => setTargetCheck(value => value + 1)}>重新检查纪要模型</button>
                  {onOpenModelSettings && <button type="button" onClick={onOpenModelSettings}>模型设置</button>}
                </div>
              </div>}
            </div>
            {captureError && <p className="meeting-error-text" role="alert">录音未开始：{captureError}</p>}
            <div className="meeting-start__actions">
              <button type="button" className="meeting-primary" disabled={importing || busy === "start" || recordingSource !== "microphone" && !captureSupport?.systemAudio} onClick={() => void startRecording()}>
                {busy === "start" ? <Loader2 size={16} className="meeting-spin" /> : <Mic size={16} />}开始录音
              </button>
              {selected && <button type="button" disabled={busy === "start"} onClick={() => setShowCreate(false)}>返回录音</button>}
            </div>
          </div>
        </div> : selected && <>
          <div className="meeting-workbench__detail-body">
          <header className="meeting-workbench__record-header">
            <div className="meeting-workbench__record-info">
              <MeetingRecordTitle key={selected.id} title={selected.title} readOnly={readOnly} onRename={async title => {
                try {
                  const record = await meetingUpdate(selected.id, { title });
                  applyUpdatedRecord(record);
                  void refreshList(record.id, record.id);
                } catch (error) { onToast?.(errorText(error)); throw error; }
              }} />
              <p className="meeting-muted meeting-workbench__record-meta"><span>{new Date(selected.createdAt).toLocaleString("zh-CN")} · {recordingThis ? SOURCE_LABELS[recorder.source ?? "microphone"] : formatMeetingDuration(selected.durationSeconds)}</span>{!recordingThis && <span className={`meeting-status${["failed", "partial"].includes(selected.status) ? " meeting-status--error" : selected.minutes ? " meeting-status--success" : ""}`}>{meetingStatusLabel(selected)}</span>}</p>
            </div>
            {recordingThis ? <span className="meeting-live-status" role="status">{recorder.pendingSave ? "等待保存" : recorder.paused ? "已暂停" : "录音中"} · {recorder.transcription?.state === "unavailable" ? "转写等待恢复" : recorder.transcription?.state === "recognizing" ? "正在识别短句" : "实时转写"}</span> : <div className="meeting-workbench__record-actions">
              <button type="button" onClick={() => void (tab === "minutes" ? copyMinutes() : copyShareText((editingTranscript ? draftTranscript : selected.transcript).map(segment => `${segment.speaker}: ${segment.text}`).join("\n")).then(ok => onToast?.(ok ? "原文已复制" : "复制失败，请重试")))} disabled={tab === "minutes" && !selected.minutes}><Copy size={18} />复制</button>
              <button type="button" aria-expanded={menu === "export"} onClick={() => setMenu(value => value === "export" ? null : "export")}><Download size={18} />{exportedDraft ? "保存并导出" : "导出"}</button>
              <button type="button" className="meeting-delete" aria-label="删除录音" disabled={readOnly} onClick={() => void removeMeeting()}><Trash2 size={18} />删除</button>
              {!selected.minutes && (tab === "transcript" || !canGenerateMinutes) && <button type="button" className="meeting-workbench__generate" disabled={readOnly || hasTranscriptDraft || !canGenerateMinutes} onClick={() => void regenerate()}>生成会议纪要</button>}
            </div>}
          </header>
          {menu === "export" && <div className="meeting-workbench__menu" aria-label="导出选项">
            {selected.minutes && <>{(["minutes_docx", "minutes_pdf", "minutes"] as const).map((kind, index) => <button key={kind} type="button" disabled={readOnly || hasTranscriptDraft || !!minutesConflict} onClick={() => void doExport(kind)}>{["Word", "PDF", "Markdown"][index]}</button>)}</>}
            <button type="button" disabled={readOnly || !selected.transcript.length || !!transcriptConflict} onClick={() => void doExport("transcript")}>原文 TXT</button><button type="button" disabled={readOnly || !selected.transcript.length || !!transcriptConflict} onClick={() => void doExport("srt")}>字幕 SRT</button><button type="button" disabled={!selected.recordedSamples} onClick={() => void doExport("audio")}>音频</button>
            <button type="button" disabled={!selected.recordedSamples || readOnly || sendingRecording} onClick={() => {
              setSendingRecording(true);
              void meetingSendWeixin(selected.id).then(parts => {
                setMenu(null);
                onToast?.(parts > 1 ? `录音已拆成 ${parts} 段并加入微信发送队列` : "录音已加入微信发送队列");
              }, error => onToast?.(errorText(error))).finally(() => setSendingRecording(false));
            }}>{sendingRecording ? "正在准备发送…" : "录音发到微信"}</button>
            {hasTranscriptDraft && <span className="meeting-muted">原文尚有校对草稿，请保存原文并更新纪要后再导出纪要。</span>}
          </div>}
          {!recordingThis && <nav className="meeting-tabs" aria-label="会议内容">
            <div role="tablist" aria-label="会议内容" onKeyDown={event => { if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return; event.preventDefault(); const next = event.key === "Home" ? "minutes" : event.key === "End" ? "transcript" : tab === "minutes" ? "transcript" : "minutes"; switchTab(next); event.currentTarget.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus(); }}><button type="button" role="tab" data-tab="minutes" id={`${tabPrefix}-minutes`} aria-controls={`${tabPrefix}-content`} aria-selected={tab === "minutes"} className={tab === "minutes" ? "is-active" : ""} onClick={() => switchTab("minutes")}>会议纪要</button><button type="button" role="tab" data-tab="transcript" id={`${tabPrefix}-transcript`} aria-controls={`${tabPrefix}-content`} aria-selected={tab === "transcript"} className={tab === "transcript" ? "is-active" : ""} onClick={() => switchTab("transcript")}>转写原文</button></div>
            {tab === "minutes" && (selected.minutes || selected.previousMinutes) && <div className="meeting-tabs__actions">
              {selected.minutes && <button type="button" disabled={readOnly || hasTranscriptDraft || needsTranscription || !selected.transcript.length} onClick={() => void regenerate()}><RefreshCw size={18} />重新生成纪要</button>}
              {selected.previousMinutes && <button type="button" disabled={readOnly || hasMinutesDraft} onClick={() => void meetingRestoreMinutes(selected.id).then(applyUpdatedRecord).catch(error => onToast?.(errorText(error)))}><RotateCcw size={18} />恢复上次纪要</button>}
              {selected.minutes && <button type="button" disabled={readOnly || hasTranscriptDraft || !!minutesConflict} onClick={() => setEditingMinutes(true)}><Pencil size={18} />编辑纪要</button>}
            </div>}
          </nav>}
          {!recordingThis && tab === "transcript" && <div className="meeting-transcript-toolbar">
            <label className="meeting-search"><Search size={14} /><input aria-label="查找原文" placeholder="查找转写原文" value={query} onChange={event => setQuery(event.target.value)} /></label>
            <button type="button" disabled={readOnly || !!transcriptConflict || !selected.transcript.length} onClick={() => setEditingTranscript(true)}><Pencil size={18} />校对原文</button>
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
                    {!recorder.active && <button type="button" aria-label={`回听 ${label}`} onClick={() => seekTo(Math.max(0, start - 1), true)}>回听</button>}
                  </li>;
                })}
              </ul>
              {recorder.active && <p>结束当前录音后可回听。</p>}
            </details>
          </div>}
          {recordingThis && recorder.transcription?.state === "unavailable" && <div className="meeting-workbench__notice" role="status">
            <span>本地短句转写暂不可用，录音继续保存在本机。</span>
            <button type="button" disabled={busy!==null||recorder.pendingSave} onClick={()=>void retryTranscription()}>{busy==='retry-transcription'?'正在重试…':'重试转写'}</button>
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
            {needsTranscription && <button type="button" disabled={busy !== null || importing} onClick={() => void processMeeting(selected)}>
              {awaitingImportedTranscription ? "开始本地转写" : retryLocalTranscription ? "重试未完成部分" : "继续本地转写"}
            </button>}
            {!needsTranscription && canGenerateMinutes && <button type="button" disabled={busy !== null || importing || hasTranscriptDraft} onClick={() => void regenerate()}>重试生成纪要</button>}
            {canGenerateMinutes && selected.error && onOpenModelSettings && <button type="button" onClick={onOpenModelSettings}>检查默认纪要模型</button>}
            {selected.error && <details><summary>错误详情</summary><p>{selected.error}</p></details>}
          </div>}
          {hasTranscriptDraft && tab === "minutes" && <div className="meeting-workbench__notice" role="status">原文校对尚未保存，请先保存校对并更新纪要。</div>}
          {selected.minutesStale && !processingThis && <div className="meeting-workbench__notice" role="status">当前纪要需要根据原文核对或更新。<button type="button" disabled={readOnly || hasTranscriptDraft || hasMinutesDraft || needsTranscription} onClick={() => void regenerate()}>更新纪要</button></div>}
                        {transcriptConflict && <div className="meeting-draft-notice" role="alert">
                <p>最新转写与原校对草稿有冲突。已保留原草稿，确认前不会覆盖已保存内容。
                  {!transcriptConflict.canKeep && " 部分段落已重新划分，请先复制原草稿，再选择使用最新转写并重新校对。"}</p>
                <div>
                  <button type="button" disabled={busy !== null} onClick={() => void copyShareText(transcriptConflict.original)
                    .then((copied) => onToast?.(copied ? "原校对草稿已复制" : "复制失败，请重试"))}>复制原校对草稿</button>
                  {transcriptConflict.canKeep && <button type="button" disabled={busy !== null || selectedJobActive !== false} onClick={() => {
                    meetingDrafts.acceptTranscript(selected);
                    applyRecord(selected);
                    setTab("transcript");
                  }}>保留我的校对并合并新段落</button>}
                  <button type="button" disabled={busy !== null || selectedJobActive !== false} onClick={() => {
                    meetingDrafts.discardTranscript(selected.id);
                    applyRecord(selected);
                    setTab("transcript");
                  }}>舍弃校对，使用最新转写</button>
                </div>
              </div>}
              {minutesConflict && <div className="meeting-draft-notice" role="alert">
                <p>纪要或转写已更新，原纪要草稿已保留。当前预览为最新已保存内容，请核对后选择。</p>
                <div>
                  <button type="button" disabled={busy !== null} onClick={() => void copyShareText(minutesConflict.original)
                    .then((copied) => onToast?.(copied ? "原纪要草稿已复制" : "复制失败，请重试"))}>复制原纪要草稿</button>
                  <button type="button" disabled={busy !== null || selectedJobActive !== false || hasTranscriptDraft} onClick={() => {
                    meetingDrafts.acceptMinutes(selected);
                    applyRecord(selected);
                    setEditingMinutes(true);
                    setTab("minutes");
                  }}>保留原草稿并编辑</button>
                  <button type="button" disabled={busy !== null || selectedJobActive !== false} onClick={() => {
                    meetingDrafts.discardMinutes(selected.id);
                    applyRecord(selected);
                  }}>舍弃草稿，使用最新纪要</button>
                </div>
              </div>}


          <div className="meeting-tab-content" id={`${tabPrefix}-content`} role={recordingThis ? "log" : "tabpanel"} aria-labelledby={recordingThis ? undefined : `${tabPrefix}-${tab}`} aria-live={recordingThis ? "polite" : undefined} aria-relevant="additions text" ref={contentRef} onWheel={() => setFollow(false)} onTouchMove={() => setFollow(false)} onPointerDown={event => { if (event.target === event.currentTarget) setFollow(false); }}>
            {tab === "minutes" && !recordingThis ? selected.minutes || editingMinutes ? <div className="meeting-minutes">
              {editingMinutes ? <div className="meeting-minutes__editor"><textarea aria-label="编辑会议纪要" rows={18} value={draftMinutes} disabled={readOnly || !!minutesConflict} onChange={event => { setDraftMinutes(event.target.value); meetingDrafts.editMinutes(selected, event.target.value); setHasMinutesDraft(meetingDrafts.hasMinutes(selected.id)); }} />
                <p className="meeting-muted" role="status">{meetingDrafts.persistenceError() ? "草稿尚未保存，请重试保存。" : "草稿自动保存在此设备，保存后更新正式纪要。"}</p><div className="meeting-edit-actions"><button type="button" className="meeting-primary" disabled={readOnly || !!minutesConflict || !draftMinutes.trim()} onClick={() => void saveMinutes()}>保存纪要</button><button type="button" onClick={() => setEditingMinutes(false)}>返回阅读（保留草稿）</button></div>
              </div> : <><Markdown complete markdownTheme="loose" config={{ onLinkClick: ({ href }) => { const match = /^#meeting-time-(\d+)$/.exec(href); if (match) { seekTo(Number(match[1]), false); return false; } } }}>{minutesMarkup}</Markdown>{hasMinutesDraft && <p className="meeting-muted">有尚未应用的纪要草稿。<button type="button" onClick={() => setEditingMinutes(true)}>继续编辑</button></p>}</>}
            </div> : <div className="meeting-workbench__empty"><Sparkles size={28} /><h3>{processingThis ? "正在处理录音" : "尚未生成会议纪要"}</h3><p>{processingThis ? "原文和录音已保留，可以切换到转写原文查看。" : !canGenerateMinutes ? "有转写原文后即可生成会议纪要。" : minutesTarget ? `使用 ${minutesTarget.modelId}（${minutesTarget.recipient}）整理摘要、结论与待办。` : "会议纪要使用设置中的默认模型。生成前可确认接收方。"}</p>{!processingThis && canGenerateMinutes && <button type="button" className="meeting-primary" disabled={readOnly || hasTranscriptDraft} onClick={() => void regenerate()}>生成会议纪要</button>}</div> : <div className="meeting-transcript">
              {editingTranscript && <div className="meeting-edit-actions"><span className="meeting-muted" role="status">{meetingDrafts.persistenceError() ? "草稿尚未保存" : "校对草稿已保存在此设备"}</span><button type="button" className="meeting-primary" disabled={readOnly || !!transcriptConflict} onClick={() => void saveTranscript()}>保存校对</button><button type="button" onClick={() => setEditingTranscript(false)}>返回阅读（保留草稿）</button></div>}
              {!editingTranscript && hasTranscriptDraft && <p className="meeting-muted">有尚未应用的原文校对草稿。<button type="button" disabled={readOnly} onClick={() => setEditingTranscript(true)}>继续校对</button></p>}
              {transcriptRows.map((segment, index) => <MeetingTranscriptPassage key={segment.id} segment={segment} originalSpeaker={editingTranscript ? originalSpeakers.get(segment.id) : undefined} index={index} active={activeSegment === segment.id && !recordingThis} editing={editingTranscript} disabled={readOnly || !!transcriptConflict} recording={recorder.active} register={registerRow} onSeek={seekTo} onText={changeText} onSpeaker={changeSpeaker} onRenameSpeaker={renameSpeaker} />)}
              {!transcriptRows.length && <div className="meeting-workbench__empty"><FileText size={28} /><h3>{query ? "没有匹配的原文" : recordingThis ? "正在聆听" : "尚无转写内容"}</h3><p>{recordingThis ? "开始说话后，文字会按短句出现在这里。" : "音频仍保存在本机，可以回听或重试转写。"}</p></div>}
              {recordingThis && !recorder.paused && <p className="meeting-transcript__pending" role="status">{recorder.transcription?.state === "recognizing" ? "正在识别最近一段语音…" : "等待下一段语音，文字按短句更新"}</p>}
            </div>}
          </div>
          </div>
          {!follow && (recordingThis || playPosition >= 0 && tab === "transcript") && <button type="button" className="meeting-follow" onClick={() => setFollow(true)}><ArrowDown size={14} />{recordingThis ? "回到最新" : "跟随播放"}</button>}
          {recordingThis && <footer className="meeting-recording-controls" aria-label="录音控制">
            <div><strong>{formatMeetingDuration(recorder.meeting?.durationSeconds ?? 0)}</strong><meter aria-label="输入电平" min="0" max="1" value={recorder.level} /><span className="meeting-muted">{recorder.pendingSave ? "等待保存" : recorder.error ? "保存需要处理" : recorder.meeting?.recordedSamples ? "音频持续保存在本机" : "正在收音"}</span></div>
            <div>{!recorder.pendingSave && <button type="button" disabled={busy !== null || Boolean(recorder.error) && recorder.source !== "microphone"} onClick={() => void togglePause()}>{recorder.paused ? <Play size={15} /> : <Pause size={15} />}{recorder.paused ? "继续录音" : "暂停录音"}</button>}<button type="button" className="meeting-primary" disabled={busy !== null} onClick={() => void stopRecording()}>{busy === "stop" ? <Loader2 size={15} className="meeting-spin" /> : <CircleStop size={15} />}{recorder.pendingSave ? "重试保存" : "结束录音"}</button></div>
          </footer>}
          {!recorder.active && selected.recordedSamples > 0 && <MeetingAudioPlayer key={selected.id} control={playerControl} record={selected} request={seekRequest} onPosition={setPlayPosition} onToast={onToast} />}
        </>}
      </section>
    </div>
  </section>;
}
