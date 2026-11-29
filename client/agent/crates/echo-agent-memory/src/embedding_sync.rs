//! Shared candidate selection for semantic index backfill.
//! Policy skips are normal: they must never poison a batch of allowed text.

use crate::{
    MemoryStorage,
    embedding::{EmbeddingInputRejected, EmbeddingProvider, MemoryPolicyError},
    index::EmbeddingCandidate,
};

#[derive(Default)]
pub(crate) struct EmbeddingSync {
    pub vectors: Vec<(EmbeddingCandidate, Vec<f32>)>,
    pub skipped: usize,
    pub retry_needed: bool,
    attempted: bool,
    service_failed: bool,
    rejected: Vec<EmbeddingCandidate>,
}

/// A later batch can finish after an earlier candidate was forgotten. Recheck
/// the whole pass while serialized with desktop edits, immediately at commit.
pub(crate) fn commit_embeddings(
    index: &crate::MemoryIndex,
    provider: &dyn EmbeddingProvider,
    progress: EmbeddingSync,
) -> usize {
    let Ok(_mutation) = crate::storage::memory_mutation_lock().lock() else {
        return 0;
    };
    let rules = match index.storage.recall_rules() {
        Ok(rules) => rules,
        Err(MemoryPolicyError::Disabled) => return 0,
        Err(error) => {
            tracing::warn!(target: crate::MEMORY_LOG_TARGET, %error, "cannot commit embeddings without current memory policy");
            return 0;
        }
    };
    let fingerprint = provider.fingerprint();
    let mut count = 0;
    if progress.attempted
        && let Err(error) =
            index.record_embedding_service_result(&fingerprint, progress.service_failed)
    {
        tracing::warn!(target: crate::MEMORY_LOG_TARGET, %error, "failed to persist embedding service backoff");
    }
    for candidate in &progress.rejected {
        if rules.permits_candidate_with_config(
            std::path::Path::new(&candidate.path),
            &candidate.text,
            &candidate.chunk_config,
        ) && let Err(error) = index.defer_embedding_input(candidate, &fingerprint)
        {
            tracing::warn!(target: crate::MEMORY_LOG_TARGET, %error, "failed to defer rejected embedding input");
        }
    }
    for (candidate, vector) in progress.vectors {
        if !rules.permits_candidate_with_config(
            std::path::Path::new(&candidate.path),
            &candidate.text,
            &candidate.chunk_config,
        ) {
            continue;
        }
        match index.upsert_current_embedding(&candidate, &vector, &fingerprint) {
            Ok(true) => count += 1,
            Ok(false) => {}
            Err(error) => {
                tracing::warn!(target: crate::MEMORY_LOG_TARGET, %error, "failed to commit memory embedding")
            }
        }
    }
    count
}

