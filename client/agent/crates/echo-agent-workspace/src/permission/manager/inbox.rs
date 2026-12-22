//! Keep the single owner of authorization decisions responsive to mode changes.
//! Only control messages run during a review. Other requests stay in FIFO order
//! and cannot observe half-applied session grants or race the original sender.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use tokio::sync::mpsc;

use super::{PermissionCommand, clamp_yolo};
use crate::permission::auto_mode::{SharedClassifier, default_auto_mode_classifier};

pub(super) enum WaitingFor {
    Classifier,
    Prompt,
    ManagedPrompt,
}

pub(super) struct Inbox {
    rx: mpsc::UnboundedReceiver<PermissionCommand>,
    queued: VecDeque<PermissionCommand>,
    yolo_state: Arc<AtomicBool>,
    auto_state: Arc<AtomicBool>,
    revision: Arc<AtomicU64>,
    yolo_pin: Option<&'static str>,
    pin_refusal_logged: bool,
    pub yolo: bool,
    pub auto: bool,
    pub prompt_on_auto_deny: bool,
    pub classifier: Option<SharedClassifier>,
    pub project_instructions: Option<String>,
}

impl Inbox {
    pub fn new(
        rx: mpsc::UnboundedReceiver<PermissionCommand>,
        yolo_state: Arc<AtomicBool>,
        auto_state: Arc<AtomicBool>,
        revision: Arc<AtomicU64>,
        yolo_pin: Option<&'static str>,
    ) -> Self {
        Self {
            rx,
            queued: VecDeque::new(),
            yolo: yolo_state.load(Ordering::Relaxed),
            auto: auto_state.load(Ordering::Relaxed),
            yolo_state,
            auto_state,
            revision,
            yolo_pin,
            pin_refusal_logged: false,
            prompt_on_auto_deny: false,
            classifier: Some(default_auto_mode_classifier()),
            project_instructions: None,
        }
    }

    pub async fn recv(&mut self) -> Option<PermissionCommand> {
        match self.queued.pop_front() {
            Some(cmd) => Some(cmd),
            None => self.rx.recv().await,
        }
    }

    pub fn retry(&mut self, request: PermissionCommand) {
        self.queued.push_front(request);
    }

    fn publish(&mut self, yolo: bool, auto: bool, prompt_on_deny: bool) {
        let changed =
            (self.yolo, self.auto, self.prompt_on_auto_deny) != (yolo, auto, prompt_on_deny);
        self.yolo = yolo;
        self.auto = auto;
        self.prompt_on_auto_deny = prompt_on_deny;
        if auto && self.classifier.is_none() {
            self.classifier = Some(default_auto_mode_classifier());
        }
        self.yolo_state.store(false, Ordering::Relaxed);
        self.auto_state.store(auto, Ordering::Relaxed);
        self.yolo_state.store(yolo, Ordering::Relaxed);
        // Reconnecting a renderer can replay the current mode. Only a real
        // transition (including a rollback) invalidates a prior decision.
        if changed {
            self.revision.fetch_add(1, Ordering::Release);
        }
    }

    pub fn receive(&mut self, cmd: PermissionCommand) {
        match cmd {
            PermissionCommand::ApplyMode {
                yolo,
                auto,
                prompt_on_deny,
                applied,
            } => {
                if applied.is_closed() {
                    return;
                }
                self.publish(
                    clamp_yolo(yolo, self.yolo_pin),
                    auto && !yolo,
                    prompt_on_deny,
                );
                let _ = applied.send((self.yolo, self.auto));
            }
            PermissionCommand::SetYoloMode(enabled) => {
                let clamped = clamp_yolo(enabled, self.yolo_pin);
                if enabled && !clamped && !self.pin_refusal_logged {
                    tracing::warn!("always-approve enable refused: disabled by managed policy");
                    self.pin_refusal_logged = true;
                }
                self.publish(clamped, self.auto && !clamped, self.prompt_on_auto_deny);
            }
            PermissionCommand::SetAutoMode(enabled) => {
                self.publish(self.yolo && !enabled, enabled, self.prompt_on_auto_deny);
            }
            PermissionCommand::SetPromptOnAutoDeny(enabled) => {
                self.publish(self.yolo, self.auto, enabled)
            }
            PermissionCommand::SetClassifier(classifier) => self.classifier = classifier,
            PermissionCommand::SetProjectInstructions(instructions) => {
                self.project_instructions = instructions
            }
            other @ (PermissionCommand::Request { .. }
            | PermissionCommand::ResetState
            | PermissionCommand::Shutdown) => self.queued.push_back(other),
        }
    }

    /// Dropping the suspended future revokes its response channel. The caller
    /// retries with the original access, path context and one-shot sender.
    pub async fn wait<T>(
        &mut self,
        kind: WaitingFor,
        review: impl Future<Output = T>,
    ) -> Option<T> {
        tokio::pin!(review);
        let mode = (self.yolo, self.auto);
        let revision = self.revision.load(Ordering::Relaxed);
        loop {
            tokio::select! {
                biased;
                Some(cmd) = self.rx.recv() => {
                    self.receive(cmd);
                    let restart = match kind {
                        WaitingFor::Classifier => revision != self.revision.load(Ordering::Relaxed),
                        WaitingFor::Prompt => mode != (self.yolo, self.auto),
                        WaitingFor::ManagedPrompt => false,
                    };
                    if restart {
                        return None;
                    }
                }
                outcome = &mut review => return Some(outcome),
            }
        }
    }
}
