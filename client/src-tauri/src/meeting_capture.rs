//! Native system-output capture for meeting recordings. Microphone-only
//! recording keeps the WebView path (and its echo cancellation); system and
//! combined recording use the platform's Core Audio/WASAPI loopback stream.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CaptureSource {
    System,
    Microphone,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaptureIssue {
    pub(crate) source: CaptureSource,
    pub(crate) start_sample: u64,
    pub(crate) end_sample: u64,
    pub(crate) occurrences: u32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStatus {
    meeting_id: String,
    active: bool,
    paused: bool,
    level: f32,
    recorded_samples: u64,
    error: Option<String>,
    pending_save: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSupport {
    system_audio: bool,
    detail: Option<&'static str>,
}

#[tauri::command]
pub fn meeting_capture_support(app: tauri::AppHandle) -> CaptureSupport {
    crate::meeting_minutes::preload_speech(&app);
    capture_support()
}

fn capture_support() -> CaptureSupport {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        #[cfg(target_os = "macos")]
        let supported = std::process::Command::new("/usr/bin/sw_vers")
            .arg("-productVersion")
            .output()
            .ok()
            .and_then(|output| String::from_utf8(output.stdout).ok())
            .and_then(|version| {
                let mut parts = version.trim().split('.');
                Some((
                    parts.next()?.parse::<u32>().ok()?,
                    parts.next()?.parse::<u32>().ok()?,
                ))
            })
            .is_some_and(|(major, minor)| major > 14 || major == 14 && minor >= 6);
        #[cfg(target_os = "windows")]
        let supported = true;
        CaptureSupport {
            system_audio: supported,
            detail: if cfg!(target_os = "macos") {
                Some(if supported {
                    "首次使用需允许系统音频录制"
                } else {
                    "系统声音采集需要 macOS 14.6 或更高版本"
                })
            } else {
                Some("录制当前默认播放设备的声音")
            },
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        CaptureSupport {
            system_audio: false,
            detail: Some("当前平台暂不支持系统声音采集"),
        }
    }
}

#[tauri::command]
pub async fn meeting_capture_start(
    meeting_id: String,
    mode: String,
) -> Result<CaptureStatus, String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        if !capture_support().system_audio {
            return Err("当前系统版本不支持系统声音采集".into());
        }
        tokio::task::spawn_blocking(move || native::start(meeting_id, mode))
            .await
            .map_err(|error| format!("启动录音任务失败：{error}"))?
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (meeting_id, mode);
        Err("当前平台暂不支持系统声音采集".into())
    }
}

#[tauri::command]
pub fn meeting_capture_status() -> Option<CaptureStatus> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        native::status()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

#[tauri::command]
pub async fn meeting_capture_pause(
    meeting_id: String,
    paused: bool,
) -> Result<crate::meeting_minutes::MeetingRecord, String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        tokio::task::spawn_blocking(move || native::pause(&meeting_id, paused))
            .await
            .map_err(|error| format!("切换录音状态失败：{error}"))?
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (meeting_id, paused);
        Err("当前平台暂不支持系统声音采集".into())
    }
}

#[tauri::command]
pub async fn meeting_capture_stop(
    meeting_id: String,
) -> Result<crate::meeting_minutes::MeetingRecord, String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        tokio::task::spawn_blocking(move || native::stop(&meeting_id))
            .await
            .map_err(|error| format!("结束录音任务失败：{error}"))?
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = meeting_id;
        Err("当前平台暂不支持系统声音采集".into())
    }
}

/// Finalize any native recording before a controlled exit or updater restart.
/// Failed writes retain the capture and its PCM buffer for an explicit retry.
#[cfg(any(target_os = "macos", target_os = "windows", test))]
type PendingSave = tokio::sync::Mutex<Option<tokio::task::JoinHandle<Result<(), String>>>>;

#[cfg(any(target_os = "macos", target_os = "windows", test))]
async fn bounded_save(
    pending: &PendingSave,
    budget: std::time::Duration,
    save: impl FnOnce() -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    tokio::time::timeout(budget, async {
        let mut slot = pending.lock().await;
        if let Some(previous) = slot.as_mut() {
            let result = previous.await;
            *slot = None;
            result.map_err(|error| format!("退出前保存录音任务失败：{error}"))??;
        }
        // The previous attempt could have finished after the timeout. Check
        // the current capture again under the same exclusive native lock.
        let job = slot.insert(tokio::task::spawn_blocking(save));
        let result = job.await;
        *slot = None;
        result.map_err(|error| format!("退出前保存录音任务失败：{error}"))?
    })
    .await
    .map_err(|_| "退出前保存录音超时，请稍后重试".to_owned())?
}

#[cfg(test)]
#[tokio::test]
async fn exit_save_timeout_keeps_the_inflight_result_for_retry() {
    let pending = PendingSave::new(None);
    let (sender, receive) = std::sync::mpsc::channel();
    let budget = std::time::Duration::from_millis(10);
    let result = bounded_save(&pending, budget, move || {
        receive.recv().unwrap();
        Err("late".into())
    })
    .await;
    sender.send(()).unwrap();
    assert!(result.unwrap_err().contains("超时"));
    let retried = bounded_save(&pending, std::time::Duration::from_secs(2), || {
        panic!("repeated stop")
    })
    .await;
    assert_eq!(retried.unwrap_err(), "late");
}

