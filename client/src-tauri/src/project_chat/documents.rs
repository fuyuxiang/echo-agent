//! A per-message grant. Keep only identifiers and host-derived content stamps in the queue.
use super::*;
use crate::document_turn::{supported, Mode, Request};
use echo_agent_tools::desktop_outputs::AttachmentSnapshot;
use sha2::{Digest, Sha256};
use std::io::Read;

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Selection {
    pub model_id: String,
    revision: String,
    asset_ids: Vec<String>,
    mode: Mode,
    #[serde(default)]
    full: bool,
    #[serde(default)]
    stamps: Vec<String>,
}

impl Selection {
    pub(super) fn check(&self, input: &SendInput, model_id: Option<&str>) -> Result<(), String> {
        let mut ids = HashSet::new();
        if input.collaborate
            || input.local_vision.is_some()
            || input.public_keywords.is_some()
            || input.mention_ids != [ECHO]
            || !(1..=10).contains(&self.asset_ids.len())
            || self
                .asset_ids
                .iter()
                .any(|id| !input.attachment_ids.contains(id) || !ids.insert(id))
            || Some(self.model_id.as_str()) != model_id
        {
            return Err("只能将本轮选择的本机项目文档交给指定的 Echo 模型".into());
        }
        Ok(())
    }

    pub(super) fn bind(&mut self, project_id: &str, project: &Value) -> Result<(), String> {
        crate::providers::documents::bound(&self.model_id, &self.revision)?;
        self.stamps = self.snapshot(project_id, project)?.1;
        Ok(())
    }

    fn snapshot(
        &self,
        project_id: &str,
        project: &Value,
    ) -> Result<(Vec<AttachmentSnapshot>, Vec<String>), String> {
        if project["id"] != project_id {
            return Err("当前项目已变化，请重新选择文档".into());
        }
        let mut files = Vec::new();
        let mut stamps = Vec::new();
        let mut remaining = 50 * 1024 * 1024;
        for id in &self.asset_ids {
            let path = crate::projects::project_conversation_asset(
                project_id,
                items(project, "assets"),
                id,
            )?;
            let (signature, size) = fingerprint(&path)?;
            if !supported(&path) || size > remaining {
                return Err("请检查文档类型，本轮文档合计最多 50 MiB".into());
            }
            let file = crate::shell_fs::open_regular_file_no_follow(&path)
                .map_err(|_| "所选项目文档已不可用")?;
            let mut digest = Sha256::new();
            let received = std::io::copy(&mut file.take(size + 1), &mut digest)
                .map_err(|_| "无法读取项目文档")?;
            if received != size || fingerprint(&path)?.0 != signature {
                return Err("项目资料已变化，请重新选择".into());
            }
            remaining -= size;
            let sha256: [u8; 32] = digest.finalize().into();
            let path = path
                .into_os_string()
                .into_string()
                .map_err(|_| "项目资料路径无效")?;
            let mut hash = Sha256::new();
            hash.update(json_text(&(epoch(), project_id, id, &path, signature))?);
            hash.update(sha256);
            stamps.push(format!("{:x}", hash.finalize()));
            files.push(AttachmentSnapshot { path, sha256 });
        }
        Ok((files, stamps))
    }

    fn files(&self, project_id: &str, project: &Value) -> Result<Vec<AttachmentSnapshot>, String> {
        let (files, stamps) = self.snapshot(project_id, project)?;
        if self.stamps != stamps {
            return Err("文档已替换或授权已失效，请重新选择".into());
        }
        Ok(files)
    }

    pub(super) fn current(
        &self,
        project_id: &str,
        job: &Job,
        source: &Message,
    ) -> Result<Vec<AttachmentSnapshot>, String> {
        if source.id != job.message_id
            || source.revision != first_revision()
            || source.text != job.input.text
        {
            return Err("原消息已变化，请重新选择文档".into());
        }
        let project = project_record(project_id)?;
        self.check(
            &job.input,
            project["defaultModelId"]
                .as_str()
                .or(job.model_id.as_deref()),
        )?;
        crate::providers::documents::bound(&self.model_id, &self.revision)?;
        self.files(project_id, &project)
    }

