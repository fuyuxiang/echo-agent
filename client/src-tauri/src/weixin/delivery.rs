//! Persist an authorization retry with its immutable client ID. Selection
//! never rotates or recreates an entry, so segmented replies keep their order.
use super::*;
use std::collections::HashSet;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct DeliveryCheck {
    revision: String,
    project: Option<crate::org::ProjectSessionBinding>,
    expires_at: Option<i64>,
    retry_at: i64,
    failures: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) file_scope: Option<ProjectReplyAccess>,
}

impl DeliveryCheck {
    pub(super) fn capture(revision: &str, session: Option<&str>) -> Result<Self, String> {
        let project = session
            .map(crate::org::project_binding)
            .transpose()?
            .flatten();
        let expires_at = project.as_ref().and_then(|_| ProjectReplyAccess::expires());
        Ok(Self {
            revision: revision.into(),
            project,
            expires_at,
            ..Self::default()
        })
    }

    pub(super) fn with_scope(mut self, scope: Option<&ProjectReplyAccess>) -> Self {
        if let Some(scope) = scope {
            let expires = scope.expires_at.or_else(ProjectReplyAccess::expires);
            self.expires_at = self.expires_at.into_iter().chain(expires).min();
        }
        self
    }

    pub(super) fn allows(&self, binding: &Binding, now: i64) -> bool {
        self.revision == binding.access_revision && self.expires_at.is_none_or(|until| now < until)
    }

    pub(super) async fn task_access(&self, app: &AppHandle, session: &str) -> Result<bool, String> {
        if self.project != crate::org::project_binding(session)? {
            return Ok(false);
        }
        let Some(project) = &self.project else {
            return Ok(true);
        };
        let reader = crate::org::AssistantProjectReader::current(app)
            .await
            .ok_or("暂时无法核对项目账号")?;
        if !reader.check_task_delivery(project).await? {
            return Ok(false);
        }
        Ok(self.project == crate::org::project_binding(session)?)
    }

    fn defer(&mut self, now: i64) {
        let expires = *self.expires_at.get_or_insert(now + 24 * 60 * 60);
        self.retry_at = (now + (5_i64 << self.failures.min(4))).min(expires);
        self.failures = self.failures.saturating_add(1);
    }
}

pub(super) enum Next<'a> {
    Text(&'a OutboundText),
    File(&'a OutboundFile),
    Wait(Option<Duration>),
}

impl Binding {
    pub(super) fn next_delivery(&self, now: i64) -> Next<'_> {
        let mut waiting = HashSet::new();
        let mut reminders = HashSet::new();
        let mut retry = None;
        let mut selected = None;
        let mut earliest = None;
        let mut ready =
            |session: Option<&str>, check: Option<&DeliveryCheck>, context: Option<&str>| {
                if let Some(session) = session {
                    if !session.is_empty() && !waiting.insert(session.to_owned()) {
                        return false;
                    }
                }
                if let Some(check) = check {
                    if !check.allows(self, now) {
                        // Retire expired or revoked entries even without a token.
                        return earliest.replace(i64::MIN) != Some(i64::MIN);
                    }
                    if now < check.retry_at {
                        let delay = Duration::from_secs(check.retry_at.saturating_sub(now) as u64);
                        retry = Some(retry.map_or(delay, |prior: Duration| prior.min(delay)));
                        return false;
                    }
                }
                if context.is_none() && self.context_token.is_none() {
                    return false;
                }
                // Rank eligible heads across both queues. A retry that becomes
                // due during a different five-second check must not monopolize
                // the front again. Fresh rows have retry_at zero, ties are FIFO.
                let due = check.map_or(0, |check| check.retry_at);
                if earliest.is_some_and(|prior| prior <= due) {
                    return false;
                }
                earliest = Some(due);
                true
            };
        for message in &self.outbox {
            // A reminder uses the assistant's route, not the assistant's
            // conversational ordering. It must not block a personal answer.
            let reminder = message
                .project_access
                .as_ref()
                .and_then(|scope| scope.reminder.as_ref());
            let session = if let Some((_, id)) = reminder {
                if !reminders.insert(id) {
                    continue; // don't send later segments of a deferred reminder
                }
                None
            } else {
                message.session_id.as_deref()
            };
            if ready(
                session,
                message.check.as_ref(),
                message.context_token.as_deref(),
            ) {
                selected = Some(Next::Text(message));
            }
        }
        for file in &self.file_outbox {
            if ready(
                Some(&file.session_id),
                file.check.as_ref(),
                file.context_token.as_deref(),
            ) {
                selected = Some(Next::File(file));
            }
        }
        selected.unwrap_or(Next::Wait(retry))
    }

    fn defer_delivery(&mut self, id: &str, mut check: DeliveryCheck, now: i64) {
        if self.access_revision != check.revision {
            return;
        }
        check.defer(now);
        if let Some(item) = self.outbox.iter_mut().find(|row| row.client_id == id) {
            item.check = Some(check);
        } else if let Some(item) = self.file_outbox.iter_mut().find(|row| row.client_id == id) {
            item.check = Some(check);
        }
    }
}

