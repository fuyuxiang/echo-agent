//! Experts / Assistants — read & write EchoAgent's agent definition files.
//!
//! EchoAgent discovers "agents" (subagent definitions — see
//! `echo-agent-core/src/discovery.rs`) by scanning:
//!   - project: `<cwd>/.echo-agent/agents/*.md` and `<cwd>/.claude/agents/*.md`
//!     (walking up to the git worktree root)
//!   - user: `~/.echo-agent/agents/*.md`
//!   - bundled: installed experts shipped as desktop resources
//!
//! Each file is markdown with YAML frontmatter (the `AgentDefinition` fields
//! from `echo-agent-core/src/config.rs:714`) plus a body used as the system
//! prompt. EchoAgent does NOT expose an `echo.agent/agents/*` ACP method, so we read and
//! write these files directly — there's no in-memory state to race with
//! (EchoAgent's file watcher picks up changes on its own).
//!
//! New primary sessions and group members use the same resolved ACP profile.
//! Primary-session snapshots are retained for restoration and continuation.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use echo_agent_tools::util::desktop_capabilities as catalog;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::desktop_capabilities::{self, BuiltinStatus};

mod organization;
pub(crate) use organization::{
    install_organization_expert, organization_expert_preview, OrganizationExpertContent,
    OrganizationExpertInventory,
};

const MAX_AGENT_FILE_BYTES: u64 = 1024 * 1024;
const MAX_AGENT_FILES: usize = 256;
const MAX_SCANNED_DIRECTORY_ENTRIES: usize = 1024;
const MAX_AGENT_NAME_CHARS: usize = 256;
const MAX_AGENT_DESCRIPTION_CHARS: usize = 4_096;
const MAX_AGENT_MODEL_TAGS: usize = 16;
const MAX_TRUSTED_LOCAL_AGENTS: usize = 512;

type ListedAgents = HashMap<String, (String, PathBuf)>;
static TRUSTED_LOCAL_AGENTS: OnceLock<Mutex<ListedAgents>> = OnceLock::new();
static AGENT_WRITES: Mutex<()> = Mutex::new(());

fn trusted_local_agents() -> &'static Mutex<ListedAgents> {
    TRUSTED_LOCAL_AGENTS.get_or_init(Default::default)
}

fn register_agent(trusted: &mut ListedAgents, agent: &AgentEntry) {
    let path = PathBuf::from(&agent.path);
    trusted.insert(
        agent.identity.clone(),
        (agent.name.clone(), path.canonicalize().unwrap_or(path)),
    );
}

fn remember_local_agents(agents: &[AgentEntry]) -> Result<(), String> {
    let mut trusted = trusted_local_agents()
        .lock()
        .map_err(|_| "本地专家授权状态已损坏".to_string())?;
    for agent in agents {
        if !trusted.contains_key(&agent.identity) && trusted.len() >= MAX_TRUSTED_LOCAL_AGENTS {
            return Err(format!(
                "本次运行最多加载 {MAX_TRUSTED_LOCAL_AGENTS} 个本地专家"
            ));
        }
        register_agent(&mut trusted, agent);
    }
    Ok(())
}

pub(crate) fn require_listed_local_expert(
    expert_id: &str,
    expert_name: &str,
    expert_path: &Path,
    avatar_local: Option<&str>,
) -> Result<crate::meta::ExpertBinding, String> {
    if avatar_local.is_some() {
        return Err("本地专家元数据与后端列表不一致".into());
    }
    let trusted = trusted_local_agents()
        .lock()
        .map_err(|_| "本地专家授权状态已损坏".to_string())?;
    let mut matches = trusted.iter().filter(|(id, (name, _))| {
        name == expert_name && (expert_id == expert_name || *id == expert_id)
    });
    let Some((stable_id, (_, path))) = matches.next() else {
        return Err("本地专家尚未由后端列表加载".into());
    };
    let actual = expert_path
        .canonicalize()
        .unwrap_or_else(|_| expert_path.to_path_buf());
    if matches.next().is_some() || path != &actual {
        return Err("本地专家尚未由后端列表加载".into());
    }
    Ok(crate::meta::ExpertBinding {
        expert_id: stable_id.clone(),
        expert_name: expert_name.to_string(),
        source: "local".into(),
        avatar_local: None,
    })
}

/// One agent definition, as surfaced to the UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEntry {
    /// Agent name (from frontmatter `name`, falling back to the file stem).
    pub name: String,
    /// Short description (frontmatter `description`).
    #[serde(default)]
    pub description: Option<String>,
    /// Where the file lives: "user", "project", or "bundled".
    pub scope: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub desktop_builtin: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) builtin_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) builtin_status: Option<BuiltinStatus>,
    #[serde(default)]
    pub identity: String,
    /// Absolute path to the `.md` file.
    pub path: String,
    /// Full file contents (frontmatter + body), for the editor view.
    pub raw: String,
    /// Avatar preset index (1-20). Mirrors EchoAgent's CreateColleagueDialog
    /// avatar presets. Stored in frontmatter as `avatar: <n>`. 0/None = use
    /// the name-initial fallback.
    #[serde(default)]
    pub avatar: Option<u32>,
    /// Model capability tags: subset of ["default", "multimodal", "reasoning"].
    /// Stored in frontmatter as `model_tags: [a, b]` (comma-separated also ok).
    /// Used by the assistant card to show capability badges.
    #[serde(default)]
    pub model_tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<String>,
}

/// Parsed YAML frontmatter (only the fields we display). Unknown keys are
/// ignored — `AgentDefinition` has ~30 fields, we only need a few for the UI.
#[derive(Debug, Default, Deserialize)]
struct AgentFrontmatter {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    avatar: Option<u32>,
    #[serde(default)]
    model_tags: Vec<String>,
    #[serde(default)]
    skills: Vec<String>,
}

fn user_agents_dir() -> PathBuf {
    crate::paths::echo_agent_home_dir().join("agents")
}

fn resolve_user_agent_path(path: &str) -> Result<PathBuf, String> {
    let root = user_agents_dir();
    std::fs::create_dir_all(&root).map_err(|e| format!("create agents dir: {e}"))?;
    let root = root
        .canonicalize()
        .map_err(|e| format!("resolve agents dir: {e}"))?;
    let requested = PathBuf::from(path);
    if std::fs::symlink_metadata(&requested)
        .map(|metadata| metadata.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("拒绝访问符号链接 Agent 文件".into());
    }
    let candidate = requested
        .canonicalize()
        .map_err(|e| format!("resolve agent path: {e}"))?;
    if candidate.parent() != Some(root.as_path())
        || candidate.extension().and_then(|value| value.to_str()) != Some("md")
    {
        return Err("拒绝访问用户 Agent 目录之外的路径".into());
    }
    Ok(candidate)
}

fn read_agent_file(path: &Path) -> Result<String, String> {
    // Keep the directory scan's symlink check, but enforce it again at open:
    // another process can replace the entry between canonicalization and read.
    let bytes = crate::shell_fs::read_regular_file_bounded(path, MAX_AGENT_FILE_BYTES).map_err(
        |error| {
            if error.contains("安全上限") {
                format!(
                    "Agent 定义不能超过 {} MB",
                    MAX_AGENT_FILE_BYTES / 1024 / 1024
                )
            } else {
                format!("read {}: {error}", path.display())
            }
        },
    )?;
    String::from_utf8(bytes).map_err(|error| format!("Agent 定义不是有效 UTF-8：{error}"))
}

/// User-scope agents directory used by the local team collaboration tools.
pub fn user_agents_dir_pub() -> PathBuf {
    user_agents_dir()
}

/// Missing directories mean no experts; every real I/O failure remains visible.
fn scan_dir_all(dir: &Path, scope: &str) -> Result<Vec<AgentEntry>, String> {
    let mut out = Vec::new();
    let root = match dir.canonicalize() {
        Ok(root) => root,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(error) => return Err(format!("读取专家目录 {} 失败：{error}", dir.display())),
    };
    let entries =
        std::fs::read_dir(dir).map_err(|e| format!("读取专家目录 {} 失败：{e}", dir.display()))?;
    let mut paths = Vec::new();
    for (index, entry) in entries.enumerate() {
        if index >= MAX_SCANNED_DIRECTORY_ENTRIES {
            return Err("专家目录条目过多，请整理后重试".into());
        }
        let entry = entry.map_err(|e| format!("读取专家目录条目失败：{e}"))?;
        let kind = entry
            .file_type()
            .map_err(|e| format!("读取专家文件类型失败：{e}"))?;
        if !kind.is_file()
            || kind.is_symlink()
            || entry.path().extension().and_then(|e| e.to_str()) != Some("md")
        {
            continue;
        }
        let path = entry
            .path()
            .canonicalize()
            .map_err(|e| format!("读取专家路径失败：{e}"))?;
        if path.parent() == Some(root.as_path()) {
            paths.push(path);
        }
    }
    paths.sort();
    for path in paths {
        out.push(read_agent_entry(&path, scope, None)?);
    }
    Ok(out)
}

