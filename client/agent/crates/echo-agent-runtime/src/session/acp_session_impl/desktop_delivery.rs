use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub(super) struct DesktopDelivery {
    /// Inferred filenames are hints for observing changes, never file grants.
    pub paths: Vec<PathBuf>,
    /// Only a successful host-bound operation supplies a digest. A journal
    /// can require verification on resume, but never authorize another write.
    receipts: std::collections::BTreeMap<PathBuf, String>,
    #[serde(skip)]
    pub desktop: bool,
    pub declined: Option<String>,
    #[serde(skip)]
    pub verification_error: Option<String>,
    prompt_id: String,
    pub operation_scope: String,
    pub json_shape: Option<String>,
    workspace: PathBuf,
    completed: bool,
}

impl DesktopDelivery {
    pub(super) fn begin_turn(
        mut self,
        objective: &str,
        cwd: &Path,
        id: &str,
        parent: Option<&str>,
    ) -> Self {
        if self.completed
            || self.workspace != dunce::simplified(cwd)
            || self.prompt_id.is_empty()
            || parent != Some(self.prompt_id.as_str())
        {
            // Only a continuation explicitly bound to the preceding request
            // can carry completed writes. A new prompt must not be blocked by
            // a file the user edited or removed after an interruption.
            self.receipts.clear();
            self = self.begin(objective, cwd);
            self.operation_scope = id.to_owned();
        } else if self.operation_scope.is_empty() {
            self.operation_scope = self.prompt_id.clone();
        }
        self.prompt_id = id.to_owned();
        self.verification_error = None;
        self.desktop = true;
        self
    }

