//! A capability for a single desktop call. Only the embedding host can install
//! the executor. The approved arguments never go back through MCP name lookup.
use serde_json::Value;
use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::OnceLock,
};

type Reply = Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;
type Handler = dyn Fn(OfficeCall) -> Reply + Send + Sync;
static HOST: OnceLock<Box<Handler>> = OnceLock::new();

pub fn register(
    handler: impl Fn(OfficeCall) -> Reply + Send + Sync + 'static,
) -> Result<(), String> {
    HOST.set(Box::new(handler))
        .map_err(|_| "本地办公工具已注册".to_owned())
}

/// The history and hooks receive only a receipt. Actual evidence is overlaid
/// on the current model request after checking the live turn and permissions.
#[derive(Clone)]
pub struct TaskEvidence {
    pub id: String,
    /// Trusted host references. Never follow IDs copied from model/tool text.
    pub dependencies: Vec<String>,
    pub text: std::sync::Arc<str>,
    pub images: Vec<std::sync::Arc<str>>,
}

type EvidenceResult = Result<Vec<TaskEvidence>, &'static str>;
type EvidenceReply = Pin<Box<dyn Future<Output = EvidenceResult> + Send>>;
type EvidenceReader = dyn Fn(String, String, String, bool) -> EvidenceReply + Send + Sync;
static TASK_EVIDENCE: OnceLock<Box<EvidenceReader>> = OnceLock::new();

pub fn register_task_evidence(
    handler: impl Fn(String, String, String, bool) -> EvidenceReply + Send + Sync + 'static,
) -> Result<(), String> {
    TASK_EVIDENCE.set(Box::new(handler)).map_err(|_| "任务阅读器已注册".into())
}

pub async fn task_evidence(
    session: String,
    run: String,
    model: String,
    full: bool,
) -> EvidenceResult {
    match TASK_EVIDENCE.get() {
        Some(handler) => handler(session, run, model, full).await,
        None => Err("无法核验任务附件，本次未发送，请重新确认"),
    }
}

/// Capabilities are supplied by the desktop host. The tool has no path, URL,
/// recipient, model or output argument and cannot authorize its own scope.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TaskDocumentQuery {
    pub file_id: String,
    pub question: String,
    pub pages: Option<Vec<u32>>,
}

impl TaskDocumentQuery {
    pub fn parse(args: &Value) -> Option<Self> {
        let query = serde_json::from_value::<Self>(args.clone()).ok()?;
        if uuid::Uuid::parse_str(&query.file_id).is_err()
            || query.question.trim().is_empty()
            || query.question.len() > 4096
            || query.pages.as_ref().is_some_and(|pages| {
                !(1..=12).contains(&pages.len())
                    || pages.contains(&0)
                    || pages.windows(2).any(|pair| pair[0] >= pair[1])
            })
        {
            return None;
        }
        Some(query)
    }
}

#[derive(Debug, Clone)]
pub struct OfficeCall {
    pub session: String,
    /// Set from PreparedToolCall only, never from model arguments.
    pub model_id: Option<String>,
    pub root: PathBuf,
    pub name: String,
    pub args: Value,
    pub reads: Vec<PathBuf>,
    pub output: Option<PathBuf>,
}

fn clean_path(root: &Path, raw: &str) -> Option<PathBuf> {
    use std::path::Component;
    if raw.is_empty()
        || raw.len() > 4096
        || raw.chars().any(char::is_control)
        || Path::new(raw)
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return None;
    }
    let path = root.join(dunce::simplified(Path::new(raw)));
    Some(path)
}

pub fn slide_image_references(slides: Option<&Value>) -> impl Iterator<Item = (usize, &Value)> {
    slides
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
        .filter_map(|(index, slide)| slide.get("image").map(|image| (index, image)))
}