fn read_agent_entry(
    path: &Path,
    scope: &str,
    builtin_id: Option<String>,
) -> Result<AgentEntry, String> {
    let raw = read_agent_file(path)?;
    let fm = parse_frontmatter(&raw);
    let name = fm
        .name
        .or_else(|| {
            path.file_stem()
                .and_then(|name| name.to_str())
                .map(String::from)
        })
        .unwrap_or_else(|| "unnamed".into());
    let identity = agent_identity(path, builtin_id.as_deref());
    Ok(AgentEntry {
        name,
        description: fm.description,
        scope: scope.into(),
        desktop_builtin: builtin_id.is_some(),
        builtin_id,
        builtin_status: None,
        identity,
        path: path.to_string_lossy().into_owned(),
        avatar: fm.avatar,
        model_tags: fm.model_tags,
        skills: fm.skills,
        raw,
    })
}

fn agent_identity(path: &Path, builtin_id: Option<&str>) -> String {
    if let Some(builtin_id) = builtin_id {
        return format!("builtin:{builtin_id}");
    }
    use sha2::{Digest, Sha256};
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let digest = Sha256::digest(canonical.to_string_lossy().as_bytes());
    format!("local:{digest:x}")
}

fn scan_dir(dir: &Path, scope: &str) -> Result<Vec<AgentEntry>, String> {
    let mut entries = scan_dir_all(dir, scope)?;
    entries.truncate(MAX_AGENT_FILES);
    Ok(entries)
}

pub(crate) fn desktop_expert_catalog() -> Result<Vec<AgentEntry>, String> {
    let Some(root) = catalog::root() else {
        return Ok(Vec::new());
    };
    let mut entries = Vec::new();
    for expert in catalog::experts() {
        let path = root.join(&expert.path);
        if catalog::catalog_path(&path).is_none() {
            continue;
        }
        let entry = read_agent_entry(&path, "bundled", Some(expert.id.clone()))?;
        if entry.name != expert.name {
            return Err(format!("内置专家定义与发布清单不一致：{}", path.display()));
        }
        entries.push(entry);
    }
    Ok(entries)
}

/// Extract the YAML frontmatter block (`---\n...\n---`) and parse the few
/// fields we care about. Returns defaults if the block is absent or malformed
/// — we never fail the whole scan on one bad file.
fn parse_frontmatter(raw: &str) -> AgentFrontmatter {
    let raw = raw.trim_start();
    if !raw.starts_with("---") {
        return AgentFrontmatter::default();
    }
    // Skip the opening `---` line.
    let after_open = match raw.find('\n') {
        Some(i) => &raw[i + 1..],
        None => return AgentFrontmatter::default(),
    };
    // Find the closing `---` on its own line.
    let end = after_open
        .find("\n---")
        .or_else(|| after_open.find("\r\n---"));
    let block = match end {
        Some(i) => &after_open[..i],
        None => return AgentFrontmatter::default(),
    };
    // Minimal YAML parse: only `key: value` lines for the fields we display.
    // We avoid pulling in a YAML crate for this — the agent frontmatter we
    // care about is flat and simple. `model_tags` may appear as
    // `model_tags: [a, b]` (inline array) or `model_tags: a, b` (csv).
    let mut fm = AgentFrontmatter::default();
    for line in block.lines() {
        if line.chars().next().is_some_and(char::is_whitespace) {
            continue;
        }
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let k = k.trim();
        let v = v.trim();
        match k {
            "name" => {
                let parsed = parse_scalar(v);
                if !parsed.is_empty() {
                    fm.name = Some(parsed);
                }
            }
            "description" => {
                let parsed = parse_scalar(v);
                if !parsed.is_empty() {
                    fm.description = Some(parsed);
                }
            }
            "avatar" => {
                if let Ok(n) = v.parse::<u32>() {
                    fm.avatar = Some(n);
                }
            }
            "model_tags" => {
                let list = if v.starts_with('[') && v.ends_with(']') {
                    // Inline YAML array: strip brackets, split on comma.
                    v[1..v.len() - 1]
                        .split(',')
                        .map(|s| s.trim().trim_matches('"').trim_matches('\'').to_string())
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                } else if v.is_empty() {
                    Vec::new()
                } else {
                    // CSV form.
                    v.split(',')
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                };
                fm.model_tags = list;
            }
            _ => {}
        }
    }
    // Runtime owns YAML semantics (including block scalars); nested advanced
    // keys must never overwrite the displayed top-level identity.
    if let Ok(definition) = echo_agent_core::AgentDefinition::parse(raw) {
        fm.name = Some(definition.name);
        fm.description = Some(definition.description);
        fm.skills = definition.skills;
    }
    fm
}

/// List every agent definition visible to the desktop catalog.
///
/// Runtime discovery still has a name-based effective definition for legacy
/// task dispatch. The desktop expert picker must expose each file separately so
/// an explicitly selected project, user, or bundled definition can be used even
/// when another definition has the same display name.
fn collect_agents(cwd: Option<&str>) -> Result<Vec<AgentEntry>, String> {
    if let Some(cwd) = cwd {
        let root = Path::new(cwd);
        let desktop_root = catalog::root().map(|root| root.join("agents"));
        let project_dirs = echo_agent_core::discovery::project_agent_dirs(Some(root)).0;
        let mut agents = Vec::new();
        for directory in &project_dirs {
            agents.extend(scan_dir_all(directory, "project")?);
        }
        for directory in echo_agent_core::discovery::agent_scan_directories(root) {
            if project_dirs.iter().any(|project| project == &directory)
                || desktop_root.as_ref() == Some(&directory)
            {
                continue;
            }
            let scope = if directory
                .parent()
                .and_then(Path::file_name)
                .and_then(|name| name.to_str())
                == Some("bundled")
            {
                "bundled"
            } else {
                "user"
            };
            agents.extend(scan_dir_all(&directory, scope)?);
        }
        agents.extend(desktop_expert_catalog()?);
        let mut seen_paths = HashSet::new();
        agents.retain(|agent| seen_paths.insert(agent.path.clone()));
        agents.truncate(MAX_AGENT_FILES + catalog::experts().len());
        return Ok(agents);
    }
    let mut out = scan_dir(&user_agents_dir(), "user")?;
    out.extend(desktop_expert_catalog()?);
    Ok(out)
}

pub(crate) fn team_agents() -> Result<Vec<AgentEntry>, String> {
    collect_agents(None)
}

pub(crate) fn project_chat_expert(
    cwd: Option<&str>,
    name: &str,
    path: &str,
) -> Result<AgentEntry, String> {
    let expected = Path::new(path)
        .canonicalize()
        .map_err(|_| "专家定义已不存在，请重新选择")?;
    collect_agents(cwd)?
        .into_iter()
        .find(|agent| {
            agent.name == name
                && Path::new(&agent.path)
                    .canonicalize()
                    .is_ok_and(|actual| actual == expected)
        })
        .ok_or_else(|| "请选择当前项目可用的专家定义".into())
}

pub(crate) fn require_runtime_identity(
    name: &str,
    expected: &Path,
    cwd: &Path,
) -> Result<(), String> {
    if !catalog::is_available(expected) {
        if catalog::catalog_path(expected).is_none() {
            return Err(format!("所选内置专家“{name}”已不可用，请重新选择"));
        }
        return Err(format!("内置专家“{name}”尚未安装，请从专家目录安装后重试"));
    }
    let expected = expected
        .canonicalize()
        .map_err(|_| format!("专家“{name}”定义已不存在，请重新选择"))?;
    let definition = echo_agent_core::AgentDefinition::from_file(&expected)
        .map_err(|_| format!("专家“{name}”定义已损坏，请重新选择"))?;
    if definition.name != name {
        return Err(format!("专家“{name}”定义已变更，请重新选择"));
    }
    if catalog::catalog_path(&expected).is_none()
        && !echo_agent_core::discovery::agent_scan_directories(cwd)
            .into_iter()
            .filter_map(|directory| directory.canonicalize().ok())
            .any(|directory| expected.parent() == Some(directory.as_path()))
    {
        return Err(format!("专家“{name}”不属于当前可用的专家目录"));
    }
    Ok(())
}