// Own no SQLite reference across await: the search backend's future must be Send.
pub(crate) async fn embed_candidates(
    storage: &MemoryStorage,
    provider: &dyn EmbeddingProvider,
    candidates: &[EmbeddingCandidate],
) -> EmbeddingSync {
    let mut result = EmbeddingSync::default();
    let mut batches: std::collections::VecDeque<_> = candidates
        .chunks(provider.indexing_batch_size().max(1))
        .collect();
    let mut split_requests = 0;
    while let Some(batch) = batches.pop_front() {
        // A correction can land between selection and the provider's preflight.
        // Re-select this batch under fresh rules, without retrying denied text.
        for attempt in 0..3 {
            let rules = match storage.recall_rules() {
                Ok(rules) => rules,
                Err(MemoryPolicyError::Disabled) => return result,
                Err(error) => {
                    tracing::warn!(target: crate::MEMORY_LOG_TARGET, %error, "memory embedding policy unavailable; retaining candidates for retry");
                    result.retry_needed = true;
                    return result;
                }
            };
            let allowed: Vec<_> = batch
                .iter()
                .filter(|c| {
                    rules.permits_candidate_with_config(
                        std::path::Path::new(&c.path),
                        &c.text,
                        &c.chunk_config,
                    )
                })
                .collect();
            if allowed.is_empty() {
                result.skipped += batch.len();
                break;
            }
            let texts: Vec<_> = allowed.iter().map(|c| c.text.as_str()).collect();
            let permit = storage.request_permit_for_candidates(&allowed);
            match tokio::time::timeout(
                crate::EMBEDDING_BATCH_TIMEOUT,
                provider.embed_batch_with_policy(&texts, permit),
            )
            .await
            {
                Ok(Ok(vectors)) => {
                    result.attempted = true;
                    if let Err(error) = crate::embedding::validate_embedding_batch(
                        &vectors,
                        allowed.len(),
                        provider.dimensions(),
                    ) {
                        tracing::warn!(target: crate::MEMORY_LOG_TARGET, %error, "invalid memory embedding response; retaining candidates for retry");
                        result.retry_needed = true;
                        result.service_failed = true;
                        return result;
                    }
                    // Forgetting/disablement while HTTP is in flight also prevents commit.
                    let current_rules = match storage.recall_rules() {
                        Ok(rules) => rules,
                        Err(MemoryPolicyError::Disabled) => return result,
                        Err(_) => {
                            result.retry_needed = true;
                            return result;
                        }
                    };
                    result.skipped += batch.len() - allowed.len();
                    for (candidate, vector) in allowed.into_iter().zip(vectors) {
                        if current_rules.permits_candidate_with_config(
                            std::path::Path::new(&candidate.path),
                            &candidate.text,
                            &candidate.chunk_config,
                        ) {
                            result.vectors.push((candidate.clone(), vector));
                        } else {
                            result.skipped += 1;
                        }
                    }
                    break;
                }
                Ok(Err(error)) if error.downcast_ref::<MemoryPolicyError>().is_some() => {
                    if !matches!(
                        error.downcast_ref::<MemoryPolicyError>(),
                        Some(MemoryPolicyError::ContentVetoed)
                    ) {
                        result.retry_needed = matches!(
                            error.downcast_ref::<MemoryPolicyError>(),
                            Some(MemoryPolicyError::LedgerUnavailable(_))
                        );
                        tracing::debug!(target: crate::MEMORY_LOG_TARGET, %error, "memory embedding paused by live policy");
                        return result;
                    }
                    if attempt == 2 {
                        result.retry_needed = true;
                        tracing::debug!(target: crate::MEMORY_LOG_TARGET, "memory rules changed repeatedly; retaining current batch for retry");
                    }
                }
                Ok(Err(error)) if error.downcast_ref::<EmbeddingInputRejected>().is_some() => {
                    result.attempted = true;
                    if allowed.len() == 1 {
                        result.rejected.push(allowed[0].clone());
                        tracing::warn!(target: crate::MEMORY_LOG_TARGET, "embedding input rejected; deferring it while other chunks continue");
                    } else if split_requests < 12 {
                        split_requests += 2;
                        let middle = batch.len() / 2;
                        batches.push_front(&batch[middle..]);
                        batches.push_front(&batch[..middle]);
                    } else {
                        // A broad input failure is treated as service trouble
                        // once the number of diagnosis calls is exhausted.
                        result.retry_needed = true;
                        result.service_failed = true;
                        return result;
                    }
                    break;
                }
                Ok(Err(error)) => {
                    // Service failures stop the pass; continuing would multiply timeout costs.
                    tracing::warn!(target: crate::MEMORY_LOG_TARGET, %error, "memory embedding service failed; retaining remaining candidates for retry");
                    result.retry_needed = true;
                    result.attempted = true;
                    result.service_failed = true;
                    return result;
                }
                Err(_) => {
                    tracing::warn!(target: crate::MEMORY_LOG_TARGET, "memory embedding timed out; retaining remaining candidates for retry");
                    result.retry_needed = true;
                    result.attempted = true;
                    result.service_failed = true;
                    return result;
                }
            }
        }
    }
    if result.skipped > 0 {
        tracing::debug!(target: crate::MEMORY_LOG_TARGET, skipped = result.skipped, "memory candidates excluded by privacy policy");
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    struct RejectOne;

    #[async_trait::async_trait]
    impl EmbeddingProvider for RejectOne {
        async fn embed_batch(
            &self,
            texts: &[&str],
        ) -> Result<Vec<Vec<f32>>, Box<dyn std::error::Error>> {
            if texts.iter().any(|text| text.contains("rejected-input")) {
                return Err(EmbeddingInputRejected.into());
            }
            Ok(vec![vec![1.0, 0.0]; texts.len()])
        }

        fn model_name(&self) -> &str {
            "test-vector-space"
        }

        fn dimensions(&self) -> usize {
            2
        }
    }

    #[tokio::test]
    async fn a_rejected_input_does_not_discard_other_vectors_in_the_batch() {
        let temp = tempfile::tempdir().unwrap();
        let storage =
            MemoryStorage::with_paths(temp.path().join("global"), temp.path().join("workspace"));
        let inputs = ["first good input", "rejected-input", "last good input"];
        let items = inputs
            .into_iter()
            .enumerate()
            .map(|(i, text)| EmbeddingCandidate {
                id: i.to_string(),
                path: temp
                    .path()
                    .join(format!("input-{i}.md"))
                    .to_string_lossy()
                    .into_owned(),
                text: text.into(),
                hash: i.to_string(),
                chunk_config: Default::default(),
            })
            .collect::<Vec<_>>();

        let result = embed_candidates(&storage, &RejectOne, &items).await;
        assert!(!result.service_failed);
        assert!(!result.retry_needed);
        assert_eq!(result.rejected.len(), 1);
        assert_eq!(result.rejected[0].text, "rejected-input");
        assert_eq!(
            result
                .vectors
                .iter()
                .map(|(item, _)| item.id.as_str())
                .collect::<Vec<_>>(),
            ["0", "2"]
        );
    }
}
