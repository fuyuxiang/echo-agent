use std::fmt;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use echo_agent_tool_runtime::ToolError;

/// The host supplies verified bytes for a single read of a cached tool result.
/// Construction takes place in the trusted session runtime.
#[derive(Clone)]
pub struct ToolResultSnapshot {
    session: String,
    requested_path: PathBuf,
    canonical_path: PathBuf,
    contents: Arc<[u8]>,
}

tokio::task_local! {
    static TOOL_RESULT: ToolResultSnapshot;
}

impl ToolResultSnapshot {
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
        TOOL_RESULT.scope(self.clone(), read).await
    }
}

impl fmt::Debug for ToolResultSnapshot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ToolResultSnapshot")
            .field("session", &self.session)
            .field("requested_path", &self.requested_path)
            .finish_non_exhaustive()
    }
}

pub(crate) fn tool_result_contents(path: &Path) -> Result<Option<(PathBuf, Vec<u8>)>, ToolError> {
    TOOL_RESULT
        .try_with(|snapshot| {
            if snapshot.requested_path != path {
                return Err(ToolError::permission_denied(
                    "读取目标与已核验的工具结果不一致",
                ));
            }
            Ok(Some((
                snapshot.canonical_path.clone(),
                snapshot.contents.to_vec(),
            )))
        })
        .unwrap_or(Ok(None))
}