pub(crate) fn require_expert_snapshot(
    cwd: &Path,
    name: &str,
    path: &str,
    expected_raw: &str,
) -> Result<(), String> {
    require_runtime_identity(name, Path::new(path), cwd)?;
    if read_agent_file(Path::new(path))? != expected_raw {
        return Err("专家配置已更新，请重新选择后发送；本次消息尚未发送".into());
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct ExpertReference {
    id: String,
    name: String,
}

/// Reject stale project references instead of silently delegating to a new
/// definition with the same display name.
#[tauri::command]
pub fn agents_validate_references(
    access: State<'_, crate::shell_fs::FilesystemAccess>,
    cwd: String,
    references: Vec<ExpertReference>,
) -> Result<(), String> {
    let cwd = access.require_workspace(&cwd)?;
    if references.len() > MAX_AGENT_FILES {
        return Err("项目专家引用过多".into());
    }
    for reference in references {
        if !Path::new(&reference.id).is_absolute() {
            return Err(format!(
                "项目专家“{}”是旧版引用，请移除后重新选择",
                reference.name
            ));
        }
        require_runtime_identity(&reference.name, Path::new(&reference.id), &cwd)?;
    }
    Ok(())
}

pub(crate) fn agent_definition_name(path: &Path) -> Result<String, String> {
    let raw = read_agent_file(path)?;
    parse_frontmatter(&raw)
        .name
        .or_else(|| {
            path.file_stem()
                .and_then(|stem| stem.to_str())
                .map(str::to_owned)
        })
        .ok_or_else(|| "专家定义缺少名称".into())
}

#[tauri::command]
pub fn agents_list(
    access: State<'_, crate::shell_fs::FilesystemAccess>,
    cwd: Option<String>,
    include_builtin_catalog: Option<bool>,
) -> Result<Vec<AgentEntry>, String> {
    let cwd = match cwd.filter(|value| !value.trim().is_empty()) {
        Some(value) => Some(
            access
                .require_workspace(&value)?
                .to_string_lossy()
                .into_owned(),
        ),
        None => None,
    };
    list_agents(cwd.as_deref(), include_builtin_catalog.unwrap_or(false))
}

fn list_agents(
    cwd: Option<&str>,
    include_builtin_catalog: bool,
) -> Result<Vec<AgentEntry>, String> {
    let mut agents = collect_agents(cwd)?;
    remember_local_agents(&agents)?;
    let installations = desktop_capabilities::installations()?;
    for agent in agents.iter_mut().filter(|agent| agent.builtin_id.is_some()) {
        let installed = catalog::catalog_path(Path::new(&agent.path))
            .is_some_and(|path| installations.contains(&path));
        agent.builtin_status = Some(if installed {
            BuiltinStatus::Installed
        } else {
            BuiltinStatus::NotInstalled
        });
    }
    if !include_builtin_catalog {
        agents.retain(|agent| {
            agent.builtin_id.is_none()
                || agent
                    .builtin_status
                    .is_some_and(|status| matches!(status, BuiltinStatus::Installed))
        });
    }
    Ok(agents)
}

pub fn markdown_body(raw: &str) -> String {
    let trimmed = raw.trim_start();
    let mut lines = trimmed.split_inclusive('\n');
    if lines.next().map(str::trim) != Some("---") {
        return raw.trim().to_string();
    }
    let mut offset = trimmed.find('\n').map_or(trimmed.len(), |at| at + 1);
    for line in lines {
        offset += line.len();
        if line.trim() == "---" {
            return trimmed[offset..].trim().to_owned();
        }
    }
    raw.trim().to_string()
}

/// Merge only the fields owned by the simple editor. Native YAML parsing uses
/// the same semantics as Runtime, including quoted keys, aliases and CRLF.
/// Invalid originals are never replaced by a fresh template.
#[tauri::command]
pub fn agents_merge_definition(
    original_raw: String,
    generated_raw: String,
) -> Result<String, String> {
    merge_expert_definition(&original_raw, &generated_raw)
}

fn definition_yaml(raw: &str) -> Result<serde_yaml::Mapping, String> {
    if raw.len() as u64 > MAX_AGENT_FILE_BYTES {
        return Err("专家配置不能超过1MB，原配置未修改".into());
    }
    echo_agent_core::AgentDefinition::parse(raw)
        .map_err(|error| format!("无法安全合并专家配置，原配置未修改：{error}"))?;
    let content = raw
        .trim_start()
        .strip_prefix("---")
        .ok_or("专家配置缺少 frontmatter")?;
    let close = content.find("\n---").ok_or("专家配置缺少结束标记")?;
    serde_yaml::from_str(&content[..close])
        .map_err(|error| format!("无法安全读取专家配置，原配置未修改：{error}"))
}

fn merge_expert_definition(original: &str, generated: &str) -> Result<String, String> {
    let mut mapping = definition_yaml(original)?;
    let mut replacement = definition_yaml(generated)?;
    for field in ["name", "description", "avatar", "model_tags"] {
        let key = serde_yaml::Value::String(field.into());
        mapping.remove(&key);
        if let Some(value) = replacement.remove(&key) {
            mapping.insert(key, value);
        }
    }
    let yaml = serde_yaml::to_string(&mapping).map_err(|error| error.to_string())?;
    let result = format!("---\n{yaml}---\n\n{}", markdown_body(generated));
    echo_agent_core::AgentDefinition::parse(&result)
        .map_err(|error| format!("合并后的专家配置无效，原配置未修改：{error}"))?;
    Ok(result)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpertSettings {
    pub model: String,
    pub skills: Vec<String>,
    pub tools: Vec<String>,
    pub disallowed_tools: Vec<String>,
    pub discover_skills: bool,
    pub inherit_skills: bool,
    pub mcp_servers: Option<Vec<String>>,
    pub mcp_inheritance: echo_agent_core::config::McpInheritance,
}

#[tauri::command]
pub fn agents_definition_settings(raw: String) -> Result<ExpertSettings, String> {
    definition_yaml(&raw)?;
    let def = echo_agent_core::AgentDefinition::parse(&raw).map_err(|e| e.to_string())?;
    Ok(ExpertSettings {
        model: def.model.to_string(),
        skills: def.skills,
        tools: def.tools,
        disallowed_tools: def.disallowed_tools,
        discover_skills: def.discover_skills,
        inherit_skills: def.inherit_skills,
        mcp_servers: def
            .mcp_servers
            .into_iter()
            .map(|server| match server {
                echo_agent_core::config::McpServerRef::Named(name) => Some(name),
                _ => None, // Preserve inline configurations; this editor only owns references.
            })
            .collect(),
        mcp_inheritance: def.mcp_inheritance,
    })
}

#[tauri::command]
pub fn agents_configure_definition(
    raw: String,
    settings: ExpertSettings,
) -> Result<String, String> {
    let mut mapping = definition_yaml(&raw)?;
    let values = serde_yaml::to_value(&settings).map_err(|e| e.to_string())?;
    for (key, value) in values.as_mapping().ok_or("专家能力配置无效")? {
        if key.as_str() == Some("mcpServers") && value.is_null() {
            continue;
        }
        mapping.insert(key.clone(), value.clone());
    }
    let yaml = serde_yaml::to_string(&mapping).map_err(|e| e.to_string())?;
    let result = format!("---\n{yaml}---\n\n{}", markdown_body(&raw));
    echo_agent_core::AgentDefinition::parse(&result).map_err(|e| e.to_string())?;
    Ok(result)
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpertSelection {
    pub model_override: Option<String>,
    pub name: String,
    pub path: String,
    pub raw: String,
}

/// One resolver for primary experts and expert-group members. Session policy
/// and memory namespaces are supplied by the host, never by a portable expert.
pub(crate) fn resolve_profile(
    raw: &str,
    fallback: &str,
    override_model: Option<&str>,
) -> Result<(serde_json::Value, String), String> {
    let mut def = echo_agent_core::AgentDefinition::parse(raw).map_err(|e| e.to_string())?;
    let model = override_model
        .map(str::to_owned)
        .unwrap_or_else(|| match &def.model {
            echo_agent_core::config::ModelOverride::Override(model) => model.clone(),
            _ => fallback.to_string(),
        });
    def.model = Default::default();
    def.memory = None;
    def.permission_mode = Default::default();
    // Host services are session infrastructure, rather than portable expert
    // connectors. Keep their explicit references when connector inheritance is
    // restricted; availability and authorization remain controlled by the host.
    for name in crate::mcp::APP_MANAGED_MCP_SERVERS {
        if !def.mcp_servers.iter().any(|entry| {
            matches!(entry,
            echo_agent_core::config::McpServerRef::Named(existing) if existing == name)
        }) {
            def.mcp_servers
                .push(echo_agent_core::config::McpServerRef::Named(name.into()));
        }
    }
    let prompt = def.prompt_body.clone().unwrap_or_default();
    let mut profile = serde_json::to_value(def).map_err(|e| e.to_string())?;
    profile["promptBody"] = serde_json::json!(prompt);
    Ok((profile, model))
}

fn snapshot_path(session_id: &str) -> Result<PathBuf, String> {
    uuid::Uuid::parse_str(session_id).map_err(|_| "专家快照会话 ID 无效")?;
    Ok(crate::paths::echo_agent_home_dir()
        .join("expert-snapshots")
        .join(format!("{session_id}.md")))
}
pub(crate) fn save_session_definition(session_id: &str, raw: &str) -> Result<(), String> {
    definition_yaml(raw)?;
    crate::paths::write_private_file(&snapshot_path(session_id)?, raw.as_bytes())
        .map_err(|e| e.to_string())
}
pub(crate) fn remove_session_definition(session_id: &str) -> Result<(), String> {
    if uuid::Uuid::parse_str(session_id).is_err() {
        return Ok(());
    }
    match std::fs::remove_file(snapshot_path(session_id)?) {
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(())
        }
        result => result.map_err(|error| error.to_string()),
    }
}
pub(crate) fn copy_session_definition(source: &str, target: &str) -> Result<(), String> {
    if uuid::Uuid::parse_str(source).is_err() {
        return Ok(());
    }
    let path = snapshot_path(source)?;
    if path.exists()
        && !snapshot_path(target)?
            .try_exists()
            .map_err(|e| e.to_string())?
    {
        save_session_definition(
            target,
            &std::fs::read_to_string(path).map_err(|e| e.to_string())?,
        )?;
    }
    Ok(())
}
pub(crate) fn session_profile(session_id: &str) -> Result<Option<serde_json::Value>, String> {
    if uuid::Uuid::parse_str(session_id).is_err() {
        return Ok(None);
    }
    let path = snapshot_path(session_id)?;
    if !path.exists() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    definition_yaml(&raw)?;
    Ok(Some(resolve_profile(&raw, "inherit", None)?.0))
}

#[cfg(test)]
mod expert_capability_tests {
    use super::*;
    const RAW: &str = "---\nname: Reviewer\ndescription: Interface review\nmodel: expert-model\nskills: [traceability]\ntools: [read_file]\ndisallowedTools: [shell]\ndiscoverSkills: false\nmcpServers: [repository]\nmcpInheritance: none\nfuture:\n  retained: true\n---\nReview with evidence.";

    #[test]
    fn bundled_experts_reference_shipped_skill_packages() {
        use echo_agent_tools::implementations::skills::{discovery, types::SkillScope};

        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/desktop-capabilities");
        let packages = discovery::find_skill_paths(&root);
        let skills = discovery::parse_skill_files(
            packages
                .iter()
                .map(|path| (path.clone(), SkillScope::Bundled))
                .collect(),
        );
        let skill_names: HashSet<_> = skills.iter().map(|skill| skill.name.as_str()).collect();
        assert_eq!(packages.len(), skill_names.len());
        assert!(skills.iter().all(|skill| skill.display_name.is_some()));
        assert!(skill_names.contains("echo-meeting-minutes"));

        let agents = scan_dir_all(&root.join("agents"), "bundled").unwrap();
        let catalog: serde_json::Value =
            serde_json::from_str(include_str!("../../src/lib/builtin-capabilities.json")).unwrap();
        let catalog = catalog["experts"].as_object().unwrap();
        let shipped: HashSet<_> = agents.iter().map(|agent| agent.name.as_str()).collect();
        let indexed: HashSet<_> = catalog.keys().map(String::as_str).collect();
        assert_eq!(shipped, indexed);
        for agent in agents {
            let definition = echo_agent_core::AgentDefinition::parse(&agent.raw).unwrap();
            assert!(!markdown_body(&agent.raw).is_empty());
            assert_eq!(agent.name, definition.name);
            assert_eq!(agent.skills, definition.skills);
            assert!(!definition.skills.is_empty(), "{}", agent.name);
            assert!(catalog[agent.name.as_str()]["examples"]
                .as_array()
                .is_some_and(|examples| !examples.is_empty()));
            for skill in &definition.skills {
                assert!(definition.discover_skills);
                assert!(
                    skill_names.contains(skill.as_str()),
                    "{}: {skill}",
                    agent.name
                );
            }
        }
    }

    #[test]
    fn primary_and_group_profiles_use_the_same_capabilities_and_explicit_model_precedence() {
        let (primary, model) = resolve_profile(RAW, "project-model", None).unwrap();
        let (group, override_model) =
            resolve_profile(RAW, "project-model", Some("group-model")).unwrap();
        assert_eq!(model, "expert-model");
        assert_eq!(override_model, "group-model");
        assert_eq!(primary, group);
        assert_eq!(primary["skills"], serde_json::json!(["traceability"]));
        assert_eq!(primary["tools"], serde_json::json!(["read_file"]));
        assert!(primary["mcpServers"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!("repository")));
        assert!(primary["mcpServers"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!(crate::team_mcp::MCP_SERVER_NAME)));
        assert_eq!(primary["mcpInheritance"], "none");
        assert_eq!(primary["discoverSkills"], false);
        assert_eq!(primary["promptBody"], "Review with evidence.");
        assert!(primary["memory"].is_null());
    }

    #[test]
    fn capability_editor_preserves_unknown_fields_and_the_instruction_body() {
        let mut settings = agents_definition_settings(RAW.into()).unwrap();
        settings.model = "inherit".into();
        settings.skills.push("acceptance".into());
        let updated = agents_configure_definition(RAW.into(), settings).unwrap();
        assert_eq!(
            definition_yaml(&updated).unwrap()["future"]["retained"],
            true
        );
        assert_eq!(markdown_body(&updated), "Review with evidence.");
        let (profile, model) = resolve_profile(&updated, "project-model", None).unwrap();
        assert_eq!(model, "project-model");
        assert_eq!(
            profile["skills"],
            serde_json::json!(["traceability", "acceptance"])
        );
    }
}

/// Fetch a single agent file's full contents.
#[tauri::command]
pub fn agents_get(path: String) -> Result<String, String> {
    let safe = resolve_user_agent_path(&path)?;
    read_agent_file(&safe)
}

/// Create a user-scope agent without overwriting an existing definition.
/// Updates use `agents_update` with an exact path and expected original bytes.
/// The caller supplies the full markdown body (frontmatter + prompt).
#[tauri::command]
pub fn agents_save(name: String, raw: String) -> Result<AgentEntry, String> {
    save_agent_at(&user_agents_dir(), &name, raw, None)
}

/// Update an exact definition using optimistic concurrency. Display-name
/// changes keep the file identity stable: one atomic replace, no delete-old gap.
#[tauri::command]
pub fn agents_update(
    path: String,
    expected_raw: String,
    raw: String,
) -> Result<AgentEntry, String> {
    let path = resolve_user_agent_path(&path)?;
    let name = parse_frontmatter(&raw).name.ok_or("专家定义缺少名称")?;
    save_agent_at(&user_agents_dir(), &name, raw, Some((&path, &expected_raw)))
}

fn save_agent_at(
    root: &Path,
    name: &str,
    raw: String,
    previous: Option<(&Path, &str)>,
) -> Result<AgentEntry, String> {
    save_agent_with_registry_at(
        root,
        name,
        raw,
        previous,
        trusted_local_agents(),
        MAX_TRUSTED_LOCAL_AGENTS,
    )
}

fn save_agent_with_registry_at(
    root: &Path,
    name: &str,
    raw: String,
    previous: Option<(&Path, &str)>,
    registry: &Mutex<ListedAgents>,
    registry_limit: usize,
) -> Result<AgentEntry, String> {
    let _guard = AGENT_WRITES.lock().map_err(|_| "专家存储锁已损坏")?;
    // Only a blank name is rejected. The slug is derived separately and always
    // resolves to something writable, so a valid display name in any script
    // (e.g. "代码专家") can be saved.
    if name.trim().is_empty() {
        return Err("助理名称不能为空".into());
    }
    if name.chars().count() > MAX_AGENT_NAME_CHARS {
        return Err(format!("助理名称不能超过 {MAX_AGENT_NAME_CHARS} 个字符"));
    }
    let safe_name = slug_for_agent(name);
    if raw.len() as u64 > MAX_AGENT_FILE_BYTES {
        return Err("Agent 定义不能超过 1 MB".into());
    }
    let dir = root.to_path_buf();
    std::fs::create_dir_all(&dir).map_err(|e| format!("create agents dir: {e}"))?;
    if std::fs::symlink_metadata(&dir)
        .map_err(|e| e.to_string())?
        .file_type()
        .is_symlink()
    {
        return Err("专家目录不能是符号链接".into());
    }
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(".write.lock"))
        .map_err(|e| e.to_string())?;
    lock.lock_exclusive().map_err(|e| e.to_string())?;
    let root = dir.canonicalize().map_err(|e| e.to_string())?;
    let mut path = previous
        .map(|(path, _)| path.to_path_buf())
        .unwrap_or_else(|| root.join(format!("{safe_name}.md")));
    let fm = parse_frontmatter(&raw);
    if fm.name.as_deref() != Some(name.trim()) || name.chars().any(char::is_control) {
        return Err("专家名称与定义不一致或含控制字符".into());
    }
    // The parser also validates advanced fields retained by the editor.
    echo_agent_core::AgentDefinition::parse(&raw).map_err(|e| format!("专家配置无效：{e}"))?;
    if let Some((original, expected)) = previous {
        if original.parent() != Some(root.as_path()) || read_agent_file(original)? != expected {
            return Err("专家配置已被其他操作修改，请重新打开后再保存".into());
        }
    }
    let existing_agents = scan_dir_all(&root, "user")?;
    // Display names are intentionally not unique. The file path and the
    // resulting stable identity distinguish definitions with the same name.
    if previous.is_none() && existing_agents.len() >= MAX_AGENT_FILES {
        return Err(format!(
            "最多保存 {MAX_AGENT_FILES} 个本地专家，请整理后重试；已有配置未修改"
        ));
    }
    // Hold the registry reservation through publication. Any fallible lock or
    // capacity check happens before disk commit; a saved file must not be
    // reported as failed only because its UI binding cannot be remembered.
    let mut trusted = registry.lock().map_err(|_| "本地专家授权状态已损坏")?;
    let replacing = previous.is_some() && trusted.contains_key(&agent_identity(&path, None));
    if !replacing && trusted.len() >= registry_limit {
        return Err(format!(
            "本次运行最多加载 {registry_limit} 个本地专家；已有配置未修改"
        ));
    }
    // A stable file may retain its old name after a display rename. Reusing
    // that old display name creates a new identity rather than replacing it.
    if previous.is_none() && path.exists() {
        path = root.join(format!("{safe_name}--{}.md", uuid::Uuid::now_v7()));
    }
    if previous.is_some() {
        crate::paths::write_private_file(&path, raw.as_bytes())?;
    } else {
        // Publish complete bytes with an exclusive hard-link. Unlike rename,
        // this cannot overwrite an existing file, even across processes.
        let staged = root.join(format!(".new-{}.tmp", uuid::Uuid::now_v7()));
        crate::paths::write_private_file(&staged, raw.as_bytes())?;
        let published = std::fs::hard_link(&staged, &path);
        let _ = std::fs::remove_file(&staged);
        published
            .map_err(|e| format!("创建专家失败（同名文件可能已存在），已有配置未修改：{e}"))?;
    }
    let fm = parse_frontmatter(&raw);
    let entry = AgentEntry {
        // Fall back to the caller's display name, never the slug: the slug is a
        // filename detail and showing it would surface "dai-ma-zhuan-jia"-style
        // stems (or a hash) in the UI.
        name: fm.name.unwrap_or_else(|| name.trim().to_string()),
        description: fm.description,
        scope: "user".into(),
        desktop_builtin: false,
        builtin_id: None,
        builtin_status: None,
        identity: agent_identity(&path, None),
        path: path.to_string_lossy().into_owned(),
        avatar: fm.avatar,
        model_tags: fm.model_tags.clone(),
        skills: fm.skills,
        raw,
    };
    register_agent(&mut trusted, &entry);
    Ok(entry)
}

/// Delete an agent file by path.
#[tauri::command]
pub fn agents_delete(path: String) -> Result<(), String> {
    let _guard = AGENT_WRITES.lock().map_err(|_| "专家存储锁已损坏")?;
    let safe = resolve_user_agent_path(&path)?;
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(safe.parent().unwrap().join(".write.lock"))
        .map_err(|e| e.to_string())?;
    lock.lock_exclusive().map_err(|e| e.to_string())?;
    let id = agent_identity(&safe, None);
    let mut registry = trusted_local_agents()
        .lock()
        .map_err(|_| "本地专家授权状态已损坏")?;
    std::fs::remove_file(&safe).map_err(|e| format!("delete {}: {e}", safe.display()))?;
    registry.remove(&id);
    Ok(())
}

/// Build a starter agent markdown body from a name/description/system prompt.
/// Exposed as a command so the frontend's "create assistant" form can render a
/// preview before saving. Optional `avatar` (1-20) and `model_tags`
/// (Vec<String>) are written to frontmatter so the UI can render the avatar
/// preset and capability badges.
#[tauri::command]
pub fn agents_template(
    name: String,
    description: String,
    system_prompt: String,
    avatar: Option<u32>,
    model_tags: Option<Vec<String>>,
) -> Result<String, String> {
    if name.trim().is_empty() {
        return Err("助理名称不能为空".into());
    }
    if name.chars().count() > MAX_AGENT_NAME_CHARS {
        return Err(format!("助理名称不能超过 {MAX_AGENT_NAME_CHARS} 个字符"));
    }
    if description.chars().count() > MAX_AGENT_DESCRIPTION_CHARS {
        return Err(format!(
            "助理描述不能超过 {MAX_AGENT_DESCRIPTION_CHARS} 个字符"
        ));
    }
    if system_prompt.len() as u64 > MAX_AGENT_FILE_BYTES {
        return Err("Agent 提示词不能超过 1 MB".into());
    }
    if avatar.is_some_and(|value| !(1..=20).contains(&value)) {
        return Err("头像编号必须在 1 到 20 之间".into());
    }
    if let Some(tags) = model_tags.as_ref() {
        if tags.len() > MAX_AGENT_MODEL_TAGS
            || tags
                .iter()
                .any(|tag| !matches!(tag.as_str(), "default" | "multimodal" | "reasoning"))
        {
            return Err("模型能力标签无效".into());
        }
    }
    // Write the display name verbatim (quoted), not the filename slug: this
    // field is what the UI lists and what Runtime name resolution matches on, so
    // slugging it here silently renamed every non-ASCII assistant and broke the
    // automation prompt lookup.
    let mut fm = format!(
        "---\nname: {}\ndescription: {}\n",
        yaml_scalar(name.trim()),
        yaml_scalar(&description)
    );
    if let Some(a) = avatar {
        fm.push_str(&format!("avatar: {a}\n"));
    }
    if let Some(tags) = model_tags.as_ref().filter(|t| !t.is_empty()) {
        // Inline YAML array form.
        let joined: Vec<String> = tags.iter().map(|t| format!("{t:?}")).collect();
        fm.push_str(&format!("model_tags: [{}]\n", joined.join(", ")));
    }
    fm.push_str("---\n\n");
    fm.push_str(system_prompt.trim());
    fm.push('\n');
    if fm.len() as u64 > MAX_AGENT_FILE_BYTES {
        return Err("Agent 定义不能超过 1 MB".into());
    }
    Ok(fm)
}

/// Longest slug we will write, in bytes. Well under the 255-byte per-component
/// limit of ext4/APFS/NTFS once `.md` and a dedupe suffix are appended.
const MAX_SLUG_BYTES: usize = 120;

/// Characters that are unsafe in a path component on Windows or POSIX.
fn is_unsafe_filename_char(c: char) -> bool {
    matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        || c.is_control()
        || c.is_whitespace()
}

/// Derive a filesystem-safe slug from an agent's display name.
///
/// This deliberately preserves non-ASCII letters (CJK included) instead of
/// stripping them: every filesystem we target stores UTF-8 filenames, and the
/// old `[a-z0-9-]`-only rule reduced a purely Chinese name such as "代码专家"
/// to the empty string, which made saving it impossible. Only genuinely unsafe
/// path characters are folded to `-`.
///
/// Returns an empty string when nothing usable survives (e.g. a name made
/// entirely of punctuation); callers must supply their own fallback rather than
/// writing a file with no stem — see [`slug_for_agent`].
fn sanitize_name(name: &str) -> String {
    let mut slug = String::new();
    let mut pending_dash = false;
    for ch in name.trim().chars() {
        // Fold separators and unsafe characters into a single `-` so
        // "产品经理 （副本）" does not become a run of dashes.
        if is_unsafe_filename_char(ch) || ch == '-' || ch == '.' {
            pending_dash = !slug.is_empty();
            continue;
        }
        let lowered = ch.to_lowercase().next().unwrap_or(ch);
        if slug.len() + lowered.len_utf8() + usize::from(pending_dash) > MAX_SLUG_BYTES {
            break;
        }
        if pending_dash {
            slug.push('-');
            pending_dash = false;
        }
        slug.push(lowered);
    }
    // Never hand back `.`/`..`-like stems, which are not valid filenames.
    slug.trim_matches('-').to_string()
}

/// Short stable hash used to name agents whose display name yields no slug.
fn fallback_slug(name: &str) -> String {
    // FNV-1a: tiny, dependency-free, and stable across runs so re-saving the
    // same name overwrites its own file instead of piling up duplicates.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in name.trim().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("agent-{hash:016x}")
}

/// Filename stem for an agent, guaranteed non-empty for any non-blank name.
fn slug_for_agent(name: &str) -> String {
    let slug = sanitize_name(name);
    if slug.is_empty() {
        fallback_slug(name)
    } else {
        slug
    }
}

/// Escape a display name for a single-line YAML scalar value.
///
/// Quoting is what lets a name containing `:` or `#` survive a round trip, and
/// it must stay symmetric with [`parse_scalar`].
fn yaml_scalar(value: &str) -> String {
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace(['\n', '\r'], " ");
    format!("\"{escaped}\"")
}

/// Read a single-line YAML scalar: unwrap one layer of matching quotes and undo
/// the escaping applied by [`yaml_scalar`]. Unquoted legacy values pass through
/// unchanged, so agent files written before quoting still parse.
fn parse_scalar(value: &str) -> String {
    let value = value.trim();
    let quote = match value.chars().next() {
        Some(q @ ('"' | '\'')) if value.len() >= 2 && value.ends_with(q) => q,
        // Unquoted (or unbalanced): take it literally, matching the old parser.
        _ => return value.to_string(),
    };
    let inner = &value[1..value.len() - 1];
    if quote == '\'' {
        // YAML single-quoted style has no backslash escapes.
        return inner.replace("''", "'");
    }
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            // Covers the `\\` and `\"` pairs that yaml_scalar emits.
            Some(other) => out.push(other),
            None => out.push('\\'),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_expert_list_tracks_installation_and_workspace_overrides() {
        const TEST: &str =
            "agents_store::tests::builtin_expert_list_tracks_installation_and_workspace_overrides";
        const CHILD: &str = "ECHO_EXPERT_CATALOG_LIST_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let home = tempfile::tempdir().unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .env(CHILD, "1")
                .env("ECHO_AGENT_HOME", home.path())
                .env("ECHO_AGENT_REVIEW_ISOLATED", "1")
                .args(["--exact", TEST, "--nocapture"])
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }

        const NAME: &str = "汇报 PPT 制作";
        const ID: &str = "presentation-production";
        let resources =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/desktop-capabilities");
        desktop_capabilities::register(resources, None).unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let cwd = Some(workspace.path().to_str().unwrap());
        let builtin = |cwd| {
            let rows: Vec<_> = list_agents(cwd, true)
                .unwrap()
                .into_iter()
                .filter(|agent| agent.builtin_id.as_deref() == Some(ID))
                .collect();
            assert_eq!(rows.len(), 1, "{rows:?}");
            rows.into_iter().next().unwrap()
        };

        for cwd in [None, cwd] {
            assert!(matches!(
                builtin(cwd).builtin_status,
                Some(BuiltinStatus::NotInstalled)
            ));
            assert!(list_agents(cwd, false)
                .unwrap()
                .iter()
                .all(|agent| agent.name != NAME));
        }

        use desktop_capabilities::BuiltinKind;
        desktop_capabilities::update(BuiltinKind::Expert, NAME, true).unwrap();
        for cwd in [None, cwd] {
            let installed = builtin(cwd);
            assert!(matches!(
                installed.builtin_status,
                Some(BuiltinStatus::Installed)
            ));
            require_runtime_identity(NAME, Path::new(&installed.path), workspace.path()).unwrap();
        }

        let project_agents = workspace.path().join(".echo-agent/agents");
        std::fs::create_dir_all(&project_agents).unwrap();
        let override_path = project_agents.join(format!("{NAME}.md"));
        std::fs::write(
            &override_path,
            format!("---\nname: {NAME}\ndescription: 项目定义\n---\n项目指令"),
        )
        .unwrap();
        let bundled = builtin(cwd);
        assert!(matches!(
            bundled.builtin_status,
            Some(BuiltinStatus::Installed)
        ));
        assert!(matches!(
            builtin(None).builtin_status,
            Some(BuiltinStatus::Installed)
        ));
        let rows = list_agents(cwd, true).unwrap();
        let project = rows
            .iter()
            .find(|agent| agent.name == NAME && agent.scope == "project")
            .unwrap();
        assert!(project.builtin_id.is_none() && project.builtin_status.is_none());
        require_runtime_identity(NAME, Path::new(&project.path), workspace.path()).unwrap();
        require_runtime_identity(NAME, Path::new(&bundled.path), workspace.path()).unwrap();

        std::fs::remove_file(override_path).unwrap();
        assert!(matches!(
            builtin(cwd).builtin_status,
            Some(BuiltinStatus::Installed)
        ));

        let user_path = user_agents_dir().join(format!("{NAME}.md"));
        std::fs::create_dir_all(user_path.parent().unwrap()).unwrap();
        std::fs::write(
            &user_path,
            format!("---\nname: {NAME}\ndescription: 用户定义\n---\n用户指令"),
        )
        .unwrap();
        let bundled = builtin(None);
        assert!(matches!(
            bundled.builtin_status,
            Some(BuiltinStatus::Installed)
        ));
        let rows = list_agents(None, true).unwrap();
        let user = rows
            .iter()
            .find(|agent| agent.name == NAME && agent.scope == "user")
            .unwrap();
        require_runtime_identity(NAME, Path::new(&user.path), workspace.path()).unwrap();
        require_runtime_identity(NAME, Path::new(&bundled.path), workspace.path()).unwrap();
        std::fs::remove_file(user_path).unwrap();

        desktop_capabilities::update(BuiltinKind::Expert, NAME, false).unwrap();
        assert!(matches!(
            builtin(cwd).builtin_status,
            Some(BuiltinStatus::NotInstalled)
        ));
    }

    #[test]
    fn markdown_body_uses_first_complete_frontmatter_delimiter() {
        for delimiter in ["---\r\n", "---   \n", " ---\n"] {
            assert_eq!(
                markdown_body(&format!("---\r\nname: 技能\r\n{delimiter}FIRST\n---\nLAST")),
                "FIRST\n---\nLAST"
            );
        }
        assert_eq!(markdown_body("---\nname: a\n---"), "");
        assert_eq!(markdown_body("plain\n---\nend"), "plain\n---\nend");
    }

    #[test]
    fn editor_merge_preserves_advanced_yaml_across_quotes_crlf_and_delimiter_spaces() {
        let original = "---\r\n\"name\": Old\r\n'description': old\r\nmodel: custom-model\r\ntools: [read_file]\r\navatar: 1\r\nmodel_tags: [reasoning]\r\nfuture:\r\n  nested: [a, b]\r\n---   \r\nold prompt";
        let generated = agents_template(
            "New".into(),
            "new description".into(),
            "new prompt".into(),
            None,
            None,
        )
        .unwrap();
        let merged = merge_expert_definition(original, &generated).unwrap();
        let before = definition_yaml(original).unwrap();
        let after = definition_yaml(&merged).unwrap();
        for key in ["model", "tools", "future"] {
            assert_eq!(before[key], after[key]);
        }
        assert_eq!(after["name"].as_str(), Some("New"));
        assert_eq!(after["description"].as_str(), Some("new description"));
        assert!(!after.contains_key(serde_yaml::Value::String("avatar".into())));
        assert!(!after.contains_key(serde_yaml::Value::String("model_tags".into())));
        assert_eq!(markdown_body(&merged), "new prompt");
    }

    #[test]
    fn editor_merge_retains_alias_values_and_rejects_unreadable_originals() {
        let original = "---\nname: Old\ndescription: &description original\nfuture: { retained: *description }\n---\nold";
        let generated =
            agents_template("New".into(), "changed".into(), "new".into(), None, None).unwrap();
        let merged = merge_expert_definition(original, &generated).unwrap();
        assert_eq!(
            definition_yaml(&merged).unwrap()["future"]["retained"].as_str(),
            Some("original")
        );
        for invalid in [
            "no frontmatter",
            "---\nname: incomplete",
            "---\nname: A\nname: B\n---\nbody",
        ] {
            assert!(merge_expert_definition(invalid, &generated).is_err());
        }
        assert!(merge_expert_definition(original, "broken template").is_err());
    }

    #[test]
    fn registry_capacity_failure_precedes_any_expert_file_commit() {
        let home = tempfile::tempdir().unwrap();
        let registry = Mutex::new(ListedAgents::new());
        let original =
            agents_template("Known".into(), "test".into(), "original".into(), None, None).unwrap();
        let known = save_agent_with_registry_at(home.path(), "Known", original, None, &registry, 1)
            .unwrap();
        let raw =
            agents_template("New".into(), "test".into(), "unsaved".into(), None, None).unwrap();
        let error =
            save_agent_with_registry_at(home.path(), "New", raw, None, &registry, 1).unwrap_err();
        assert!(error.contains("本次运行最多加载 1 个本地专家"), "{error}");
        assert_eq!(scan_dir(home.path(), "user").unwrap().len(), 1);
        let path = Path::new(&known.path);
        assert_eq!(read_agent_file(path).unwrap(), known.raw);
        assert!(!home.path().join("new.md").exists());
        let raw =
            agents_template("Known".into(), "test".into(), "saved".into(), None, None).unwrap();
        let updated = save_agent_with_registry_at(
            home.path(),
            "Known",
            raw.clone(),
            Some((path, &known.raw)),
            &registry,
            1,
        )
        .unwrap();
        assert_eq!(updated.identity, known.identity);
        assert_eq!(read_agent_file(path).unwrap(), raw);
        assert_eq!(registry.lock().unwrap().len(), 1);
        let renamed = agents_template(
            "Renamed".into(),
            "test".into(),
            "changed".into(),
            None,
            None,
        )
        .unwrap();
        save_agent_with_registry_at(
            home.path(),
            "Renamed",
            renamed.clone(),
            Some((path, &updated.raw)),
            &registry,
            1,
        )
        .unwrap();
        assert!(save_agent_with_registry_at(
            home.path(),
            "Known",
            updated.raw.clone(),
            Some((path, &updated.raw)),
            &registry,
            1
        )
        .is_err());
        let rows = registry.lock().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[&known.identity].0, "Renamed");
        assert_eq!(read_agent_file(path).unwrap(), renamed);
    }

    #[test]
    fn advanced_yaml_nested_identity_does_not_replace_top_level_fields() {
        let raw = "---\nname: Visible Expert\ndescription: |\n  multi-line description\ncustom_future_field:\n  name: nested-value\n  description: nested-description\n---\nActual prompt";
        let parsed = parse_frontmatter(raw);
        assert_eq!(parsed.name.as_deref(), Some("Visible Expert"));
        assert!(parsed
            .description
            .unwrap()
            .contains("multi-line description"));
    }

    #[test]
    fn runtime_binding_rejects_changed_or_rebound_file_identity() {
        let workspace = tempfile::tempdir().unwrap();
        let cwd = workspace.path().canonicalize().unwrap();
        let root = cwd.join(".echo-agent/agents");
        std::fs::create_dir_all(&root).unwrap();
        let raw = agents_template(
            "controlled-fixture-expert".into(),
            "test".into(),
            "snapshot".into(),
            None,
            None,
        )
        .unwrap();
        let path = root.join("stable.md");
        std::fs::write(&path, &raw).unwrap();
        assert!(require_expert_snapshot(
            &cwd,
            "controlled-fixture-expert",
            path.to_str().unwrap(),
            &raw
        )
        .is_ok());
        assert!(require_expert_snapshot(
            &cwd,
            "controlled-fixture-expert",
            path.to_str().unwrap(),
            "outdated"
        )
        .is_err());
        let other = root.join("other.md");
        std::fs::write(
            &other,
            raw.replace("controlled-fixture-expert", "other-expert"),
        )
        .unwrap();
        assert!(require_runtime_identity("controlled-fixture-expert", &other, &cwd).is_err());
        std::fs::write(
            &path,
            raw.replace("controlled-fixture-expert", "renamed-fixture-expert"),
        )
        .unwrap();
        assert!(require_runtime_identity("controlled-fixture-expert", &path, &cwd).is_err());
        assert!(require_runtime_identity("renamed-fixture-expert", &path, &cwd).is_ok());
    }

    #[test]
    fn expert_create_and_rename_do_not_overwrite_and_reject_stale_updates() {
        let home = tempfile::tempdir().unwrap();
        let raw = agents_template(
            "Alpha".into(),
            "original".into(),
            "Keep original".into(),
            None,
            None,
        )
        .unwrap();
        let first = save_agent_at(home.path(), "Alpha", raw.clone(), None).unwrap();
        let duplicate = save_agent_at(home.path(), "Alpha", raw.clone(), None).unwrap();
        assert_ne!(duplicate.path, first.path);
        let beta_raw = agents_template(
            "Beta".into(),
            "other".into(),
            "Keep beta".into(),
            None,
            None,
        )
        .unwrap();
        let beta = save_agent_at(home.path(), "Beta", beta_raw.clone(), None).unwrap();
        let renamed_beta = save_agent_at(
            home.path(),
            "Beta",
            beta_raw.clone(),
            Some((Path::new(&first.path), &raw)),
        )
        .unwrap();
        assert_eq!(renamed_beta.path, first.path);
        assert_eq!(std::fs::read_to_string(&first.path).unwrap(), beta_raw);
        assert_eq!(std::fs::read_to_string(&beta.path).unwrap(), beta.raw);
        let renamed = agents_template(
            "Renamed".into(),
            "new".into(),
            "New prompt".into(),
            None,
            None,
        )
        .unwrap();
        assert!(save_agent_at(
            home.path(),
            "Renamed",
            renamed.clone(),
            Some((Path::new(&first.path), "stale"))
        )
        .is_err());
        let saved = save_agent_at(
            home.path(),
            "Renamed",
            renamed.clone(),
            Some((Path::new(&first.path), &beta_raw)),
        )
        .unwrap();
        assert_eq!(saved.path, first.path);
        assert_eq!(std::fs::read_to_string(&saved.path).unwrap(), renamed);
        let reused = save_agent_at(home.path(), "Alpha", raw.clone(), None).unwrap();
        assert_ne!(reused.path, saved.path);
        assert_eq!(std::fs::read_to_string(&saved.path).unwrap(), renamed);
    }

    #[test]
    fn expert_creation_allows_normalized_filename_collisions() {
        let home = tempfile::tempdir().unwrap();
        let raw = agents_template(
            "A B".into(),
            "original".into(),
            "Original".into(),
            None,
            None,
        )
        .unwrap();
        save_agent_at(home.path(), "A B", raw.clone(), None).unwrap();
        let conflicting =
            agents_template("A-B".into(), "new".into(), "New".into(), None, None).unwrap();
        let saved = save_agent_at(home.path(), "A-B", conflicting, None).unwrap();
        assert_ne!(saved.path, home.path().join("a-b.md").to_string_lossy());
        assert_eq!(
            std::fs::read_to_string(home.path().join("a-b.md")).unwrap(),
            raw
        );
    }

    #[test]
    fn cjk_names_keep_a_usable_slug() {
        // Regression: the old `[a-z0-9-]`-only rule emptied these, so saving a
        // Chinese-named assistant failed with "agent name must not be empty".
        assert_eq!(sanitize_name("代码专家"), "代码专家");
        assert_eq!(sanitize_name("产品经理（副本）"), "产品经理（副本）");
        assert!(!slug_for_agent("代码专家").is_empty());
    }

    #[test]
    fn mixed_and_ascii_names_normalize() {
        assert_eq!(sanitize_name("Code Reviewer"), "code-reviewer");
        assert_eq!(sanitize_name("数据分析 Pro"), "数据分析-pro");
        assert_eq!(sanitize_name("  spaced  out  "), "spaced-out");
    }

    #[test]
    fn unsafe_path_characters_are_folded() {
        assert_eq!(sanitize_name("a/b"), "a-b");
        assert_eq!(sanitize_name("../../etc/passwd"), "etc-passwd");
        assert_eq!(sanitize_name("a:b*c?d\"e<f>g|h"), "a-b-c-d-e-f-g-h");
        assert_eq!(sanitize_name(".."), "");
        assert_eq!(sanitize_name("."), "");
        // A slug can never reintroduce a path separator or traversal.
        for name in ["../x", "..", "a/../b", "C:\\x"] {
            let slug = slug_for_agent(name);
            assert!(!slug.is_empty());
            assert!(!slug.contains('/') && !slug.contains('\\') && slug != ".." && slug != ".");
        }
    }

    #[test]
    fn names_with_no_usable_slug_fall_back_to_a_stable_hash() {
        // Every character here is either unsafe or stripped, so the slug is
        // empty and the hash fallback is what keeps the save working.
        let slug = slug_for_agent("...");
        assert!(slug.starts_with("agent-"), "unexpected slug {slug:?}");
        // Stable across calls so re-saving overwrites rather than duplicating.
        assert_eq!(slug, slug_for_agent("..."));
        assert_ne!(slug, slug_for_agent("///"));
        // `!` is legal in a filename, so it must NOT be forced onto the fallback.
        assert_eq!(slug_for_agent("!!!"), "!!!");
    }

    #[test]
    fn slug_is_length_capped_on_a_char_boundary() {
        let slug = slug_for_agent(&"代".repeat(200));
        assert!(
            slug.len() <= MAX_SLUG_BYTES,
            "slug was {} bytes",
            slug.len()
        );
        // Truncation must not split a multi-byte char (String would panic).
        assert!(slug.chars().all(|c| c == '代'));
    }

    #[test]
    fn template_roundtrips_the_display_name_not_the_slug() {
        let raw = agents_template(
            "代码专家".into(),
            "帮忙审查代码".into(),
            "你是一名代码审查专家。".into(),
            Some(3),
            Some(vec!["default".into()]),
        )
        .expect("template");
        let fm = parse_frontmatter(&raw);
        assert_eq!(fm.name.as_deref(), Some("代码专家"));
        assert_eq!(fm.description.as_deref(), Some("帮忙审查代码"));
        assert_eq!(fm.avatar, Some(3));
        assert_eq!(fm.model_tags, vec!["default".to_string()]);
    }

    #[test]
    fn template_rejects_invalid_or_unbounded_metadata() {
        assert!(agents_template(
            "agent".into(),
            "description".into(),
            "prompt".into(),
            Some(21),
            None,
        )
        .is_err());
        assert!(agents_template(
            "agent".into(),
            "description".into(),
            "prompt".into(),
            None,
            Some(vec!["unknown".into()]),
        )
        .is_err());
        assert!(agents_template(
            "n".repeat(MAX_AGENT_NAME_CHARS + 1),
            "description".into(),
            "prompt".into(),
            None,
            None,
        )
        .is_err());
    }

    #[test]
    fn quoted_scalars_survive_special_characters() {
        // `:` and `#` in a name previously truncated or corrupted the value.
        for name in ["a: b", "say \"hi\"", "back\\slash", "tag#1", "中文: 值"] {
            let line = yaml_scalar(name);
            assert_eq!(parse_scalar(&line), name, "roundtrip failed for {name:?}");
        }
    }

    #[test]
    fn unquoted_legacy_frontmatter_still_parses() {
        let fm =
            parse_frontmatter("---\nname: legacy-agent\ndescription: old style\n---\n\nbody\n");
        assert_eq!(fm.name.as_deref(), Some("legacy-agent"));
        assert_eq!(fm.description.as_deref(), Some("old style"));
    }

    #[test]
    fn oversized_agent_file_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("too-large.md");
        std::fs::write(&path, vec![b'x'; MAX_AGENT_FILE_BYTES as usize + 1]).unwrap();
        assert!(read_agent_file(&path).unwrap_err().contains("不能超过"));
    }

    #[test]
    fn scan_propagates_real_read_failures_and_capacity_precedes_writes() {
        let dir = tempfile::tempdir().unwrap();
        assert!(scan_dir(&dir.path().join("absent"), "test")
            .unwrap()
            .is_empty());
        std::fs::write(dir.path().join("not-directory"), b"file").unwrap();
        assert!(scan_dir(&dir.path().join("not-directory"), "test").is_err());
        std::fs::write(dir.path().join("bad.md"), [0xff]).unwrap();
        assert!(scan_dir(dir.path(), "test").unwrap_err().contains("UTF-8"));
        std::fs::remove_file(dir.path().join("bad.md")).unwrap();
        for index in 0..=MAX_AGENT_FILES {
            std::fs::write(
                dir.path().join(format!("agent-{index:04}.md")),
                format!("---\nname: agent-{index:04}\n---\nbody"),
            )
            .unwrap();
        }
        let registry = Mutex::new(ListedAgents::new());
        let existing_name = format!("agent-{MAX_AGENT_FILES:04}");
        for name in [existing_name.as_str(), "new"] {
            let raw =
                agents_template(name.into(), "test".into(), "new".into(), None, None).unwrap();
            let error = save_agent_with_registry_at(
                dir.path(),
                name,
                raw,
                None,
                &registry,
                MAX_TRUSTED_LOCAL_AGENTS,
            )
            .unwrap_err();
            assert!(
                error.contains(&format!("最多保存 {MAX_AGENT_FILES} 个本地专家")),
                "{error}"
            );
        }
        let experts = scan_dir_all(dir.path(), "test").unwrap();
        assert_eq!(experts.len(), MAX_AGENT_FILES + 1);
        assert_eq!(markdown_body(&experts.last().unwrap().raw), "body");
        assert!(!dir.path().join("new.md").exists());
        assert!(registry.lock().unwrap().is_empty());
    }

    #[test]
    fn directory_scan_has_a_stable_file_count_limit() {
        let dir = tempfile::tempdir().unwrap();
        for index in 0..(MAX_AGENT_FILES + 5) {
            std::fs::write(
                dir.path().join(format!("agent-{index:04}.md")),
                format!("---\nname: agent-{index:04}\n---\nbody"),
            )
            .unwrap();
        }
        let agents = scan_dir(dir.path(), "test").unwrap();
        assert_eq!(agents.len(), MAX_AGENT_FILES);
        assert_eq!(agents.first().unwrap().name, "agent-0000");
        assert_eq!(agents.last().unwrap().name, "agent-0255");
    }

    #[cfg(unix)]
    #[test]
    fn directory_scan_does_not_follow_agent_symlinks() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(outside.path(), "---\nname: escaped\n---\nsecret").unwrap();
        symlink(outside.path(), dir.path().join("escaped.md")).unwrap();
        assert!(scan_dir(dir.path(), "test").unwrap().is_empty());
    }

    #[test]
    fn local_expert_binding_requires_a_backend_listed_exact_name() {
        let name = "security-test-local-expert";
        remember_local_agents(&[AgentEntry {
            name: name.into(),
            description: None,
            scope: "user".into(),
            desktop_builtin: false,
            builtin_id: None,
            builtin_status: None,
            identity: "local:test".into(),
            path: "/managed/agent.md".into(),
            raw: "prompt".into(),
            avatar: None,
            model_tags: Vec::new(),
            skills: Vec::new(),
        }])
        .unwrap();
        let path = Path::new("/managed/agent.md");
        assert_eq!(
            require_listed_local_expert(name, name, path, None)
                .unwrap()
                .expert_id,
            "local:test"
        );
        assert!(require_listed_local_expert(name, name, path, Some("/etc/passwd")).is_err());
        assert!(require_listed_local_expert(name, "forged name", path, None).is_err());
    }

    #[test]
    fn local_expert_bindings_distinguish_same_named_definitions() {
        let name = "security-test-duplicate-expert";
        let make = |identity: &str, path: &str| AgentEntry {
            name: name.into(),
            description: None,
            scope: "user".into(),
            desktop_builtin: false,
            builtin_id: None,
            builtin_status: None,
            identity: identity.into(),
            path: path.into(),
            raw: "prompt".into(),
            avatar: None,
            model_tags: Vec::new(),
            skills: Vec::new(),
        };
        remember_local_agents(&[
            make("local:first", "/project/agent.md"),
            make("local:second", "/user/agent.md"),
        ])
        .unwrap();
        let first = Path::new("/project/agent.md");
        let second = Path::new("/user/agent.md");
        assert!(require_listed_local_expert("local:first", name, first, None).is_ok());
        assert!(require_listed_local_expert("local:second", name, second, None).is_ok());
        assert!(require_listed_local_expert("local:first", name, second, None).is_err());
        assert!(require_listed_local_expert(name, name, first, None).is_err());
    }
}
