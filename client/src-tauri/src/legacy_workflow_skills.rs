//! Reader for archived workspace skills and pre-upgrade automation bindings.
use std::path::{Path, PathBuf};

use serde::Deserialize;

pub(crate) const MAX_LIBRARY_BYTES: u64 = 16 * 1024 * 1024;
pub(crate) const DIRECTORY: &str = "workflow-library";
const SKILL_PREFIX: &str = "echo-workflow-";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LegacyBinding {
    workflow_id: String,
    version: u32,
    revision_digest: Option<String>,
}

#[derive(Deserialize)]
struct Draft {
    title: String,
    description: String,
    instructions: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Evaluation {
    model_id: String,
    cases: Vec<CaseResult>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaseResult {
    candidate_passed: bool,
}

#[derive(Deserialize)]
struct Version {
    number: u32,
    #[serde(flatten)]
    draft: Draft,
    evaluation: Option<Evaluation>,
    #[serde(default)]
    dismissed: bool,
}

#[derive(Deserialize)]
struct Workflow {
    id: String,
    versions: Vec<Version>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Library {
    workspace: Option<String>,
    #[serde(default)]
    shared_default: bool,
    workflows: Vec<Workflow>,
}

fn valid_id(id: &str) -> bool {
    id.len() == 36 && uuid::Uuid::parse_str(id).is_ok()
}

pub(crate) fn backup_library_identity(directory: &Path) -> Result<(Option<String>, bool), String> {
    let library = read_library(directory)?;
    Ok((library.workspace, library.shared_default))
}

pub(crate) fn backup_skill_matches(directory: &Path, id: &str) -> Result<bool, String> {
    let library = read_library(directory)?;
    let Some(workflow) = library.workflows.iter().find(|workflow| workflow.id == id) else {
        return Ok(false);
    };
    Ok(read_active(directory, workflow)?.is_some())
}

fn read_library(directory: &Path) -> Result<Library, String> {
    let path = directory.join("library.json");
    match std::fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Library::default()),
        Err(error) => return Err(format!("读取流程库失败：{error}")),
        Ok(_) => {}
    }
    let bytes = crate::shell_fs::read_regular_file_bounded(&path, MAX_LIBRARY_BYTES)?;
    let library: Library =
        serde_json::from_slice(&bytes).map_err(|error| format!("流程库内容无效：{error}"))?;
    if library
        .workflows
        .iter()
        .any(|workflow| !valid_id(&workflow.id))
    {
        return Err("流程库包含无效的流程标识".into());
    }
    Ok(library)
}

fn skill_path(directory: &Path, id: &str) -> PathBuf {
    directory
        .join("skills")
        .join(format!("{SKILL_PREFIX}{id}"))
        .join("SKILL.md")
}

fn render_skill(id: &str, version: &Version) -> String {
    // JSON strings are valid YAML scalars and cannot inject frontmatter fields.
    let description = serde_json::to_string(&format!(
        "{}。{}",
        version.draft.title, version.draft.description
    ))
    .expect("a string is always serializable");
    let title =
        serde_json::to_string(&version.draft.title).expect("a string is always serializable");
    format!(
        "---\nname: {SKILL_PREFIX}{id}\ndescription: {description}\nmetadata:\n  echoagent-workflow-title: {title}\nversion: \"{}\"\n---\n\n# {}\n\n{}\n",
        version.number, version.draft.title, version.draft.instructions,
    )
}

fn read_active(directory: &Path, workflow: &Workflow) -> Result<Option<u32>, String> {
    let path = skill_path(directory, &workflow.id);
    match std::fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("无法读取已启用版本：{error}")),
        Ok(_) => {
            let bytes = crate::shell_fs::read_regular_file_bounded(&path, 32 * 1024)?;
            Ok(workflow.versions.iter().find_map(|version| {
                (!version.dismissed && render_skill(&workflow.id, version).as_bytes() == bytes)
                    .then_some(version.number)
            }))
        }
    }
}

pub(crate) fn read_binding(
    home: &Path,
    cwd: &Path,
    binding: &LegacyBinding,
) -> Result<(String, String), String> {
    use echo_agent_core::prompt::skills::{workflow_library_workspace, workflow_skill_dir};
    use sha2::{Digest, Sha256};

    let exact = workflow_skill_dir(home, cwd);
    let directory = if exact.join("library.json").is_file() {
        exact
    } else {
        workflow_skill_dir(home, &workflow_library_workspace(cwd))
    };
    let library = read_library(&directory)?;
    let version = library
        .workflows
        .iter()
        .find(|workflow| workflow.id == binding.workflow_id)
        .and_then(|workflow| {
            workflow
                .versions
                .iter()
                .find(|version| version.number == binding.version && !version.dismissed)
        })
        .ok_or("找不到定时任务之前使用的流程版本")?;
    let evaluation = version
        .evaluation
        .as_ref()
        .filter(|report| {
            !report.cases.is_empty() && report.cases.iter().all(|case| case.candidate_passed)
        })
        .ok_or("定时任务之前使用的流程没有通过验证")?;
    let instructions = &version.draft.instructions;
    if binding.revision_digest.as_ref().is_some_and(|expected| {
        expected != &format!("{:x}", Sha256::digest(instructions.as_bytes()))
    }) {
        return Err("定时任务之前使用的流程内容已改变".into());
    }
    Ok((instructions.clone(), evaluation.model_id.clone()))
}