    pub(super) fn record_receipt(&mut self, path: &Path, result: &str) -> Result<(), &'static str> {
        let receipt: serde_json::Value =
            serde_json::from_str(result).map_err(|_| "无效的文件回执")?;
        let saved = Path::new(receipt["path"].as_str().ok_or("缺少文件路径")?);
        let digest = receipt["sha256"].as_str().ok_or("缺少文件摘要")?;
        if !path.starts_with(&self.workspace)
            || dunce::simplified(saved) != path
            || digest.len() != 64
            || !digest.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err("文件回执与实际操作不匹配");
        }
        self.receipts
            .insert(path.into(), digest.to_ascii_lowercase());
        Ok(())
    }

    pub(super) fn has_receipts(&self) -> bool {
        !self.receipts.is_empty()
    }

    /// An ordinary follow-up updates an unfinished task rather than erasing it.
    /// Explicit replacement outputs replace the old list; completed tasks expire.
    pub(super) fn begin(mut self, objective: &str, cwd: &Path) -> Self {
        let cwd = dunce::simplified(cwd);
        let instructions = instruction_text(objective).to_lowercase();
        let clauses: Vec<_> = instructions
            .split(['\n', '。', '；', ';', '，', ','])
            .map(str::trim)
            .collect();
        let reset = clauses.iter().any(|clause| {
            [
                "取消之前的任务",
                "取消原任务",
                "开始新任务",
                "新任务：",
                "新任务:",
                "cancel the previous task",
                "start a new task",
                "new task:",
            ]
            .iter()
            .any(|prefix| clause.starts_with(prefix))
        });
        if self.completed || self.workspace != cwd || reset {
            self = Self::default();
        }
        self.workspace = cwd.to_path_buf();
        self.desktop = true;
        self.declined = None;
        self.completed = false;
        let paths = requested_paths(objective, cwd);
        if !paths.is_empty() {
            let append = clauses.iter().any(|clause| {
                ["再交付", "同时交付", "另外交付", "追加交付", "also deliver"]
                    .iter()
                    .any(|prefix| clause.starts_with(prefix))
            });
            if !append {
                self.receipts.clear();
            }
            if append {
                for path in paths {
                    if !self.paths.contains(&path) {
                        self.paths.push(path);
                    }
                }
            } else {
                self.paths = paths;
            }
        } else if clauses.iter().any(|clause| {
            [
                "取消文件交付",
                "不再需要交付文件",
                "不再生成文件",
                "不用生成文件",
                "不要生成文件",
                "无需生成文件",
                "do not create files",
                "don't create files",
                "no files needed",
            ]
            .iter()
            .any(|prefix| clause.starts_with(prefix))
        }) {
            self.paths.clear();
            self.receipts.clear();
        }
        if let Some(shape) = requested_json(objective) {
            self.json_shape = Some(shape);
        } else if clauses.iter().any(|clause| {
            [
                "不再要求json",
                "不用json",
                "不要json",
                "改用自然语言",
                "改为自然语言",
                "无需json",
                "do not use json",
                "don't use json",
                "no json needed",
                "use plain text instead",
            ]
            .iter()
            .any(|prefix| clause.starts_with(prefix))
        }) {
            self.json_shape = None;
        }
        self
    }

    pub(super) fn complete(&mut self) {
        self.completed = true;
        self.json_shape = None;
    }

    pub(super) fn load(folder: &Path) -> Result<Self, String> {
        let path = folder.join("desktop-delivery.json");
        let metadata = match std::fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            other => other.map_err(|e| e.to_string())?,
        };
        if !metadata.is_file() || metadata.len() > 128 * 1024 {
            return Err("交付任务记录不是有效的普通文件或超过大小上限".into());
        }
        serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
            .map_err(|e| format!("交付任务记录无法恢复，原记录已保留：{e}"))
    }

    pub(super) fn save(&self, folder: &Path) -> Result<(), String> {
        use std::io::Write;
        std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
        let mut file = tempfile::NamedTempFile::new_in(folder).map_err(|e| e.to_string())?;
        let bytes = serde_json::to_vec(self).map_err(|e| e.to_string())?;
        if bytes.len() > 128 * 1024 {
            return Err("交付任务记录超过大小上限".into());
        }
        file.write_all(&bytes).map_err(|e| e.to_string())?;
        file.as_file().sync_all().map_err(|e| e.to_string())?;
        file.persist(folder.join("desktop-delivery.json"))
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

// Pasted examples and quoted source material must not become host-enforced
// delivery requirements. Only inspect the user's ordinary instruction lines.
fn instruction_text(objective: &str) -> String {
    let mut fence: Option<char> = None;
    objective
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim_start();
            let marker = if trimmed.starts_with("```") {
                Some('`')
            } else if trimmed.starts_with("~~~") {
                Some('~')
            } else {
                None
            };
            if let Some(marker) = marker {
                if fence == Some(marker) {
                    fence = None;
                } else if fence.is_none() {
                    fence = Some(marker);
                }
                return None;
            }
            (fence.is_none() && !trimmed.starts_with('>')).then_some(line)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn requested_json(objective: &str) -> Option<String> {
    static JSON: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let pattern = JSON.get_or_init(|| regex::Regex::new(
        r"(?i)^\s*(?:请|必须)?(?:仅|只)(?:输出|返回)(?:一个)?\s*JSON\s*(数组|对象)?|^\s*(?:please\s+)?(?:output|return)\s+only\s+(?:a\s+)?JSON\s*(array|object)?"
    ).expect("fixed strict JSON expression"));
    let instructions = instruction_text(objective);
    for clause in instructions.split(['\n', '。', '；', ';', '，']) {
        if let Some(capture) = pattern.captures(clause) {
            let suffix = &clause[capture.get(0).expect("matched JSON clause").end()..];
            if ["文件", "格式的文件", "file"]
                .iter()
                .any(|word| suffix.trim_start().to_lowercase().starts_with(word))
            {
                continue;
            }
            let shape = capture
                .get(1)
                .or_else(|| capture.get(2))
                .map(|m| m.as_str().to_lowercase())
                .unwrap_or_default();
            return Some(
                match shape.as_str() {
                    "数组" | "array" => "array",
                    "对象" | "object" => "object",
                    _ => "value",
                }
                .into(),
            );
        }
    }
    None
}

pub(super) fn valid_json(text: &str, shape: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(text).is_ok_and(|v| match shape {
        "array" => v.is_array(),
        "object" => v.is_object(),
        _ => true,
    })
}

/// Hints for the output panel in shared workspaces. Only scan a file list
/// immediately following an export instruction, never later source references.
/// These hints never enter permissions, completion gates or tool selection.
pub(super) fn requested_paths(objective: &str, cwd: &Path) -> Vec<PathBuf> {
    use std::sync::LazyLock;
    static ACTION: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
        r"(?ix)^\s*(?:[-*]\s*|[0-9]+[.)、]\s*)?(?:请|最终|必须|最后|完成后|并且|同时|另外|追加|然后|并|且|再|please\s+|also\s+)?\s*
        (?:(?:在|到)?(?:当前|本次|本)?(?:工作目录|工作区|任务目录|目录)(?:下|中|内)?\s*)?
        (?:交付|生成(?:文件)?|另存为?|输出(?:文件)?|保存为|导出为?|deliver\s+|save\s+as\s+|create\s+file\s+)\s*[:：]?\s*"
    ).unwrap()
    });
    static SAVE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"^\s*(?:请)?将(?:可编辑的)?(《[^《》]+》)保存到当前(?:工作目录|工作区)")
            .unwrap()
    });
    static FILE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r#"(?ix)^(?:《([^《》]+)》|“([^“”]+)”|"([^"]+)"|'([^']+)'|\x60([^\x60]+)\x60|
        ([^\s"'《》“”\x60，,、；;。]+?\.(?:docx|xlsx|pptx|pdf|csv|tsv|json|txt|md|html|png|zip)))"#,
        )
        .unwrap()
    });
    static JOIN: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)^\s*(?:[,，、&]|和|以及|与|及|\band\b)\s*").unwrap()
    });
    let cwd = dunce::simplified(cwd);
    let mut paths = Vec::new();
    let instructions = instruction_text(objective);
    for clause in instructions.split(['\n', '。', '；', ';']) {
        let mut rest = if let Some(action) = ACTION.find(clause) {
            &clause[action.end()..]
        } else if let Some(name) = SAVE.captures(clause).and_then(|c| c.get(1)) {
            name.as_str()
        } else {
            continue;
        };
        while let Some(file) = FILE.captures(rest) {
            let Some(name) = file.iter().skip(1).flatten().next() else {
                break;
            };
            let raw = name.as_str();
            rest = &rest[file.get(0).unwrap().end()..];
            let join = JOIN.find(rest);
            if file.get(6).is_some()
                && join.is_none()
                && rest.starts_with(|c: char| !c.is_whitespace())
            {
                break;
            }
            let path = cwd.join(dunce::simplified(Path::new(raw)));
            let Ok(rel) = path.strip_prefix(cwd) else {
                break;
            };
            let extension = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            if raw.len() > 4096 || raw.contains(['*','?','[',']']) || raw.chars().any(char::is_control)
                || rel.components().any(|c| !matches!(c, Component::Normal(s) if !s.to_string_lossy().starts_with(['.','~'])))
                || !matches!(extension.as_str(), "docx"|"xlsx"|"pptx"|"pdf"|"csv"|"tsv"|"json"|"txt"|"md"|"html"|"png"|"zip")
            {
                break;
            }
            if !paths.contains(&path) {
                paths.push(path);
            }
            if paths.len() == 20 {
                return paths;
            }
            let Some(separator) = join else { break };
            rest = &rest[separator.end()..];
        }
    }
    paths
}