pub fn is_local_slide_image_path(raw: &str) -> bool {
    let network_prefix = raw
        .as_bytes()
        .get(..2)
        .is_some_and(|prefix| prefix.iter().all(|byte| matches!(*byte, b'/' | b'\\')));
    !network_prefix
        && !raw.contains("://")
        && Path::new(raw)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| {
                ["png", "jpg", "jpeg"]
                    .iter()
                    .any(|kind| ext.eq_ignore_ascii_case(kind))
            })
}

impl OfficeCall {
    /// A malformed local request must not fall through to generic MCP dispatch.
    pub fn handles(target: &str) -> bool {
        HOST.get().is_some()
            && target
                .strip_prefix("echoagent-office__")
                .is_some_and(|name| {
                    matches!(
                        name,
                        "office_read_task_document"
                            | "office_calculate"
                            | "office_check_invoice_amounts"
                            | "office_verify"
                            | "office_document_read"
                            | "office_document_update"
                            | "office_create"
                            | "office_revise_docx"
                    )
                })
    }

    pub fn prepare(
        session: &str,
        root: &Path,
        target: &str,
        args: &Value,
        scope: &str,
    ) -> Option<Self> {
        HOST.get()?;
        Self::classify(session, root, target, args, scope)
    }

    fn classify(
        session: &str,
        root: &Path,
        target: &str,
        args: &Value,
        scope: &str,
    ) -> Option<Self> {
        let name = target.strip_prefix("echoagent-office__")?;
        if session.is_empty() || !root.is_absolute() || !args.is_object() {
            return None;
        }
        let root = dunce::simplified(root);
        let mut reads = vec![];
        let mut output = None;
        match name {
            "office_read_task_document" => {
                TaskDocumentQuery::parse(args)?;
            }
            "office_calculate" | "office_check_invoice_amounts" => (),
            "office_verify" | "office_document_read" => {
                reads.push(clean_path(root, args["path"].as_str()?)?)
            }
            "office_document_update" => {
                let path = clean_path(root, args["path"].as_str()?)?;
                reads.push(path.clone());
                output = Some(path);
            }
            "office_create" | "office_revise_docx" => {
                let format = if name == "office_revise_docx" {
                    reads.push(clean_path(root, args["source"].as_str()?)?);
                    "docx"
                } else {
                    if let Some(pages) = args.get("pdfPages").filter(|x| !x.is_null()) {
                        let pages = pages.as_array()?;
                        if pages.len() > 128 {
                            return None;
                        }
                        for page in pages {
                            reads.push(clean_path(root, page["path"].as_str()?)?);
                        }
                    }
                    args["format"].as_str()?
                };
                if !matches!(format, "docx" | "xlsx" | "pdf" | "pptx") && !is_text_export_format(format) {
                    return None;
                }
                if format == "pptx" {
                    for (_, image) in slide_image_references(args.get("slides")) {
                        let raw = image.as_str()?;
                        if !is_local_slide_image_path(raw) {
                            return None;
                        }
                        reads.push(clean_path(root, raw)?);
                    }
                }
                // Resolve the actual destination before policy evaluation, including
                // the default export location. Never consult the conversation.
                let mut dest = match args.get("outputPath") {
                    Some(Value::String(raw)) => clean_path(root, raw)?,
                    None | Some(Value::Null) if name == "office_create" => {
                        let title = safe_file_title(args["title"].as_str()?);
                        // A retried unnamed export must resolve to the same destination.
                        // An explicit key may span turns. Otherwise use the originating
                        // request and canonical arguments, never a model tool-call ID.
                        use sha2::{Digest, Sha256};
                        let mut hash = Sha256::new().chain_update(session).chain_update([0]);
                        if let Some(key) = args["requestId"].as_str() {
                            hash.update(key);
                        } else {
                            let mut input = args.clone();
                            input.sort_all_objects();
                            hash.update(scope);
                            hash.update([0]);
                            hash.update(input.to_string());
                        }
                        let suffix = &format!("{:x}", hash.finalize())[..32];
                        root.join("EchoPilot成果")
                            .join(format!("{title}-{suffix}.{format}"))
                    }
                    _ => return None,
                };
                if dest.extension().is_none() {
                    dest.set_extension(format);
                }
                if !dest.extension()?.to_str()?.eq_ignore_ascii_case(format) {
                    return None;
                }
                output = Some(dest);
            }
            _ => return None,
        }
        if let Some(path) = &output {
            let rel = path.strip_prefix(root).ok()?;
            if rel.as_os_str().is_empty() || rel.components().any(|c| {
                !matches!(c, std::path::Component::Normal(s) if !s.to_string_lossy().starts_with('.'))
            }) {
                return None;
            }
        }
        Some(Self {
            session: session.into(),
            model_id: None,
            root: root.into(),
            name: name.into(),
            args: args.clone(),
            reads,
            output,
        })
    }