    pub(super) async fn reply(
        &self,
        model: &ProjectModelCall<'_>,
        job: &Job,
        source: &Message,
    ) -> Result<Option<Message>, String> {
        let id = model.project_id;
        let files = self.current(id, job, source)?;
        // Skip prior turns, document index and expert memory. Include only requested
        // local task/decision facts, with the usual deletion and revision checks.
        let mut context = make_context(id, source, vec![], false)?;
        context.evidence.retain(|e| {
            e.reference.kind == "message"
                || source
                    .references
                    .iter()
                    .any(|r| r.id == e.reference.id && r.kind == e.reference.kind)
                || (e.reference.kind == "task"
                    && ["任务", "进度", "验收"]
                        .iter()
                        .any(|word| source.text.contains(word)))
                || (e.reference.kind == "decision"
                    && ["决定", "决策"]
                        .iter()
                        .any(|word| source.text.contains(word)))
        });
        let facts = context
            .evidence
            .iter()
            .enumerate()
            .filter(|(_, e)| matches!(e.reference.kind.as_str(), "task" | "decision"))
            .map(|(i, e)| json!({"id":format!("E{}",i+1),"source":e.reference.kind,"text":e.text}))
            .collect();
        let mut documents = Vec::new();
        for (asset, file) in self.asset_ids.iter().zip(&files) {
            let title = source
                .attachments
                .iter()
                .find(|a| &a.id == asset)
                .ok_or("已取消文档授权")?;
            let mut evidence = Evidence::new("document", asset, &title.title, String::new());
            evidence.fingerprint = Some(fingerprint(Path::new(&file.path))?.0);
            context.evidence.push(evidence);
            documents.push(format!("E{}", context.evidence.len()));
        }
        let request = Request {
            model_id: self.model_id.clone(),
            revision: self.revision.clone(),
            mode: self.mode.clone(),
            full: self.full,
        };
        let (text, citations) = request
            .answer(
                model.app,
                &source.text,
                &files,
                facts,
                || {
                    let connection = project_database(id)?;
                    require_pending_job(&connection, job)?;
                    revalidate_evidence(&connection, id, &context)?;
                    self.current(id, job, source)?;
                    Ok(())
                },
                |usage| {
                    let _ = model.app.emit("project-conversation://usage",json!({
                "id":uuid::Uuid::now_v7(),"projectId":id,"modelId":self.model_id,"occurredAt":now(),
                "usage":crate::document_turn::usage(usage),
            }));
                },
            )
            .await?;
        // Only link evidence that was actually cited, never a failed or skipped read.
        let references = citations
            .into_iter()
            .filter_map(|key| {
                if key.starts_with('E') {
                    return Some(key);
                }
                let index = key
                    .strip_prefix('D')?
                    .split_once('-')?
                    .0
                    .parse::<usize>()
                    .ok()?;
                documents.get(index.checked_sub(1)?).cloned()
            })
            .collect();
        save_answer(
            id,
            job,
            source,
            None,
            &context,
            Answer {
                text: Some(text),
                references,
                ..Default::default()
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> SendInput {
        serde_json::from_value(json!({
        "clientRequestId":"doc-request","text":"核对第 2 页","mentionIds":["echo"],"attachmentIds":["d","other"],
        "localDocuments":{"modelId":"m","revision":"r","assetIds":["d"],"mode":"auto","full":false}
    })).unwrap()
    }

    #[test]
    fn one_turn_selection_is_independent_from_image_permissions_and_search() {
        let mut request = input();
        let mut selected = request.local_documents.clone().unwrap();
        assert!(selected.check(&request, Some("m")).is_ok());
        assert!(selected.check(&request, Some("other")).is_err());
        selected.asset_ids.push("d".into());
        assert!(selected.check(&request, Some("m")).is_err());
        selected.asset_ids = vec!["unknown".into()];
        assert!(selected.check(&request, Some("m")).is_err());
        selected.asset_ids = vec!["d".into()];
        request.public_keywords = Some("search".into());
        assert!(selected.check(&request, Some("m")).is_err());
        request.public_keywords = None;
        request.mention_ids.push("expert".into());
        assert!(selected.check(&request, Some("m")).is_err());
    }

    #[test]
    fn asset_snapshots_exclude_unselected_files_and_stop_on_replace_revoke_or_switch() {
        let root = crate::paths::echo_agent_home_dir().join("projects");
        std::fs::create_dir_all(&root).unwrap();
        let temp = tempfile::Builder::new()
            .prefix("docs-")
            .tempdir_in(&root)
            .unwrap();
        let id = temp.path().file_name().unwrap().to_str().unwrap();
        let assets = temp.path().join("assets");
        std::fs::create_dir(&assets).unwrap();
        let path = assets.join("report.txt");
        std::fs::write(&path, "private").unwrap();
        let mut project =
            json!({"id":id,"assets":[{"kind":"file","id":"d","path":path,"name":"report.txt"}]});
        let mut doc = input().local_documents.unwrap();
        doc.stamps = doc.snapshot(id, &project).unwrap().1;
        assert_eq!(doc.files(id, &project).unwrap().len(), 1);
        let durable = serde_json::to_string(&doc).unwrap();
        assert!(!durable.contains("private") && !durable.contains("report.txt"));
        assert!(doc.files("other", &project).is_err());
        project["assets"][0]["originShared"] = json!({"account":"org"});
        assert!(doc.files(id, &project).is_err());
        project["assets"][0]["originShared"] = Value::Null;
        std::fs::write(&path, "replace").unwrap();
        assert!(doc.files(id, &project).is_err());
        project["assets"] = json!([]);
        assert!(doc.files(id, &project).is_err());
    }
}