/// Verify only actual host receipts. Other files are checked by Observation
/// before publication, with no assumption that a mentioned name is mandatory.
pub(super) async fn missing_outputs(delivery: &DesktopDelivery, cwd: &Path) -> Vec<String> {
    let root = match tokio::fs::canonicalize(cwd).await {
        Ok(root) => root,
        Err(_) => {
            return delivery
                .receipts
                .keys()
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
        }
    };
    let mut missing = Vec::new();
    for (path, expected) in &delivery.receipts {
        let checked = async {
            let canonical = tokio::fs::canonicalize(path).await.ok()?;
            if !canonical.starts_with(&root)
                || dunce::simplified(&canonical) != dunce::simplified(path)
            {
                return None;
            }
            let metadata = tokio::fs::symlink_metadata(path).await.ok()?;
            if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() == 0 {
                return None;
            }
            let expected = expected.clone();
            let valid = tokio::task::spawn_blocking(move || {
                use sha2::{Digest, Sha256};
                use std::io::Read;
                let Ok(file) = std::fs::File::open(&canonical) else {
                    return false;
                };
                let mut digest = Sha256::new();
                if metadata.len() > 128 * 1024 * 1024
                    || std::io::copy(&mut file.take(metadata.len() + 1), &mut digest).ok()
                        != Some(metadata.len())
                    || format!("{:x}", digest.finalize()) != expected
                {
                    return false;
                }
                echo_agent_tools::desktop_outputs::readable(&canonical)
            })
            .await
            .ok()?;
            valid.then_some(())
        };
        if !matches!(
            tokio::time::timeout(std::time::Duration::from_secs(2), checked).await,
            Ok(Some(()))
        ) {
            missing.push(path.to_string_lossy().into_owned());
        }
    }
    missing
}