    /// Shared by permission presentation and local dispatch. The original
    /// arguments remain available for matching against the access request.
    pub fn resolved_arguments(&self) -> Value {
        let mut args = self.args.clone();
        if let Some(path) = &self.output {
            let field = if self.name == "office_document_update" {
                "path"
            } else {
                "outputPath"
            };
            args[field] = serde_json::json!(path);
        }
        if let Some(source) = self.reads.first() {
            match self.name.as_str() {
                "office_revise_docx" => args["source"] = serde_json::json!(source),
                "office_verify" | "office_document_read" => {
                    args["path"] = serde_json::json!(source)
                }
                "office_create" => {
                    let pdf_count = self.args["pdfPages"].as_array().map_or(0, Vec::len);
                    for (index, path) in self.reads.iter().take(pdf_count).enumerate() {
                        args["pdfPages"][index]["path"] = serde_json::json!(path);
                    }
                    for ((index, _), path) in slide_image_references(self.args.get("slides"))
                        .zip(self.reads.iter().skip(pdf_count))
                    {
                        args["slides"][index]["image"] = serde_json::json!(path);
                    }
                }
                _ => {}
            }
        }
        args
    }

    pub fn matches(&self, session: &str, root: &Path, name: &str, args: &Value) -> bool {
        self.session == session
            && self.root == dunce::simplified(root)
            && name.strip_prefix("echoagent-office__") == Some(self.name.as_str())
            && &self.args == args
    }

    pub async fn execute(self) -> Result<Value, String> {
        HOST.get().ok_or("本地办公服务未启动")?(self).await
    }
}

pub fn is_text_export_format(format: &str) -> bool {
    matches!(format, "md" | "txt" | "csv" | "json")
}

