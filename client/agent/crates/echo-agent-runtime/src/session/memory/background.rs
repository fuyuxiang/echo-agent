//! Own memory work so shutdown can cancel and join it before the final disk ACK.
use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};
use tokio_util::sync::CancellationToken;

#[path = "source.rs"]
mod source;
pub(crate) use source::SourceLease;

#[derive(Default)]
pub struct MemoryJobs {
    stopping: Cell<bool>,
    tasks: RefCell<Vec<tokio::task::JoinHandle<()>>>,
    owned_source: RefCell<Option<Rc<SourceLease>>>,
    recovery: RefCell<Weak<CancellationToken>>,
    pub(crate) automatic_flush: Cell<bool>,
    pub(crate) pending_compaction: RefCell<Option<String>>,
}

impl MemoryJobs {
    /// The actor keeps its own lease until shutdown (including the final
    /// checkpoint). A foreign worker only probes this lock.
    pub(crate) fn claim_source(
        &self,
        path: std::path::PathBuf,
        own: bool,
    ) -> std::io::Result<Option<Rc<SourceLease>>> {
        if let Some(lease) = self
            .owned_source
            .borrow()
            .as_ref()
            .filter(|lease| lease.path == path)
        {
            return Ok(Some(lease.clone()));
        }
        let lease = SourceLease::try_acquire(path)?.map(Rc::new);
        if own && !self.is_stopping() && lease.is_some() {
            self.owned_source.replace(lease.clone());
        }
        Ok(lease)
    }

    /// Capture the quiet period before spawning. Dropping the last handle
    /// frees the slot even on cancellation or an early return.
    pub(crate) fn begin_recovery(&self) -> Option<Rc<CancellationToken>> {
        if self.stopping.get() || self.recovery.borrow().upgrade().is_some() {
            return None;
        }
        let token = Rc::new(CancellationToken::new());
        self.recovery.replace(Rc::downgrade(&token));
        Some(token)
    }

    pub(crate) fn interrupt_recovery(&self) {
        if let Some(token) = self.recovery.borrow().upgrade() {
            token.cancel();
        }
    }

    // Detached hooks can retain an actor after its command loop has ended.
    // Release ownership at that boundary, not at the last Arc drop.
    pub(crate) fn end_session(&self) {
        self.stopping.set(true);
        self.interrupt_recovery();
        self.owned_source.take();
    }

    pub fn is_stopping(&self) -> bool {
        self.stopping.get()
    }

    pub fn spawn(&self, work: impl std::future::Future<Output = ()> + 'static) {
        if self.stopping.get() {
            return;
        }
        let mut tasks = self.tasks.borrow_mut();
        tasks.retain(|task| !task.is_finished());
        tasks.push(tokio::task::spawn_local(work));
    }

    pub async fn stop(&self) {
        self.stopping.set(true);
        let tasks = std::mem::take(&mut *self.tasks.borrow_mut());
        for task in &tasks {
            task.abort();
        }
        for task in tasks {
            let _ = task.await;
        }
    }
}

impl Drop for MemoryJobs {
    fn drop(&mut self) {
        for task in self.tasks.get_mut() {
            task.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reopening_a_source_reserves_the_queue_while_the_last_worker_finishes() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.lock");
        let consumer = MemoryJobs::default();
        let worker = consumer
            .claim_source(path.clone(), false)
            .unwrap()
            .unwrap()
            .try_worker()
            .unwrap()
            .unwrap();
        let reopened = MemoryJobs::default();
        let owner = reopened.claim_source(path.clone(), true).unwrap().unwrap();
        assert!(
            consumer
                .claim_source(path.clone(), false)
                .unwrap()
                .is_none()
        );
        assert!(owner.try_worker().unwrap().is_none());
        worker.mark_completed("checkpoint".into()).unwrap();
        drop(worker);
        assert!(owner.completed("checkpoint"));
        assert!(owner.try_worker().unwrap().is_some());
        drop(owner);
        reopened.end_session();
        assert!(consumer.claim_source(path, false).unwrap().is_some());
    }

    #[tokio::test]
    async fn shutdown_joins_cancellation_and_prevents_new_memory_work() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let jobs = MemoryJobs::default();
                let dropped = std::rc::Rc::new(Cell::new(false));
                struct Guard(std::rc::Rc<Cell<bool>>);
                impl Drop for Guard {
                    fn drop(&mut self) {
                        self.0.set(true);
                    }
                }
                let marker = dropped.clone();
                jobs.spawn(async move {
                    let _guard = Guard(marker);
                    std::future::pending::<()>().await;
                });
                tokio::task::yield_now().await;
                jobs.stop().await;
                assert!(
                    dropped.get(),
                    "the final save must follow cancellation cleanup"
                );
                jobs.spawn(async { panic!("memory work must not start during shutdown") });
                tokio::task::yield_now().await;
                jobs.stop().await;
            })
            .await;
    }
}