pub(crate) async fn finish_before_exit() -> Result<(), String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        static PENDING: PendingSave = PendingSave::const_new(None);
        let budget = std::time::Duration::from_secs(30);
        let deadline = std::time::Instant::now() + budget;
        bounded_save(&PENDING, budget, move || native::finish_for_exit(deadline)).await
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(())
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod native {
    use super::{CaptureIssue, CaptureSource as Source, CaptureStatus};
    use crate::meeting_minutes::{
        append_capture_pcm, meeting_finish_recording, meeting_get, meeting_set_paused,
        MeetingRecord, MAX_RECORDING_SAMPLES, SAMPLE_RATE,
    };
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{
        Data, ErrorKind, FromSample, Sample, SampleFormat, SizedSample, Stream,
        SupportedStreamConfig,
    };
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::mpsc::{self, Receiver, SyncSender};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, Instant};

    const RATE: usize = SAMPLE_RATE as usize;
    const TICK_SAMPLES: usize = RATE / 10;
    const QUEUE_LIMIT: usize = RATE;
    const CALLBACK_CAPACITY: usize = 64;
    // Leave room for the tail of both sources inside a single 15s storage write.
    const MAX_PENDING: usize = 10 * RATE;
    const TICK: Duration = Duration::from_millis(100);
    // Give independent audio callbacks one tick of jitter tolerance.
    fn first_tick(now: Instant) -> Instant {
        now + 2 * TICK
    }
    fn advance_tick(deadline: &mut Instant) {
        *deadline += TICK;
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Mode {
        System,
        Both,
    }

    impl Mode {
        fn parse(raw: &str) -> Result<Self, String> {
            match raw {
                "system" => Ok(Self::System),
                "both" => Ok(Self::Both),
                _ => Err("录音来源无效".into()),
            }
        }
    }

    enum Message {
        Audio(Source, Vec<f32>),
        Pause(bool, SyncSender<Result<MeetingRecord, String>>),
        Stop(SyncSender<Result<MeetingRecord, String>>),
    }

    struct ActiveCapture {
        meeting_id: String,
        sender: SyncSender<Message>,
        accepting: Arc<AtomicBool>,
        status: Arc<Mutex<CaptureStatus>>,
        worker: JoinHandle<()>,
    }

    static ACTIVE: OnceLock<Mutex<Option<ActiveCapture>>> = OnceLock::new();

    fn active() -> &'static Mutex<Option<ActiveCapture>> {
        ACTIVE.get_or_init(|| Mutex::new(None))
    }

    pub fn status() -> Option<CaptureStatus> {
        let guard = active().lock().ok()?;
        guard
            .as_ref()?
            .status
            .lock()
            .ok()
            .map(|status| status.clone())
    }

    pub fn start(meeting_id: String, raw_mode: String) -> Result<CaptureStatus, String> {
        let mode = Mode::parse(&raw_mode)?;
        let record = meeting_get(meeting_id.clone())?;
        if record.status != "recording" || record.recorded_samples != 0 {
            return Err("此会议无法开始新的录音".into());
        }
        if record.capture_source.as_deref() != Some(raw_mode.as_str()) {
            return Err("会议录音来源不匹配".into());
        }
        let mut guard = active().lock().map_err(|_| "录音状态不可用".to_string())?;
        if guard.is_some() {
            return Err("已有会议正在录音，请先结束当前录音".into());
        }
        let status = Arc::new(Mutex::new(CaptureStatus {
            meeting_id: meeting_id.clone(),
            active: false,
            paused: false,
            level: 0.0,
            recorded_samples: 0,
            error: None,
            pending_save: false,
        }));
        let accepting = Arc::new(AtomicBool::new(true));
        // Bound the callback queue so a slow disk can never grow audio memory without limit.
        let (sender, receiver) = mpsc::sync_channel(CALLBACK_CAPACITY);
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let worker_status = Arc::clone(&status);
        let worker_accepting = Arc::clone(&accepting);
        let worker_sender = sender.clone();
        let worker_id = meeting_id.clone();
        let worker = thread::Builder::new()
            .name("meeting-audio-capture".into())
            .spawn(move || {
                run_worker(
                    worker_id,
                    mode,
                    receiver,
                    worker_sender,
                    worker_status,
                    worker_accepting,
                    ready_tx,
                )
            })
            .map_err(|error| format!("创建录音线程失败：{error}"))?;
        match ready_rx.recv() {
            Ok(Ok(())) => {
                let snapshot = status
                    .lock()
                    .map_err(|_| "录音状态不可用".to_string())?
                    .clone();
                *guard = Some(ActiveCapture {
                    meeting_id,
                    sender,
                    accepting,
                    status,
                    worker,
                });
                Ok(snapshot)
            }
            Ok(Err(error)) => {
                let _ = worker.join();
                Err(error)
            }
            Err(_) => {
                let _ = worker.join();
                Err("音频采集初始化意外中断".into())
            }
        }
    }

    pub fn pause(meeting_id: &str, paused: bool) -> Result<MeetingRecord, String> {
        let guard = active().lock().map_err(|_| "录音状态不可用".to_string())?;
        let handle = guard.as_ref().ok_or("当前没有正在进行的系统声音录音")?;
        if handle.meeting_id != meeting_id {
            return Err("会议录音 ID 不匹配".into());
        }
        if paused {
            handle.accepting.store(false, Ordering::Release);
        }
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        handle
            .sender
            .send(Message::Pause(paused, reply_tx))
            .map_err(|_| "录音线程已退出".to_string())?;
        reply_rx.recv().map_err(|_| "录音线程已退出".to_string())?
    }

    pub fn finish_for_exit(deadline: std::time::Instant) -> Result<(), String> {
        let mut guard = active().lock().map_err(|_| "录音状态不可用".to_string())?;
        if std::time::Instant::now() >= deadline {
            return Err("保存录音超时，请重试".to_string()); // Do not stop a newer recording.
        }
        let Some(id) = guard.as_ref().map(|capture| capture.meeting_id.clone()) else {
            return Ok(());
        };
        stop_locked(&mut guard, &id).map(|_| ())
    }

    pub fn stop(meeting_id: &str) -> Result<MeetingRecord, String> {
        let mut guard = active().lock().map_err(|_| "录音状态不可用".to_string())?;
        stop_locked(&mut guard, meeting_id)
    }

    fn stop_locked(
        guard: &mut Option<ActiveCapture>,
        meeting_id: &str,
    ) -> Result<MeetingRecord, String> {
        let handle = guard.as_ref().ok_or("当前没有对应的系统声音录音")?;
        if handle.meeting_id != meeting_id {
            return Err("会议录音 ID 不匹配".into());
        }
        handle.accepting.store(false, Ordering::Release);
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let result = handle
            .sender
            .send(Message::Stop(reply_tx))
            .map_err(|_| "录音线程已退出".to_string())
            .and_then(|()| reply_rx.recv().map_err(|_| "录音线程已退出".to_string()))
            .and_then(|result| result);
        // On a write failure the worker retains its pending samples. Keep its
        // handle so a later Stop retries them and Start cannot replace them.
        if result.is_ok() || handle.worker.is_finished() {
            if let Some(handle) = guard.take() {
                let _ = handle.worker.join();
            }
        }
        result
    }

    struct Resampler {
        input_rate: u32,
        channels: usize,
        phase: u64,
        sum: f32,
        count: u32,
    }

    impl Resampler {
        fn new(config: &SupportedStreamConfig) -> Self {
            Self {
                input_rate: config.sample_rate(),
                channels: config.channels() as usize,
                phase: 0,
                sum: 0.0,
                count: 0,
            }
        }

        fn consume<T>(&mut self, input: &[T]) -> Vec<f32>
        where
            T: SizedSample,
            f32: FromSample<T>,
        {
            let mut result = Vec::with_capacity(
                input.len() * RATE / (self.channels.max(1) * self.input_rate as usize) + 1,
            );
            for frame in input.chunks_exact(self.channels.max(1)) {
                let mono = frame
                    .iter()
                    .map(|sample| f32::from_sample(*sample))
                    .sum::<f32>()
                    / self.channels.max(1) as f32;
                self.sum += mono;
                self.count += 1;
                self.phase += RATE as u64;
                while self.phase >= self.input_rate as u64 {
                    result.push(
                        (if self.count == 0 {
                            mono
                        } else {
                            self.sum / self.count as f32
                        })
                        .clamp(-1.0, 1.0),
                    );
                    self.phase -= self.input_rate as u64;
                    self.sum = 0.0;
                    self.count = 0;
                }
            }
            result
        }

        fn convert(&mut self, data: &Data) -> Vec<f32> {
            match data.sample_format() {
                SampleFormat::F32 => self.consume(data.as_slice::<f32>().unwrap_or(&[])),
                SampleFormat::F64 => self.consume(data.as_slice::<f64>().unwrap_or(&[])),
                SampleFormat::I16 => self.consume(data.as_slice::<i16>().unwrap_or(&[])),
                SampleFormat::I24 => self.consume(data.as_slice::<cpal::I24>().unwrap_or(&[])),
                SampleFormat::I32 => self.consume(data.as_slice::<i32>().unwrap_or(&[])),
                SampleFormat::U8 => self.consume(data.as_slice::<u8>().unwrap_or(&[])),
                SampleFormat::U16 => self.consume(data.as_slice::<u16>().unwrap_or(&[])),
                SampleFormat::U24 => self.consume(data.as_slice::<cpal::U24>().unwrap_or(&[])),
                SampleFormat::U32 => self.consume(data.as_slice::<u32>().unwrap_or(&[])),
                _ => Vec::new(),
            }
        }
    }

    fn handle_stream_error(
        error: cpal::Error,
        accepting: &AtomicBool,
        status: &Mutex<CaptureStatus>,
        xruns: &AtomicU32,
    ) {
        if error.kind() == ErrorKind::Xrun {
            // The stream can continue. The real-time callback only records a counter.
            if accepting.load(Ordering::Acquire) {
                xruns.fetch_add(1, Ordering::Relaxed);
            }
            return;
        }
        accepting.store(false, Ordering::Release);
        if let Ok(mut state) = status.lock() {
            state.error = Some(format!("音频设备已中断：{error}"));
            state.active = false;
        }
    }

    fn stream_for(
        device: &cpal::Device,
        config: SupportedStreamConfig,
        source: Source,
        sender: SyncSender<Message>,
        status: Arc<Mutex<CaptureStatus>>,
        accepting: Arc<AtomicBool>,
        xruns: Arc<AtomicU32>,
    ) -> Result<Stream, String> {
        if !matches!(
            config.sample_format(),
            SampleFormat::F32
                | SampleFormat::F64
                | SampleFormat::I16
                | SampleFormat::I24
                | SampleFormat::I32
                | SampleFormat::U8
                | SampleFormat::U16
                | SampleFormat::U24
                | SampleFormat::U32
        ) {
            return Err("当前音频设备使用了不支持的采样格式".into());
        }
        let mut resampler = Resampler::new(&config);
        let overflow_status = Arc::clone(&status);
        let overflow_accepting = Arc::clone(&accepting);
        let error_status = Arc::clone(&status);
        let error_accepting = Arc::clone(&accepting);
        #[cfg(target_os = "macos")]
        if source == Source::System {
            cpal::force_loopback_for_next_input_stream();
        }
        let stream = device.build_input_stream_raw(
            config.config(), config.sample_format(),
            move |data, _| {
                if !accepting.load(Ordering::Acquire) {
                    resampler.phase = 0; resampler.sum = 0.0; resampler.count = 0;
                    return;
                }
                let samples = resampler.convert(data);
                if !samples.is_empty() {
                    if let Err(error) = sender.try_send(Message::Audio(source, samples)) {
                        overflow_accepting.store(false, Ordering::Release);
                        if let Ok(mut state) = overflow_status.lock() {
                            state.error = Some(format!("录音数据处理速度不足，已停止采集：{error}"));
                            state.active = false;
                        }
                    }
                }
            },
            move |error| handle_stream_error(error, &error_accepting, &error_status, &xruns), None,
        ).map_err(|error| {
            if source == Source::System && cfg!(target_os = "macos") {
                format!("无法打开系统声音：{error}。请检查系统设置 > 隐私与安全性 > 系统音频录制中的授权")
            } else {
                format!("无法打开{}：{error}", if source == Source::System { "系统声音" } else { "麦克风" })
            }
        })?;
        Ok(stream)
    }

    struct InFlight {
        samples: usize,
        issues: usize,
        completed: Receiver<Result<u64, String>>,
    }
    struct WriteBatch {
        samples: Vec<i16>,
        issues: Vec<CaptureIssue>,
        reply: SyncSender<Result<u64, String>>,
    }
    fn pcm_writer(id: String) -> Result<SyncSender<WriteBatch>, String> {
        let (tx, rx) = mpsc::sync_channel::<WriteBatch>(1);
        thread::Builder::new()
            .name("meeting-pcm".into())
            .spawn(move || {
                while let Ok(batch) = rx.recv() {
                    let saved = append_capture_pcm(&id, &batch.samples, &batch.issues)
                        .map(|r| r.recorded_samples);
                    let _ = batch.reply.send(saved);
                }
            })
            .map_err(|e| format!("无法启动录音写入线程：{e}"))?;
        Ok(tx)
    }

    #[derive(Default)]
    struct CaptureBuffer {
        system: VecDeque<f32>,
        microphone: VecDeque<f32>,
        system_xruns: Arc<AtomicU32>,
        microphone_xruns: Arc<AtomicU32>,
        pending: Vec<i16>,
        issues: Vec<CaptureIssue>,
        in_flight: Option<InFlight>,
        recorded_samples: u64,
    }

    impl CaptureBuffer {
        fn push(&mut self, source: Source, samples: Vec<f32>) {
            let (queue, loss) = match source {
                Source::System => (&mut self.system, &self.system_xruns),
                Source::Microphone => (&mut self.microphone, &self.microphone_xruns),
            };
            queue.extend(samples);
            if queue.len() > QUEUE_LIMIT {
                queue.drain(..queue.len() - QUEUE_LIMIT);
                loss.fetch_add(1, Ordering::Relaxed);
            }
        }

        // After a scheduling delay, many short callbacks may already be in the
        // channel. Fill one window before deciding that either source is silent.
        // Never consume across a pause/stop boundary or wait for future audio.
        fn fill_tick(&mut self, mode: Mode, receiver: &Receiver<Message>) -> Option<Message> {
            for _ in 0..CALLBACK_CAPACITY {
                if self.system.len() >= TICK_SAMPLES
                    && (mode == Mode::System || self.microphone.len() >= TICK_SAMPLES)
                {
                    break;
                }
                match receiver.try_recv() {
                    Ok(Message::Audio(source, samples)) => self.push(source, samples),
                    Ok(control) => return Some(control),
                    Err(_) => break,
                }
            }
            None
        }

        // Keep bytes and their markers until the writer confirms this exact prefix.
        // A failed write is retried together with any samples mixed in the meantime.
        fn settle(&mut self, status: &Mutex<CaptureStatus>, wait: bool) -> Result<(), String> {
            let Some(in_flight) = self.in_flight.as_ref() else {
                return Ok(());
            };
            let result = if wait {
                in_flight.completed.recv().map_err(|_| "录音写入线程中断")
            } else {
                match in_flight.completed.try_recv() {
                    Ok(saved) => Ok(saved),
                    Err(mpsc::TryRecvError::Empty) => return Ok(()),
                    Err(mpsc::TryRecvError::Disconnected) => Err("录音写入线程中断"),
                }
            };
            let in_flight = self.in_flight.take().expect("pending write");
            let saved = result??;
            self.pending.drain(..in_flight.samples);
            self.issues.drain(..in_flight.issues);
            self.recorded_samples = saved;
            if let Ok(mut state) = status.lock() {
                state.recorded_samples = saved;
            }
            Ok(())
        }

        fn submit(
            &mut self,
            writer: &SyncSender<WriteBatch>,
            status: &Mutex<CaptureStatus>,
        ) -> Result<(), String> {
            self.settle(status, false)?;
            if self.in_flight.is_some() && self.pending.len() >= MAX_PENDING {
                return Err("录音写入过慢，已停止采集，请结束并保存录音".into());
            }
            if self.in_flight.is_some() || self.pending.len() < RATE {
                return Ok(());
            }
            let (reply, completed) = mpsc::sync_channel(1);
            writer
                .send(WriteBatch {
                    samples: self.pending.clone(),
                    issues: self.issues.clone(),
                    reply,
                })
                .map_err(|_| "录音写入线程中断")?;
            self.in_flight = Some(InFlight {
                samples: self.pending.len(),
                issues: self.issues.len(),
                completed,
            });
            Ok(())
        }
        fn record(&mut self, mode: Mode, count: usize, status: &Mutex<CaptureStatus>) {
            let start = self.recorded_samples + self.pending.len() as u64;
            for (source, available) in [
                (Source::System, self.system.len()),
                (Source::Microphone, self.microphone.len()),
            ] {
                if available < count && (source == Source::System || mode == Mode::Both) {
                    self.issues.push(CaptureIssue {
                        source,
                        start_sample: start + available as u64,
                        end_sample: start + count as u64,
                        occurrences: 1,
                    });
                }
            }
            let mut peak = 0.0f32;
            for _ in 0..count {
                let output = self.system.pop_front().unwrap_or(0.0);
                let mixed = if mode == Mode::Both {
                    (output * 0.8 + self.microphone.pop_front().unwrap_or(0.0) * 0.8)
                        .clamp(-1.0, 1.0)
                } else {
                    output
                };
                peak = peak.max(mixed.abs());
                self.pending.push((mixed * 32767.0).round() as i16);
            }
            let end = start + count as u64;
            for (source, xruns) in [
                (Source::System, &self.system_xruns),
                (Source::Microphone, &self.microphone_xruns),
            ] {
                let occurrences = xruns.swap(0, Ordering::Relaxed);
                if occurrences > 0 && end > 0 {
                    // CPAL reports the event without a timestamp. Include the preceding tick
                    // because audio can already be queued when the worker sees the notice.
                    self.issues.push(CaptureIssue {
                        source,
                        start_sample: start.saturating_sub(TICK_SAMPLES as u64),
                        end_sample: end,
                        occurrences,
                    });
                }
            }
            if let Ok(mut state) = status.lock() {
                state.level = (peak * 2.5).min(1.0);
            }
        }

        fn flush(&mut self, meeting_id: &str, status: &Mutex<CaptureStatus>) -> Result<(), String> {
            self.settle(status, true)?;
            let record = append_capture_pcm(meeting_id, &self.pending, &self.issues)?;
            self.pending.clear();
            self.issues.clear();
            self.recorded_samples = record.recorded_samples;
            if let Ok(mut state) = status.lock() {
                state.recorded_samples = record.recorded_samples;
            }
            Ok(())
        }

        fn tail(&self) -> usize {
            self.system.len().max(self.microphone.len())
        }

        fn clear_queues(&mut self) {
            self.system.clear();
            self.microphone.clear();
        }
    }

    fn run_worker(
        meeting_id: String,
        mode: Mode,
        receiver: Receiver<Message>,
        sender: SyncSender<Message>,
        status: Arc<Mutex<CaptureStatus>>,
        accepting: Arc<AtomicBool>,
        ready: SyncSender<Result<(), String>>,
    ) {
        let buffer = CaptureBuffer {
            pending: Vec::with_capacity(RATE),
            ..CaptureBuffer::default()
        };
        let setup = (|| -> Result<(Stream, Option<Stream>), String> {
            let host = cpal::default_host();
            let output = host.default_output_device().ok_or("未找到系统播放设备")?;
            let output_config = output
                .default_output_config()
                .map_err(|error| format!("无法读取系统播放设备：{error}"))?;
            let system_stream = stream_for(
                &output,
                output_config,
                Source::System,
                sender.clone(),
                Arc::clone(&status),
                Arc::clone(&accepting),
                Arc::clone(&buffer.system_xruns),
            )?;
            let microphone_stream = if mode == Mode::Both {
                let input = host.default_input_device().ok_or("未找到麦克风设备")?;
                let config = input
                    .default_input_config()
                    .map_err(|error| format!("无法读取麦克风设备：{error}"))?;
                Some(stream_for(
                    &input,
                    config,
                    Source::Microphone,
                    sender,
                    Arc::clone(&status),
                    Arc::clone(&accepting),
                    Arc::clone(&buffer.microphone_xruns),
                )?)
            } else {
                None
            };
            system_stream
                .play()
                .map_err(|error| format!("无法开始采集系统声音：{error}"))?;
            if let Some(microphone) = &microphone_stream {
                microphone
                    .play()
                    .map_err(|error| format!("无法开始采集麦克风：{error}"))?;
            }
            Ok((system_stream, microphone_stream))
        })();
        let (system_stream, microphone_stream) = match setup {
            Ok(streams) => streams,
            Err(error) => {
                let _ = ready.send(Err(error));
                return;
            }
        };
        if let Ok(mut state) = status.lock() {
            state.active = state.error.is_none();
        }
        let writer = match pcm_writer(meeting_id.clone()) {
            Ok(tx) => tx,
            Err(error) => {
                accepting.store(false, Ordering::Release);
                let _ = ready.send(Err(error));
                return;
            }
        };
        if ready.send(Ok(())).is_err() {
            return;
        }
        capture_loop(
            &meeting_id,
            mode,
            (receiver, writer),
            &status,
            &accepting,
            (Some(system_stream), microphone_stream),
            buffer,
        );
    }

    fn capture_loop(
        meeting_id: &str,
        mode: Mode,
        (receiver, writer): (Receiver<Message>, SyncSender<WriteBatch>),
        status: &Mutex<CaptureStatus>,
        accepting: &AtomicBool,
        (mut system_stream, mut microphone_stream): (Option<Stream>, Option<Stream>),
        mut buffer: CaptureBuffer,
    ) {
        let mut next_tick = first_tick(Instant::now());
        let mut paused = false;
        loop {
            let mut control = None;
            if next_tick <= Instant::now() {
                if !paused && accepting.load(Ordering::Acquire) {
                    control = buffer.fill_tick(mode, &receiver);
                }
                if control.is_none() && !paused && accepting.load(Ordering::Acquire) {
                    buffer.record(mode, TICK_SAMPLES, status);
                    let result = if buffer.recorded_samples + buffer.pending.len() as u64
                        >= MAX_RECORDING_SAMPLES
                    {
                        buffer.flush(meeting_id, status)
                    } else {
                        buffer.submit(&writer, status)
                    };
                    if let Err(error) = result {
                        accepting.store(false, Ordering::Release);
                        if let Ok(mut state) = status.lock() {
                            state.error = Some(error);
                            state.active = false;
                            state.paused = true;
                            state.pending_save = true;
                        }
                    } else if buffer.recorded_samples >= MAX_RECORDING_SAMPLES {
                        accepting.store(false, Ordering::Release);
                        paused = true;
                        drop(system_stream.take());
                        drop(microphone_stream.take());
                        if let Ok(mut state) = status.lock() {
                            state.paused = true;
                            state.level = 0.0;
                        }
                    }
                }
                advance_tick(&mut next_tick);
                if paused || !accepting.load(Ordering::Acquire) {
                    next_tick = first_tick(Instant::now());
                }
            }
            let timeout = next_tick.saturating_duration_since(Instant::now());
            match control.map_or_else(|| receiver.recv_timeout(timeout), Ok) {
                Ok(Message::Audio(source, samples)) => {
                    if paused {
                        continue;
                    }
                    buffer.push(source, samples);
                }
                Ok(Message::Pause(next, reply)) => {
                    let result = if next {
                        buffer.record(mode, buffer.tail(), status);
                        let result = buffer
                            .flush(meeting_id, status)
                            .and_then(|_| meeting_set_paused(meeting_id.into(), true));
                        // Admission stopped before Pause was sent. A failed
                        // flush must never look like a running recorder.
                        paused = true;
                        if let Err(error) = &result {
                            accepting.store(false, Ordering::Release);
                            if let Ok(mut state) = status.lock() {
                                state.active = false;
                                state.pending_save = true;
                                state.error = Some(error.clone());
                            }
                        }
                        buffer.clear_queues();
                        result
                    } else {
                        let failure = status.lock().ok().and_then(|state| state.error.clone());
                        let result = if let Some(error) = failure {
                            Err(error)
                        } else {
                            meeting_set_paused(meeting_id.into(), false)
                        };
                        if result.is_ok() {
                            paused = false;
                            accepting.store(true, Ordering::Release);
                            next_tick = first_tick(Instant::now());
                        }
                        result
                    };
                    if let Ok(mut state) = status.lock() {
                        state.paused = paused;
                        state.level = 0.0;
                    }
                    let _ = reply.send(result);
                }
                Ok(Message::Stop(reply)) => {
                    accepting.store(false, Ordering::Release);
                    drop(system_stream.take());
                    drop(microphone_stream.take());
                    let tail = buffer.tail();
                    let count =
                        if tail == 0 && buffer.pending.is_empty() && buffer.recorded_samples == 0 {
                            TICK_SAMPLES
                        } else if paused {
                            0
                        } else {
                            tail
                        };
                    buffer.record(mode, count, status);
                    let result = buffer
                        .flush(meeting_id, status)
                        .and_then(|_| meeting_finish_recording(meeting_id.into()));
                    let finished = result.is_ok();
                    if let Ok(mut state) = status.lock() {
                        state.active = false;
                        state.paused = !finished;
                        state.pending_save = !finished;
                        state.error = result.as_ref().err().cloned();
                        state.level = 0.0;
                    }
                    paused = !finished;
                    buffer.clear_queues();
                    let _ = reply.send(result);
                    if finished {
                        break;
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use cpal::SupportedBufferSize;

        fn fixture_status() -> Mutex<CaptureStatus> {
            Mutex::new(CaptureStatus {
                meeting_id: "mix".into(),
                active: true,
                paused: false,
                level: 0.,
                recorded_samples: 0,
                error: None,
                pending_save: false,
            })
        }

        #[test]
        fn absolute_clock_does_not_accumulate_disk_delay_and_every_gap_is_reported() {
            let now = Instant::now();
            let mut deadline = first_tick(now);
            let mut input = 0;
            let mut buffer = CaptureBuffer::default();
            let status = fixture_status();
            for n in 1..=6000 {
                let ready = deadline
                    + if n % 10 == 1 {
                        Duration::from_millis(20)
                    } else {
                        Duration::ZERO
                    };
                let produced = ready.duration_since(now).as_millis() as usize * RATE / 1000;
                buffer.push(Source::System, vec![0.25; produced - input]);
                input = produced;
                buffer.record(Mode::System, TICK_SAMPLES, &status);
                advance_tick(&mut deadline);
            }
            assert_eq!(buffer.pending.len(), 600 * RATE);
            assert_eq!(buffer.pending.len() + buffer.system.len(), input);
            assert!(buffer.issues.is_empty());
            buffer.push(Source::System, vec![0.2; QUEUE_LIMIT + 1]);
            buffer.record(Mode::Both, TICK_SAMPLES, &status);
            assert!(buffer.issues.iter().any(|v| v.source == Source::System));
            assert!(buffer
                .issues
                .iter()
                .any(|v| v.source == Source::Microphone && v.start_sample == 600 * RATE as u64));
        }
        #[test]
        fn queued_callbacks_fill_due_windows_while_writer_is_busy() {
            let (sender, input) = mpsc::sync_channel(CALLBACK_CAPACITY);
            let (writer, writes) = mpsc::sync_channel(1);
            let status = fixture_status();
            let mut buffer = CaptureBuffer::default();
            let mut first = None;
            // Each tick has ten small callbacks. Leave the first write
            // unacknowledged for another 1.5s of input, including a 0.5s backlog.
            for tick in 0..25 {
                if tick <= 20 {
                    let batches = if tick == 20 { 50 } else { 10 };
                    for _ in 0..batches {
                        sender
                            .try_send(Message::Audio(Source::System, vec![0.25; RATE / 100]))
                            .unwrap();
                    }
                }
                assert!(buffer.fill_tick(Mode::System, &input).is_none());
                buffer.record(Mode::System, TICK_SAMPLES, &status);
                buffer.submit(&writer, &status).unwrap();
                if tick == 9 {
                    first = Some(writes.recv().unwrap());
                }
            }
            assert_eq!(buffer.pending.len(), RATE * 5 / 2);
            assert!(buffer.pending.iter().all(|sample| *sample != 0));
            assert!(buffer.issues.is_empty());
            first.unwrap().reply.send(Ok(RATE as u64)).unwrap();
            buffer.submit(&writer, &status).unwrap();
            assert_eq!(writes.recv().unwrap().samples.len(), RATE * 3 / 2);
        }

        #[test]
        fn delayed_writer_ack_only_clears_committed_audio_and_retry_retains_markers() {
            let mut buffer = CaptureBuffer::default();
            let status = fixture_status();
            let (tx, rx) = mpsc::sync_channel(1);
            buffer.record(Mode::System, RATE, &status);
            buffer.submit(&tx, &status).unwrap();
            let batch = rx.recv().unwrap();
            buffer.record(Mode::System, 100, &status);
            batch.reply.send(Ok(RATE as u64)).unwrap();
            buffer.settle(&status, true).unwrap();
            assert_eq!((buffer.pending.len(), buffer.issues.len()), (100, 1));
            buffer.record(Mode::System, RATE - 100, &status);
            buffer.submit(&tx, &status).unwrap();
            rx.recv()
                .unwrap()
                .reply
                .send(Err("slow disk".into()))
                .unwrap();
            assert!(buffer.settle(&status, true).is_err());
            assert_eq!((buffer.pending.len(), buffer.issues.len()), (RATE, 2));
            buffer.submit(&tx, &status).unwrap();
            let retry = rx.recv().unwrap();
            assert_eq!(retry.samples.len(), RATE);
            assert_eq!(retry.issues.len(), 2);
        }
        #[test]
        fn xrun_keeps_capture_active_and_fatal_errors_still_stop_it() {
            for kind in [ErrorKind::DeviceNotAvailable, ErrorKind::StreamInvalidated] {
                let accepting = AtomicBool::new(true);
                let xruns = AtomicU32::new(0);
                let status = Mutex::new(CaptureStatus {
                    meeting_id: "test".into(),
                    active: true,
                    paused: false,
                    level: 0.0,
                    recorded_samples: 160,
                    error: None,
                    pending_save: false,
                });

                accepting.store(false, Ordering::Release);
                handle_stream_error(ErrorKind::Xrun.into(), &accepting, &status, &xruns);
                assert_eq!(xruns.load(Ordering::Relaxed), 0);
                accepting.store(true, Ordering::Release);
                handle_stream_error(ErrorKind::Xrun.into(), &accepting, &status, &xruns);
                assert!(accepting.load(Ordering::Acquire));
                {
                    let state = status.lock().unwrap();
                    assert!(state.active);
                    assert!(state.error.is_none());
                }

                let error = cpal::Error::new(kind);
                let message = format!("音频设备已中断：{error}");
                handle_stream_error(error, &accepting, &status, &xruns);
                handle_stream_error(ErrorKind::Xrun.into(), &accepting, &status, &xruns);
                assert!(!accepting.load(Ordering::Acquire));
                assert_eq!(xruns.load(Ordering::Relaxed), 1);
                let state = status.lock().unwrap();
                assert!(!state.active);
                assert_eq!(state.error.as_deref(), Some(message.as_str()));
            }
        }

        #[test]
        fn xrun_saves_following_pcm_and_source_markers_through_retry() {
            use crate::meeting_minutes::meeting_create;
            use std::{fs, path::Path};

            if std::env::var("ECHO_MEETING_CAPTURE_TEST").as_deref() != Ok("1") {
                let home = tempfile::tempdir().unwrap();
                let output = std::process::Command::new(std::env::current_exe().unwrap())
                    .args([
                        "--exact",
                        "meeting_capture::native::tests::xrun_saves_following_pcm_and_source_markers_through_retry",
                        "--nocapture",
                    ])
                    .env("ECHO_AGENT_HOME", home.path())
                    .env("ECHO_MEETING_CAPTURE_TEST", "1")
                    .output()
                    .unwrap();
                assert!(
                    output.status.success()
                        && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
                    "{}\n{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr),
                );
                return;
            }

            for (mode, name, source, gain) in [
                (Mode::System, "system", Source::System, 1.0_f32),
                (Mode::Both, "both", Source::Microphone, 0.8),
            ] {
                let record = meeting_create("采集测试".into(), Some(name.into()), None).unwrap();
                let status = Arc::new(Mutex::new(CaptureStatus {
                    meeting_id: record.id.clone(),
                    active: true,
                    paused: false,
                    level: 0.0,
                    recorded_samples: 0,
                    error: None,
                    pending_save: false,
                }));
                let accepting = Arc::new(AtomicBool::new(true));
                let buffer = CaptureBuffer::default();
                let xruns = match source {
                    Source::System => &buffer.system_xruns,
                    Source::Microphone => &buffer.microphone_xruns,
                };
                let (sender, receiver) = mpsc::sync_channel(4);
                sender
                    .send(Message::Audio(source, vec![0.25; 160]))
                    .unwrap();
                for _ in 0..2 {
                    handle_stream_error(ErrorKind::Xrun.into(), &accepting, &status, xruns);
                }
                assert!(accepting.load(Ordering::Acquire));
                sender
                    .send(Message::Audio(source, vec![0.75; 160]))
                    .unwrap();

                let wav = Path::new(&record.audio_path);
                let backup = wav.with_extension("backup");
                fs::rename(wav, &backup).unwrap();
                let (first_reply, first_result) = mpsc::sync_channel(1);
                if mode == Mode::Both {
                    accepting.store(false, Ordering::Release);
                    sender.send(Message::Pause(true, first_reply)).unwrap();
                } else {
                    sender.send(Message::Stop(first_reply)).unwrap();
                }
                let worker_id = record.id.clone();
                let worker_status = Arc::clone(&status);
                let worker = thread::spawn(move || {
                    capture_loop(
                        &worker_id,
                        mode,
                        (receiver, pcm_writer(worker_id.clone()).unwrap()),
                        &worker_status,
                        &accepting,
                        (None, None),
                        buffer,
                    );
                });
                assert!(first_result.recv().unwrap().is_err());
                {
                    let state = status.lock().unwrap();
                    assert!(state.pending_save && state.paused && !state.active);
                    assert!(state.error.is_some());
                }
                assert!(meeting_get(record.id.clone())
                    .unwrap()
                    .capture_issues
                    .is_empty());
                fs::rename(backup, wav).unwrap();

                let (retry_reply, retry_result) = mpsc::sync_channel(1);
                sender.send(Message::Stop(retry_reply)).unwrap();
                let saved = retry_result.recv().unwrap().unwrap();
                worker.join().unwrap();
                assert_eq!(saved.status, "recorded");
                if mode == Mode::Both {
                    assert_eq!(saved.capture_issues.len(), 2);
                    assert!(saved
                        .capture_issues
                        .iter()
                        .any(|v| v.source == Source::System
                            && v.start_sample == 0
                            && v.end_sample == 320));
                } else {
                    assert_eq!(saved.capture_issues.len(), 1);
                }
                let issue = *saved
                    .capture_issues
                    .iter()
                    .find(|v| v.source == source)
                    .unwrap();
                assert_eq!(issue.source, source);
                assert_eq!(issue.occurrences, 2);
                assert!(
                    issue.start_sample < issue.end_sample
                        && issue.end_sample <= saved.recorded_samples
                );
                assert_eq!(
                    meeting_get(record.id).unwrap().capture_issues,
                    saved.capture_issues
                );

                let audio = fs::read(wav).unwrap();
                let pcm: Vec<_> = audio[44..]
                    .chunks_exact(2)
                    .map(|bytes| i16::from_le_bytes([bytes[0], bytes[1]]))
                    .filter(|sample| *sample != 0)
                    .collect();
                let expected: Vec<_> = [0.25, 0.75]
                    .into_iter()
                    .flat_map(|sample| vec![(sample * gain * 32767.0).round() as i16; 160])
                    .collect();
                assert_eq!(pcm, expected);
            }
        }

        #[test]
        fn failed_stop_keeps_capture_handle_for_a_save_retry() {
            let id = uuid::Uuid::now_v7().to_string();
            let worker_id = id.clone();
            let state = Arc::new(Mutex::new(CaptureStatus {
                meeting_id: id.clone(),
                active: true,
                paused: false,
                level: 0.0,
                recorded_samples: 160,
                error: None,
                pending_save: false,
            }));
            let worker_state = Arc::clone(&state);
            let accepting = Arc::new(AtomicBool::new(true));
            let (sender, receiver) = mpsc::sync_channel(4);
            // Exercise the native stop/handle lifecycle without requesting a
            // physical microphone or writing into a real user's meeting home.
            let worker = thread::spawn(move || {
                let mut attempts = 0;
                while let Ok(Message::Stop(reply)) = receiver.recv() {
                    attempts += 1;
                    if attempts == 1 {
                        worker_state.lock().unwrap().pending_save = true;
                        reply.send(Err("磁盘已满".into())).unwrap();
                    } else {
                        let record: MeetingRecord = serde_json::from_value(serde_json::json!({
                            "id": worker_id, "title": "隔离录音验收", "createdAt": 0, "updatedAt": 0,
                            "status": "recorded", "modelId": "test", "providerId": "test",
                            "durationSeconds": 0.01, "recordedSamples": 160, "audioPath": "unused.wav",
                            "transcript": [], "chunks": []
                        })).unwrap();
                        reply.send(Ok(record)).unwrap();
                        break;
                    }
                }
            });
            *active().lock().unwrap() = Some(ActiveCapture {
                meeting_id: id.clone(),
                sender,
                accepting,
                status: state,
                worker,
            });
            assert!(stop(&id).is_err());
            assert!(status().unwrap().pending_save);
            assert!(active().lock().unwrap().is_some());
            tokio::runtime::Runtime::new()
                .unwrap()
                .block_on(crate::meeting_capture::finish_before_exit())
                .unwrap();
            assert!(status().is_none());
        }

        #[test]
        fn downmixes_stereo_and_resamples_to_transcription_rate() {
            let config = SupportedStreamConfig::new(
                2,
                48_000,
                SupportedBufferSize::Unknown,
                SampleFormat::F32,
            );
            let mut resampler = Resampler::new(&config);
            let input: Vec<f32> = (0..480).flat_map(|_| [0.5, 0.0]).collect();
            let samples = resampler.consume(&input);
            assert_eq!(samples.len(), 160);
            assert!(samples.iter().all(|sample| (*sample - 0.25).abs() < 0.0001));
        }

        #[test]
        fn upsamples_low_rate_input_without_invalid_samples() {
            let config = SupportedStreamConfig::new(
                1,
                8_000,
                SupportedBufferSize::Unknown,
                SampleFormat::F32,
            );
            let mut resampler = Resampler::new(&config);
            let samples = resampler.consume(&vec![0.5f32; 80]);
            assert_eq!(samples.len(), 160);
            assert!(samples
                .iter()
                .all(|sample| sample.is_finite() && (*sample - 0.5).abs() < 0.0001));
        }
    }
}