// A timeout here describes only the authorization read. Never cancel the
// actual platform send or treat an unconfirmed read as a revocation.
pub(super) async fn verify(
    binding: &Binding,
    id: &str,
    check: &DeliveryCheck,
    access: impl std::future::Future<Output = Result<bool, String>>,
) -> Result<Option<bool>, String> {
    if !check.allows(binding, chrono::Utc::now().timestamp()) {
        return Ok(Some(false));
    }
    let result = tokio::time::timeout(Duration::from_secs(5), access).await;
    let now = chrono::Utc::now().timestamp();
    if !check.allows(binding, now) {
        return Ok(Some(false));
    }
    if let Ok(Ok(authorized)) = result {
        return Ok(Some(authorized));
    }
    mutate_binding(|current| {
        if current.user_id == binding.user_id && current.bot_id == binding.bot_id {
            current.defer_delivery(id, check.clone(), now);
        }
        Ok(())
    })?;
    tracing::warn!("Weixin delivery deferred until project access can be verified");
    Ok(None)
}

pub(super) async fn text_access(
    app: &AppHandle,
    binding: &Binding,
    message: &OutboundText,
    check: &DeliveryCheck,
) -> Result<bool, String> {
    let authorization = PromptAuthorization::from_binding(binding);
    if message
        .reply_revision
        .as_ref()
        .is_some_and(|v| v != &binding.access_revision)
    {
        return Ok(false);
    }
    if let Some(scope) = &message.project_access {
        if !project_reply_access_current(app, binding, scope).await? {
            return Ok(false);
        }
    }
    let Some(id) = &message.session_id else {
        return Ok(message.request_code.is_none());
    };
    if !check.task_access(app, id).await? {
        return Ok(false);
    }
    if let Some(code) = &message.request_code {
        let pending = app
            .state::<WeixinState>()
            .pending
            .lock()
            .unwrap()
            .lookup(&authorization, code)
            .cloned();
        let Some(pending) = pending.filter(|item| {
            message.request_id.as_ref() == Some(&item.request_id) && id == &item.session_id
        }) else {
            return Ok(false);
        };
        if let PendingKind::Permission {
            target: Some(target),
            ..
        } = &pending.kind
        {
            let target_check = DeliveryCheck::capture(&binding.access_revision, Some(target))?;
            if !target_check.task_access(app, target).await?
                || authorization.check_task(app, target).is_err()
            {
                return Ok(false);
            }
        }
        if authorization.check_interaction(app, id).is_err() {
            return Ok(false);
        }
    } else {
        let access = if message.reply_revision.is_some() {
            authorization.check_task(app, id)
        } else {
            authorization.check_session(app, id)
        };
        if access.is_err() {
            return Ok(false);
        }
    }
    if message
        .project_access
        .as_ref()
        .is_some_and(|scope| scope.catalog_only)
    {
        return Ok(true);
    }
    crate::assistant::queued_weixin_access(app, id, &authorization.assistant_audience()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str, session: &str) -> OutboundText {
        serde_json::from_value(json!({"clientId":id,"text":"reply","sessionId":session})).unwrap()
    }

    fn file(id: &str, session: &str) -> OutboundFile {
        serde_json::from_value(json!({
            "clientId":id,"sessionId":session,"name":"example.txt","sha256":"digest",
            "accessRevision":"current","desktopGrant":false,"awaitingReceipt":false
        }))
        .unwrap()
    }

    #[test]
    fn repeated_project_timeouts_cannot_starve_unrelated_text_or_files() {
        let mut binding = Binding {
            context_token: Some("token".into()),
            access_revision: "current".into(),
            ..Default::default()
        };
        let check = DeliveryCheck::capture("current", None).unwrap();
        // Seventeen five-second reads cover the whole 80-second backoff.
        // A scan that always picks the first due row never gets to the tail.
        for index in 0..17 {
            let id = format!("notice-{index}");
            let mut notice = message(&id, "assistant");
            notice.check = Some(check.clone());
            notice.project_access = Some(ProjectReplyAccess {
                expires_at: Some(86_400),
                revision: "current".into(),
                reminder: Some((crate::project_reminders::Kind::Assigned, id)),
                catalog_only: true,
                sources: vec![],
                projects: vec![],
            });
            binding.outbox.push_back(notice);
        }
        let mut segment = binding.outbox[0].clone();
        segment.client_id = "notice-0-part-2".into();
        binding.outbox.push_back(segment);
        binding.outbox.push_back(message("personal", "assistant"));
        binding.file_outbox.push_back(file("report", "private"));
        let mut now = 100;
        for index in 0..17 {
            let Next::Text(row) = binding.next_delivery(now) else {
                panic!("fresh reminder missing");
            };
            let id = row.client_id.clone();
            assert_eq!(id, format!("notice-{index}"));
            now += 5;
            binding.defer_delivery(&id, check.clone(), now);
        }
        let mut restored: Binding =
            serde_json::from_slice(&serde_json::to_vec(&binding).unwrap()).unwrap();
        assert!(matches!(restored.next_delivery(now), Next::Text(m) if m.client_id == "personal"));
        restored.outbox.pop_back();
        assert!(matches!(restored.next_delivery(now), Next::File(f) if f.client_id == "report"));
        restored.file_outbox.clear();
        assert!(matches!(restored.next_delivery(now), Next::Text(m) if m.client_id == "notice-0"));
        restored.defer_delivery("notice-0", check, now);
        assert!(matches!(restored.next_delivery(now), Next::Text(m) if m.client_id == "notice-1"));
    }

    #[test]
    fn blocked_replies_keep_session_order_and_leave_other_files_runnable() {
        let mut binding = Binding {
            context_token: Some("token".into()),
            access_revision: "current".into(),
            ..Default::default()
        };
        let mut check = DeliveryCheck::capture("current", None).unwrap();
        check.expires_at = Some(107);
        binding.outbox.push_back(message("first", "team"));
        binding.outbox.push_back(message("second", "team"));
        binding.outbox.push_back(message("personal", "private"));
        binding.file_outbox.push_back(file("attachment", "team"));
        binding.file_outbox.push_back(file("document", "separate"));
        binding.defer_delivery("first", check.clone(), 100);
        assert!(matches!(binding.next_delivery(101), Next::Text(m) if m.client_id == "personal"));
        binding.outbox.retain(|m| m.client_id != "personal");
        assert!(matches!(binding.next_delivery(101), Next::File(f) if f.client_id == "document"));
        binding.file_outbox.retain(|f| f.client_id != "document");
        assert!(matches!(binding.next_delivery(101), Next::Wait(Some(d)) if d.as_secs() == 4));
        check = binding.outbox[0].check.clone().unwrap();
        binding.defer_delivery("first", check, 105);
        let restored: Binding =
            serde_json::from_slice(&serde_json::to_vec(&binding).unwrap()).unwrap();
        assert!(matches!(restored.next_delivery(106), Next::Wait(Some(d)) if d.as_secs() == 1));
        assert!(matches!(restored.next_delivery(107), Next::Text(m) if m.client_id == "first"));
        let expired = restored.outbox[0].check.as_ref().unwrap();
        assert_eq!(expired.expires_at, Some(107));
        assert!(!expired.allows(&restored, 107));
        assert_eq!(expired.failures, 2);
    }

    #[tokio::test]
    async fn project_outage_defers_exact_message_across_restart_and_revocation() {
        const CHILD: &str = "ECHO_WEIXIN_DELIVERY_QUEUE_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let home = tempfile::tempdir().unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "weixin::delivery::tests::project_outage_defers_exact_message_across_restart_and_revocation"])
                .env("ECHO_AGENT_HOME", home.path())
                .env(CHILD, "1")
                .output().unwrap();
            assert!(
                output.status.success()
                    && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
                "{output:?}"
            );
            return;
        }
        use axum::{routing::get, Json, Router};
        use std::sync::Arc;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let reader = crate::org::AssistantProjectReader::for_delivery_test(&format!(
            "http://{}",
            listener.local_addr().unwrap()
        ))
        .await;
        let project = crate::org::ProjectSessionBinding {
            account_id: reader.account_id().into(),
            project_id: Uuid::now_v7().to_string(),
            task_id: Some(Uuid::now_v7().to_string()),
        };
        let remote = project.clone();
        let status = Arc::new(AtomicU64::new(503));
        let response = status.clone();
        let router = Router::new().route(&format!("/api/v1/projects/{}",project.project_id), get(move || {
            let code = response.load(Ordering::SeqCst) as u16;
            let row = remote.clone();
            async move {
                (axum::http::StatusCode::from_u16(code).unwrap(),Json(json!({
                    "code": if code == 200 {0}else{1}, "data":{"id":row.project_id,"role":"admin",
                     "tasks":[{"id":row.task_id}],"scopeId":"scope"}
                })))
            }
        }));
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let mut binding = Binding {
            bot_id: "bot".into(),
            user_id: "person".into(),
            base_url: API_BASE.into(),
            context_token: Some("context".into()),
            access_revision: "current".into(),
            ..Default::default()
        };
        let deadline = chrono::Utc::now().timestamp() + 600;
        let check = DeliveryCheck {
            project: Some(project.clone()),
            revision: "current".into(),
            expires_at: Some(deadline),
            ..Default::default()
        };
        let mut result = message("project-reply", "work");
        result.check = Some(check.clone());
        binding.outbox.push_back(result);
        binding.outbox.push_back(message("private-reply", "person"));
        binding
            .file_outbox
            .push_back(file("private-file", "person"));
        save_binding(&binding).unwrap();
        let mut sent = vec![];
        for _ in 0..2 {
            let current = load_binding().unwrap().unwrap();
            let Next::Text(row) = current.next_delivery(deadline - 1) else {
                panic!("missing project reply")
            };
            let check = row.check.as_ref().unwrap();
            assert_eq!(row.client_id, "project-reply");
            assert_eq!(check.project.as_ref(), Some(&project));
            assert_eq!(check.expires_at, Some(deadline));
            assert_eq!(
                verify(
                    &current,
                    &row.client_id,
                    check,
                    reader.check_task_delivery(&project)
                )
                .await
                .unwrap(),
                None
            );
            let mut saved = load_binding().unwrap().unwrap();
            assert_eq!(saved.outbox[0].client_id, "project-reply");
            if sent.is_empty() {
                let Next::Text(text) = saved.next_delivery(chrono::Utc::now().timestamp()) else {
                    panic!("personal reply blocked")
                };
                sent.push(text.client_id.clone());
                saved.outbox.remove(1);
                let Next::File(file) = saved.next_delivery(chrono::Utc::now().timestamp()) else {
                    panic!("file blocked")
                };
                sent.push(file.client_id.clone());
                saved.file_outbox.pop_front();
                save_binding(&saved).unwrap();
            }
        }
        status.store(200, Ordering::SeqCst);
        let mut restored = load_binding().unwrap().unwrap();
        let Next::Text(row) = restored.next_delivery(deadline - 1) else {
            panic!("missing retry")
        };
        let check = row.check.as_ref().unwrap();
        assert_eq!(check.failures, 2);
        assert_eq!(
            verify(
                &restored,
                &row.client_id,
                check,
                reader.check_task_delivery(&project)
            )
            .await
            .unwrap(),
            Some(true)
        );
        sent.push(row.client_id.clone());
        status.store(403, Ordering::SeqCst);
        assert_eq!(
            verify(
                &restored,
                &row.client_id,
                check,
                reader.check_task_delivery(&project)
            )
            .await
            .unwrap(),
            Some(false)
        );
        let expired = DeliveryCheck {
            expires_at: Some(1),
            ..check.clone()
        };
        assert_eq!(
            verify(&restored, &row.client_id, &expired, std::future::pending())
                .await
                .unwrap(),
            Some(false)
        );
        assert_eq!(sent, ["private-reply", "private-file", "project-reply"]);
        restored.outbox.pop_front();
        assert!(matches!(restored.next_delivery(deadline), Next::Wait(None)));
        server.abort();
    }
}
