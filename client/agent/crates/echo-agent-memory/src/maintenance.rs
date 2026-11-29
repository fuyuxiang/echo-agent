//! Session-owned embedding maintenance. Searches enqueue work without owning
//! its network lifetime; repeated requests for a database share one worker.
use std::{collections::HashMap, path::PathBuf, sync::Mutex, time::Duration};

use crate::{
    MemoryIndex, MemoryStorage,
    embedding::{ConfiguredEmbeddingProvider, EmbeddingProvider},
};
use tokio::{sync::watch, task::JoinHandle};

#[derive(Clone)]
struct Work {
    db: PathBuf,
    storage: MemoryStorage,
    provider: ConfiguredEmbeddingProvider,
    dimensions: usize,
}

struct Worker {
    updates: watch::Sender<Work>,
    task: JoinHandle<()>,
}

#[derive(Default)]
struct State {
    stopping: bool,
    workers: HashMap<PathBuf, Worker>,
}

/// Shared by a session's tool, injection and recovery backends. Dropping the
/// final owner aborts workers; shutdown also joins cancellation before disk ACK.
#[derive(Default)]
pub struct EmbeddingMaintenance(Mutex<State>);

impl EmbeddingMaintenance {
    pub fn schedule(
        &self,
        db: PathBuf,
        storage: MemoryStorage,
        provider: ConfiguredEmbeddingProvider,
        dimensions: usize,
    ) {
        let mut state = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if state.stopping {
            return;
        }
        let work = Work {
            db: db.clone(),
            storage,
            provider,
            dimensions,
        };
        if let Some(worker) = state.workers.get(&db)
            && !worker.task.is_finished()
        {
            worker.updates.send_replace(work);
            return;
        }
        let (updates, receiver) = watch::channel(work);
        let task = tokio::spawn(run(receiver));
        state.workers.insert(db, Worker { updates, task });
    }

    pub async fn shutdown(&self) {
        let workers = {
            let mut state = self.0.lock().unwrap_or_else(|error| error.into_inner());
            state.stopping = true;
            std::mem::take(&mut state.workers)
        };
        for worker in workers.values() {
            worker.task.abort();
        }
        for (_, worker) in workers {
            let _ = worker.task.await;
        }
    }
}

impl Drop for EmbeddingMaintenance {
    fn drop(&mut self) {
        let state = self.0.get_mut().unwrap_or_else(|error| error.into_inner());
        for worker in state.workers.values() {
            worker.task.abort();
        }
    }
}

async fn run(mut updates: watch::Receiver<Work>) {
    loop {
        let work = updates.borrow_and_update().clone();
        if let Some(delay) = run_pass(&work).await {
            // New text can be processed while an isolated input is deferred.
            // Service-wide backoff is read on each wake, including a restart.
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                changed = updates.changed() => { if changed.is_err() { return; } }
            }
        } else {
            if updates.changed().await.is_err() {
                return;
            }
        }
    }
}

async fn run_pass(work: &Work) -> Option<Duration> {
    if !work.storage.enabled() {
        return None;
    }
    const RETRY: Duration = Duration::from_secs(5);
    let fingerprint = work.provider.fingerprint();
    // No SQLite connection/reference crosses an await. Preserve a newer
    // model's dimensions and let fingerprint checks reject stale responses.
    let plan = (|| {
        let mut index = MemoryIndex::open_or_create_preserving_dimensions(
            &work.db,
            work.storage.clone(),
            Default::default(),
            work.dimensions,
        )?;
        let Some(pass) = index.try_embedding_pass() else {
            return Ok((None, Vec::new(), Some(RETRY)));
        };
        if matches!(&work.provider, ConfiguredEmbeddingProvider::Local(_))
            && work.db != work.storage.index_path()
        {
            // Build a new model/tokenizer generation beside the committed index.
            // Interrupted preparation leaves the previous keyword index usable.
            let files = work
                .storage
                .list_memory_files()
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            for path in index.all_indexed_paths()? {
                let path = std::path::PathBuf::from(path);
                if !path.is_file() || !work.storage.is_indexable_memory_file(&path) {
                    index.delete_path(&path)?;
                }
            }
            for file in files {
                index.reindex_file(&file, work.storage.classify_source(&file))?;
            }
            if !work.storage.enabled() {
                return Ok((None, Vec::new(), None));
            }
            work.storage
                .activate_index(&work.db)
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
        }
        index.ensure_embedding_fingerprint(&fingerprint)?;
        if let Some(delay) = index.embedding_service_delay(&fingerprint)? {
            return Ok((None, Vec::new(), Some(delay)));
        }
        Ok::<_, rusqlite::Error>((
            Some(pass),
            index.due_embedding_candidates()?,
            index.next_embedding_input_delay()?,
        ))
    })();
    let (_pass, candidates, mut delay) = match plan {
        Ok(plan) => plan,
        Err(error) => {
            tracing::warn!(target: crate::MEMORY_LOG_TARGET, %error, "memory maintenance index unavailable");
            return Some(RETRY);
        }
    };
    for batch in candidates.chunks(32) {
        let progress =
            crate::embedding_sync::embed_candidates(&work.storage, &work.provider, batch).await;
        let retry = progress.retry_needed;
        let committed = (|| {
            let index = MemoryIndex::open_or_create_preserving_dimensions(
                &work.db,
                work.storage.clone(),
                Default::default(),
                work.dimensions,
            )?;
            crate::embedding_sync::commit_embeddings(&index, &work.provider, progress);
            if retry {
                return Ok(Some(
                    index
                        .embedding_service_delay(&fingerprint)?
                        .unwrap_or(RETRY),
                ));
            }
            index.next_embedding_input_delay()
        })();
        match committed {
            Ok(next_delay) => delay = next_delay,
            Err(error) => {
                tracing::warn!(target: crate::MEMORY_LOG_TARGET, %error, "memory maintenance commit unavailable");
                return Some(RETRY);
            }
        }
        if retry {
            return delay;
        }
    }
    delay
}