pub(super) const JSON_PREFIX: &str = "desktop-json-";

pub(super) fn memory_tool(name: &str) -> bool {
    matches!(
        name,
        "memory_search" | "memory_get" | "memory_manage" | "memory_list" | "conversation_history"
    )
}

/// The user declined one action. Limit subsequent calls to local reading and
/// arithmetic, never let a tool alias retry the rejected side effect.
pub(super) fn safe_after_rejection(name: &str, denied: &str) -> bool {
    name != denied
        && matches!(
            name,
            "read_file"
                | "list_directory"
                | "office_calculate"
                | "echoagent-office__office_calculate"
                | "search_tool"
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn missing_outputs(paths: &[PathBuf], cwd: &Path) -> Vec<String> {
        use sha2::{Digest, Sha256};
        let mut delivery = DesktopDelivery::default();
        for p in paths {
            delivery.receipts.insert(
                p.clone(),
                format!("{:x}", Sha256::digest(std::fs::read(p).unwrap_or_default())),
            );
        }
        super::missing_outputs(&delivery, cwd).await
    }

    #[tokio::test]
    async fn old_file_does_not_count_as_a_new_delivery_after_recovery() {
        use echo_agent_tools::desktop_outputs::{Observation, list};
        let root = tempfile::tempdir().unwrap();
        let out = root.path().join("总结.txt");
        std::fs::write(&out, "旧版").unwrap();
        let task = DesktopDelivery::default().begin("请生成总结.txt", root.path());
        task.save(root.path()).unwrap();
        let resumed = DesktopDelivery::load(root.path())
            .unwrap()
            .begin("请继续", root.path());
        let observe = || Observation::begin(root.path(), &resumed.paths).unwrap();
        observe().publish(root.path(), "initial").unwrap();
        assert!(list(root.path(), root.path()).unwrap().is_empty());
        let before = observe();
        std::fs::write(&out, "已经修订").unwrap();
        before.publish(root.path(), "revision").unwrap();
        assert_eq!(
            list(root.path(), root.path()).unwrap()[0].prompt_id,
            "revision"
        );
    }

    #[test]
    fn accepts_desktop_save_instructions_without_promoting_inputs() {
        let root = Path::new("/project");
        for (task, name) in [
            (
                "对比《原文.docx》。请在当前工作目录生成项目报告.docx，给出入口。",
                "项目报告.docx",
            ),
            (
                "在当前工作目录另存《交接修订.docx》，给出入口。",
                "交接修订.docx",
            ),
            ("另存《交接终稿.docx》并给出入口。", "交接终稿.docx"),
            (
                "将可编辑的《退换SOP.docx》保存到当前工作目录，给出打开入口。",
                "退换SOP.docx",
            ),
        ] {
            assert_eq!(requested_paths(task, root), vec![root.join(name)]);
        }
        assert_eq!(
            requested_paths("生成《成本与收入.xlsx》和《方案.docx》", root),
            vec![root.join("成本与收入.xlsx"), root.join("方案.docx")]
        );
        assert_eq!(
            requested_paths("生成《a.docx和b.xlsx》", root),
            vec![root.join("a.docx和b.xlsx")]
        );
        for task in [
            "不要生成报告.docx",
            "分析《名单.xlsx》",
            "另存为《../资料.txt》",
            "如果另存，生成报告.docx",
            "请解释如何生成报告.docx",
        ] {
            assert!(requested_paths(task, root).is_empty(), "{task}");
        }
    }

    #[test]
    fn ordinary_prose_has_no_runtime_decisions() {
        for query in [
            "解释内存缓冲区",
            "关于增长的文案，100字内",
            "两组工时缺口分别为 2 和 5 小时",
            "Draft a customer email about the budget",
        ] {
            let task = DesktopDelivery::default().begin(query, Path::new("/work"));
            assert!(task.paths.is_empty() && task.json_shape.is_none() && !task.has_receipts());
        }
    }

    #[test]
    fn filenames_do_not_require_execution_and_refusal_survives_resume() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let mut d = DesktopDelivery::default().begin_turn(
            "生成报告.docx和成本与收入.xlsx，先给出方案，等我确认。",
            &root,
            "a",
            None,
        );
        assert_eq!(
            d.paths,
            vec![root.join("报告.docx"), root.join("成本与收入.xlsx")]
        );
        assert!(!d.has_receipts());
        d.declined = Some("bash".into());
        d.save(&root).unwrap();
        let resumed =
            DesktopDelivery::load(&root)
                .unwrap()
                .begin_turn("继续", &root, "b", Some("a"));
        assert_eq!(resumed.declined.as_deref(), Some("bash"));
        assert!(resumed.desktop);
        assert_eq!(resumed.operation_scope, "a");
        for name in [
            "bash",
            "write_file",
            "echoagent-office__office_revise_docx",
            "echoagent-office__office_create",
        ] {
            assert!(!safe_after_rejection(name, "bash"));
        }
        assert!(safe_after_rejection("read_file", "bash"));
        assert!(!safe_after_rejection("read_file", "read_file"));
        assert!(
            resumed
                .begin_turn("开始新任务", &root, "c", None)
                .declined
                .is_none()
        );
    }

    #[tokio::test]
    async fn verify_each_receipt_independently_across_resume() {
        use sha2::{Digest, Sha256};
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let mut d = DesktopDelivery::default().begin_turn("请整理资料", &root, "a", None);
        d.paths.push(root.join("future.txt"));
        for name in ["original.txt", "summary.txt"] {
            let path = root.join(name);
            std::fs::write(&path, name).unwrap();
            let receipt =
                serde_json::json!({"path":path,"sha256":format!("{:x}", Sha256::digest(name))})
                    .to_string();
            assert!(d.record_receipt(&root.join("other.txt"), &receipt).is_err());
            d.record_receipt(&path, &receipt).unwrap();
        }
        d.save(&root).unwrap();
        let d = DesktopDelivery::load(&root)
            .unwrap()
            .begin_turn("继续", &root, "b", Some("a"));
        assert!(super::missing_outputs(&d, &root).await.is_empty());
        std::fs::write(root.join("summary.txt"), "changed.txt").unwrap();
        let next = d.clone().begin_turn("请解释文中的定义", &root, "c", None);
        assert!(!next.has_receipts());
        assert_eq!(next.operation_scope, "c");
        assert_eq!(
            super::missing_outputs(&d, &root).await,
            vec![root.join("summary.txt").to_string_lossy()]
        );
    }

    #[test]
    fn extracts_only_explicit_delivery_paths() {
        let cwd = Path::new("/task");
        assert_eq!(
            requested_paths(
                "阅读 input/a.csv。交付 output/analysis.xlsx 和 output/report.docx。",
                cwd
            ),
            vec![
                cwd.join("output/analysis.xlsx"),
                cwd.join("output/report.docx")
            ]
        );
        for prompt in [
            "请解释 output/example.xlsx",
            "示例：交付 output/example.xlsx",
            "不要交付 output/a.xlsx",
            "交付 output/../../other/a.xlsx",
            "交付 \"/other/private.xlsx\"",
            "交付 output/report.xlsx.tmp",
            "```text\n交付 output/example.xlsx\n```",
            "> 交付 output/source.xlsx",
            "如果交付 output/report.xlsx，需要什么条件？",
            "请解释脚本如何交付 output/report.xlsx",
        ] {
            assert!(requested_paths(prompt, cwd).is_empty(), "{prompt}");
        }
        assert_eq!(
            requested_paths("Save as \"outputs/quarter report.xlsx\"", cwd),
            vec![cwd.join("outputs/quarter report.xlsx")]
        );
        for prompt in [
            "保存为 output/report.xlsx，参考 output/template.xlsx",
            "保存为 output/report.xlsx，输入来自 \"input/*.csv\"",
            "Save as output/report.xlsx using \"input/source.csv\"",
            "交付 output/report.xlsx 和 output/summary.docx，数据来源 output/source.csv",
        ] {
            let expected = if prompt.contains("summary.docx") {
                vec![
                    cwd.join("output/report.xlsx"),
                    cwd.join("output/summary.docx"),
                ]
            } else {
                vec![cwd.join("output/report.xlsx")]
            };
            assert_eq!(requested_paths(prompt, cwd), expected, "{prompt}");
        }
        assert_eq!(
            requested_paths("交付 output/a.xlsx、output/b.docx 以及 output/c.pdf", cwd),
            vec![
                cwd.join("output/a.xlsx"),
                cwd.join("output/b.docx"),
                cwd.join("output/c.pdf")
            ]
        );
        assert!(requested_paths("交付所需文件，参考 output/template.xlsx", cwd).is_empty());
        assert!(requested_paths("交付 \"output/*.xlsx\"", cwd).is_empty());
    }

    #[test]
    fn continuation_and_restart_preserve_unfinished_requirements() {
        let folder = tempfile::tempdir().unwrap();
        let cwd = folder.path();
        let delivery =
            DesktopDelivery::default().begin("交付 output/report.xlsx。仅输出JSON对象。", cwd);
        delivery.save(folder.path()).unwrap();
        let restarted = DesktopDelivery::load(folder.path())
            .unwrap()
            .begin("请继续。", cwd);
        assert_eq!(restarted.paths, vec![cwd.join("output/report.xlsx")]);
        assert_eq!(restarted.json_shape.as_deref(), Some("object"));
        let steered = restarted.begin("保留已有成果，把第四列改为百分比。", cwd);
        assert_eq!(steered.paths, delivery.paths);
        assert_eq!(steered.json_shape, delivery.json_shape);
        let expanded = steered.clone().begin("另外交付 output/summary.docx", cwd);
        assert_eq!(
            expanded.paths,
            vec![
                cwd.join("output/report.xlsx"),
                cwd.join("output/summary.docx")
            ]
        );
        let changed = steered.begin("保存为 output/revised.xlsx。只返回JSON数组", cwd);
        assert_eq!(changed.paths, vec![cwd.join("output/revised.xlsx")]);
        assert_eq!(changed.json_shape.as_deref(), Some("array"));
        let mut completed = changed;
        completed.complete();
        completed.save(folder.path()).unwrap();
        let next = DesktopDelivery::load(folder.path())
            .unwrap()
            .begin("请介绍项目", cwd);
        assert!(next.paths.is_empty());
        assert!(next.json_shape.is_none());
    }

    #[test]
    fn explicit_cancellation_and_new_workspace_release_old_requirements() {
        let cwd = Path::new("/task");
        let original =
            DesktopDelivery::default().begin("交付 output/report.xlsx。仅输出JSON对象", cwd);
        let text_only = original
            .clone()
            .begin("不用生成文件，改用自然语言说明结果", cwd);
        assert!(text_only.paths.is_empty());
        assert!(text_only.json_shape.is_none());
        assert_eq!(
            original.clone().begin("不要JSON，说明结果", cwd).paths,
            original.paths
        );
        assert_eq!(
            original.clone().begin("不再生成文件", cwd).json_shape,
            original.json_shape
        );
        let new_task = original.clone().begin("新任务：解释代码", cwd);
        assert!(new_task.paths.is_empty());
        assert!(new_task.json_shape.is_none());
        let elsewhere = original.clone().begin("请继续", Path::new("/other"));
        assert!(elsewhere.paths.is_empty());
        assert!(elsewhere.json_shape.is_none());
        let quoted = original.begin("> 不用生成文件，改用自然语言说明结果", cwd);
        assert_eq!(quoted.paths, vec![cwd.join("output/report.xlsx")]);
        assert_eq!(quoted.json_shape.as_deref(), Some("object"));
    }

    #[test]
    fn corrupt_delivery_journal_is_reported_and_preserved() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("desktop-delivery.json");
        assert!(
            DesktopDelivery::load(folder.path())
                .unwrap()
                .paths
                .is_empty()
        );
        std::fs::write(&path, b"broken").unwrap();
        assert!(DesktopDelivery::load(folder.path()).is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"broken");
    }
    #[test]
    fn strict_json_checks_final_text_without_stripping_explanations() {
        assert_eq!(
            requested_json("提取字段，仅输出一个JSON数组。").as_deref(),
            Some("array")
        );
        assert_eq!(
            requested_json("Return only a JSON object").as_deref(),
            Some("object")
        );
        assert!(requested_json("解释“仅输出JSON”是什么意思").is_none());
        assert!(requested_json("```\n仅输出JSON数组\n```\n解释这个示例").is_none());
        assert!(requested_json("> Return only JSON object").is_none());
        assert!(requested_json("仅输出JSON文件到目录").is_none());
        assert!(valid_json("[{\"id\":\"001\"}]", "array"));
        assert!(!valid_json("结果如下：[1]", "array"));
        assert!(!valid_json("{\"id\":1}", "array"));
    }
    #[tokio::test]
    async fn checks_regular_nonempty_outputs_and_office_signatures() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let a = root.join("a.xlsx");
        assert_eq!(
            missing_outputs(std::slice::from_ref(&a), &root).await.len(),
            1
        );
        tokio::fs::write(&a, b"not an office file").await.unwrap();
        assert_eq!(
            missing_outputs(std::slice::from_ref(&a), &root).await.len(),
            1
        );
        tokio::fs::write(&a, b"PK\x03\x04header").await.unwrap();
        assert_eq!(
            missing_outputs(std::slice::from_ref(&a), &root).await.len(),
            1
        );
        let txt = root.join("交接记录.txt");
        tokio::fs::write(&txt, "内容").await.unwrap();
        assert!(missing_outputs(&[txt], &root).await.is_empty());
        tokio::fs::remove_file(&a).await.unwrap();
        tokio::fs::create_dir(&a).await.unwrap();
        assert_eq!(missing_outputs(&[a], &root).await.len(), 1);
    }
}