pub fn safe_file_title(title: &str) -> String {
    let mut name: String = title
        .chars()
        .map(|character| match character {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            value if value.is_control() => ' ',
            value => value,
        })
        .take(80)
        .collect();
    // Leave room for the UUID and extension on filesystems with a 255-byte
    // filename limit, including Chinese and other multibyte titles.
    while name.len() > 200 {
        name.pop();
    }
    let name = name.trim().trim_end_matches(['.', ' ']);
    if name.is_empty() {
        "办公文档".to_string()
    } else if matches!(
        name.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        format!("_{name}")
    } else {
        name.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn task_document_calls_cannot_select_paths_models_or_permissions() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let name = "echoagent-office__office_read_task_document";
        let valid =
            json!({"fileId":uuid::Uuid::now_v7().to_string(),"question":"版式","pages":[1,3]});
        let call = OfficeCall::classify("s", root, name, &valid, "turn").unwrap();
        assert!(call.reads.is_empty() && call.output.is_none() && call.model_id.is_none());
        for (key, value) in [
            ("path", json!("/tmp/local")),
            ("outputPath", json!("out.pdf")),
            ("modelId", json!("other")),
            ("allowTransfer", json!(true)),
            ("fileId", json!("../private.pdf")),
            ("pages", json!([0])),
            ("pages", json!([1, 1])),
            ("pages", json!([3, 1])),
            ("pages", json!([])),
        ] {
            let mut args = valid.clone();
            args[key] = value;
            assert!(OfficeCall::classify("s", root, name, &args, "turn").is_none());
        }
    }

    #[test]
    fn slide_images_are_bound_to_the_local_office_read_scope() {
        let directory = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(directory.path()).unwrap();
        let target = "echoagent-office__office_create";
        let mut args = json!({
            "title": "演示",
            "format": "pptx",
            "slides": [{"title": "封面"}, {"title": "图片", "image": "scene.PNG"}],
        });
        let call = OfficeCall::classify("test", &root, target, &args, "turn").unwrap();
        assert_eq!(call.reads, [root.join("scene.PNG")]);
        assert_eq!(
            call.resolved_arguments()["slides"][1]["image"],
            json!(root.join("scene.PNG"))
        );
        assert!(call.resolved_arguments().get("pdfPages").is_none());
        for image in [
            "https://example.invalid/scene.png",
            "//server/share/scene.jpg",
            r"\\server\share\scene.jpg",
            "../scene.jpg",
            "scene.svg",
        ] {
            args["slides"][1]["image"] = json!(image);
            assert!(OfficeCall::classify("test", &root, target, &args, "turn").is_none());
        }
    }

    #[test]
    fn scope_uses_actual_arguments_and_never_grants_access() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let target = "echoagent-office__office_create";
        let make = |tool: &str, name: &str| {
            OfficeCall::classify(
                "s",
                &root,
                tool,
                &json!({"format":"docx","outputPath":name}),
                "turn",
            )
        };
        let call = make(target, "result.docx").unwrap();
        assert!(call.matches("s", &root, target, &call.args));
        assert!(!call.matches("other", &root, target, &call.args));
        assert!(!call.matches("s", &root, target, &json!({})));
        assert!(make("other__office_create", "result.docx").is_none());
        assert!(make("echoagent-office__office_document_update", "result.docx").is_none());
        for invalid in [
            ".hidden.docx",
            "../result.docx",
            "a/../result.docx",
            "bad.pdf",
        ] {
            assert!(make(target, invalid).is_none());
        }
        let path = root.join("result.docx");
        // Even existing paths must reach edit policy. The host can return
        // an idempotent receipt, but cannot replace a file during creation.
        std::fs::write(&path, "preserve").unwrap();
        assert_eq!(make(target, "result").unwrap().output.unwrap(), path);
        let default = || {
            OfficeCall::classify(
                "s",
                &root,
                target,
                &json!({"format":"xlsx","title":"月报","requestId":"one"}),
                "turn",
            )
            .unwrap()
            .output
            .unwrap()
        };
        assert!(default().starts_with(root.join("EchoPilot成果")));
        assert_eq!(default(), default());
        let unnamed = |id, args: &Value| {
            OfficeCall::classify("s", &root, target, args, id)
                .unwrap()
                .output
                .unwrap()
        };
        let first = json!({"title":"月报","format":"xlsx"});
        let reordered = json!({"format":"xlsx","title":"月报"});
        assert_eq!(unnamed("a", &first), unnamed("a", &reordered));
        assert_ne!(unnamed("a", &first), unnamed("b", &first));
        assert_ne!(
            unnamed("a", &first),
            unnamed(
                "a",
                &json!({"format":"xlsx","title":"月报","markdown":"new"})
            )
        );
        let update = OfficeCall::classify(
            "s",
            &root,
            "echoagent-office__office_document_update",
            &json!({"path":"result.docx"}),
            "turn",
        )
        .unwrap();
        assert_eq!(update.reads, vec![path.clone()]);
        assert_eq!(update.resolved_arguments()["path"], json!(path));
        assert_eq!(update.output, Some(path));
        let pdf = OfficeCall::classify("s", &root,target,&json!({"format":"pdf","outputPath":"合并","pdfPages":[{"path":"a.pdf"},{"path":"b.pdf"}]}), "turn").unwrap();
        let resolved = pdf.resolved_arguments();
        assert_eq!(resolved["outputPath"], json!(root.join("合并.pdf")));
        assert_eq!(resolved["pdfPages"][1]["path"], json!(root.join("b.pdf")));
        assert_eq!(pdf.args["outputPath"], "合并");
    }
}
