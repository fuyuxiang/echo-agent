use std::fmt;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use echo_agent_tool_runtime::ToolError;

/// The host supplies verified bytes for a single read of a known document.
/// Construction takes place in the trusted session runtime.
#[derive(Clone)]
pub struct ReadSnapshot {
    session: String,
    requested_path: PathBuf,
    canonical_path: PathBuf,
    contents: Arc<[u8]>,
}

tokio::task_local! {
    static VERIFIED_READ: ReadSnapshot;
}

impl ReadSnapshot {
    pub fn new(
        session: String,
        requested_path: PathBuf,
        canonical_path: PathBuf,
        contents: Vec<u8>,
    ) -> Self {
        Self {
            session,
            requested_path,
            canonical_path,
            contents: contents.into(),
        }
    }

    pub fn matches(&self, session: &str, path: &Path) -> bool {
        self.session == session && self.requested_path == path
    }

    pub async fn scope<F: Future>(&self, read: F) -> F::Output {
        VERIFIED_READ.scope(self.clone(), read).await
    }
}

impl fmt::Debug for ReadSnapshot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReadSnapshot")
            .field("session", &self.session)
            .field("requested_path", &self.requested_path)
            .finish_non_exhaustive()
    }
}

pub(crate) fn verified_read_contents(path: &Path) -> Result<Option<(PathBuf, Vec<u8>)>, ToolError> {
    VERIFIED_READ
        .try_with(|snapshot| {
            if snapshot.requested_path != path {
                return Err(ToolError::permission_denied("读取目标与已核验的文件不一致"));
            }
            Ok(Some((
                snapshot.canonical_path.clone(),
                snapshot.contents.to_vec(),
            )))
        })
        .unwrap_or(Ok(None))
}
