use std::path::{Path, PathBuf};

use super::super::storage::save_locked;
use anyhow::Context;

const ARTIFACT_DIR: &str = "web_fetch";
const MAX_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;

#[derive(Clone, Debug, Default)]
pub(super) struct WebFetchArtifactWriter;

impl WebFetchArtifactWriter {
    pub(super) async fn save(
        &self,
        session_folder: &Path,
        bytes: &[u8],
        extension: &str,
    ) -> anyhow::Result<PathBuf> {
        let dir = session_folder.join(ARTIFACT_DIR);
        tokio::fs::create_dir_all(&dir).await?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            tokio::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).await?;
        }

        let data = bytes.to_vec();
        let extension = extension.to_owned();
        tokio::task::spawn_blocking(move || save_locked(&dir, &data, &extension, MAX_TOTAL_BYTES))
            .await
            .context("spawn_blocking panicked")?
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::storage::ALLOCATION_FILE;
    use super::*;

    #[tokio::test]
    async fn allocation_recovers_malformed_state_and_failed_reservation() {
        let tmp = tempfile::tempdir().unwrap();
        let session = tmp.path().join("session");
        tokio::fs::create_dir_all(session.join(ARTIFACT_DIR))
            .await
            .unwrap();
        tokio::fs::write(session.join(ARTIFACT_DIR).join("5.txt"), b"existing")
            .await
            .unwrap();
        tokio::fs::write(session.join(ARTIFACT_DIR).join(ALLOCATION_FILE), b"torn")
            .await
            .unwrap();
        let writer = WebFetchArtifactWriter;

        assert!(
            writer
                .save(&session, b"failed", "missing/ext")
                .await
                .is_err()
        );
        let saved = writer.save(&session, b"recovered", "txt").await.unwrap();

        assert_eq!(saved.file_name().unwrap(), "7.txt");
        assert_eq!(
            tokio::fs::read_to_string(session.join(ARTIFACT_DIR).join(ALLOCATION_FILE))
                .await
                .unwrap(),
            "0000000007"
        );
    }

    #[tokio::test]
    async fn concurrent_writes_same_session_have_distinct_intact_files() {
        let tmp = tempfile::tempdir().unwrap();
        let writer = WebFetchArtifactWriter;
        let payload_a: &[u8] = b"payload from writer a";
        let payload_b: &[u8] = b"different payload from writer b";

        let (saved_a, saved_b) = tokio::join!(
            writer.save(tmp.path(), payload_a, "txt"),
            writer.save(tmp.path(), payload_b, "txt"),
        );
        let saved_a = saved_a.unwrap();
        let saved_b = saved_b.unwrap();

        assert_ne!(saved_a, saved_b);
        assert_eq!(tokio::fs::read(saved_a).await.unwrap(), payload_a);
        assert_eq!(tokio::fs::read(saved_b).await.unwrap(), payload_b);
    }
}
