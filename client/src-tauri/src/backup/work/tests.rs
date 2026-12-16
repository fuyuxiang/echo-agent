//! The portable ZIP path, using two isolated profiles and real Runtime records.
//! No process home overrides, desktop dialogs or live application state.
use super::*;
use echo_agent_runtime::util::echo_agent_home::encode_cwd_dirname;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;

fn folder(root: &Path, name: &str) -> PathBuf {
    let dir = root.join(name);
    fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
}

fn write_session(home: &Path, cwd: &Path, id: &str, title: &str, text: &str) {
    let cwd = cwd.to_str().unwrap();
    let root = home.join("sessions").join(encode_cwd_dirname(cwd));
    let path = root.join(id);
    fs::create_dir_all(&path).unwrap();
    fs::write(root.join(".cwd"), cwd).unwrap();
    let summary = json!({
        "info":{"id":id,"cwd":cwd},
        "session_summary":title, "generated_title":title, "title_is_manual":true,
        "created_at":"2026-01-01T12:00:00Z","updated_at":"2026-01-01T12:00:00Z",
        "num_messages":1,"num_chat_messages":0,"current_model_id":"gpt-5.4","chat_format_version":1
    });
    fs::write(path.join("summary.json"), summary.to_string()).unwrap();
    let event = json!({
        "jsonrpc":"2.0","method":"session/update",
        "params":{"sessionId":id,"update":{
            "sessionUpdate":"user_message_chunk","content":{"type":"text","text":text}
        }}
    });
    fs::write(path.join("updates.jsonl"), format!("{event}\n")).unwrap();
}

fn export_zip(home: &Path, destination: &Path, mut links: SideChats, attached: &[PathBuf]) {
    let source = catalog(home, &mut links).unwrap();
    let all = Selection {
        all: true,
        project_ids: vec![],
        discussion_ids: vec![],
        session_ids: vec![],
    };
    let scope = resolve_selection(&source, all, &mut links).unwrap();
    let available = source
        .projects
        .iter()
        .flat_map(|g| g.sessions.iter().map(|s| s.id.clone()))
        .collect();
    let stage = stage_dir(home).unwrap();
    projects::export(
        home,
        stage.path(),
        &scope.project_ids,
        &scope.discussion_ids,
        &scope.session_ids,
        &available,
    )
    .unwrap();
    sessions::export(home, stage.path(), &scope.session_ids).unwrap();
    write_archive(stage.path(), destination, links, attached).unwrap();
}

#[test]
fn catalog_counts_excluded_organization_tasks_once_without_disclosing_them() {
    let tmp = tempfile::tempdir().unwrap();
    let home = folder(tmp.path(), "source");
    let cwd = folder(tmp.path(), "workspace");
    let local = uuid::Uuid::now_v7().to_string();
    let bound = uuid::Uuid::now_v7().to_string();
    let other = uuid::Uuid::now_v7().to_string();
    let bindings = folder(&home, "project-sessions");
    write_session(&home, &cwd, &local, "个人任务", "可以备份");
    for id in [&bound, &other] {
        write_session(&home, &cwd, id, "组织任务", "不随备份迁移");
        fs::write(bindings.join(format!("{id}.json")), "{}").unwrap();
    }
    crate::projects::write_to(&home.join("echoagent-projects.json"), &[json!({
        "id":"test","name":"个人项目","cwd":cwd,
        "tasks":[{"id":"task","sessionId":bound,"title":"组织任务"}],
        "conversations":[{"sessionId":bound,"title":"组织任务"},{"sessionId":local,"title":"个人任务"}]
    })]).unwrap();
    let data = catalog(&home, &mut SideChats::new()).unwrap();
    let wire = serde_json::to_value(&data).unwrap();
    assert_eq!(wire["excludedOrganizationTasks"], 2);
    assert_eq!(wire["projects"][0]["excludedOrganizationTasks"], 1);
    assert_eq!(data.projects[0].sessions.len(), 1);
    assert_eq!(data.projects[0].sessions[0].id, local);
    assert!(data.sessions.is_empty());
    let raw = wire.to_string();
    assert!(!raw.contains("组织任务") && !raw.contains(&bound) && !raw.contains(&other));
}

#[test]
fn migration_preserves_project_chat_side_chat_archive_and_opted_in_file() {
    let tmp = tempfile::tempdir().unwrap();
    let source = folder(tmp.path(), "source");
    let old_dir = folder(tmp.path(), "old-project");
    let home = folder(tmp.path(), "new-profile");
    let workspace = folder(tmp.path(), "new-workspace");
    let zip = tmp.path().join("工作记录.zip");
    let parent = uuid::Uuid::now_v7().to_string();
    let side = uuid::Uuid::now_v7().to_string();
    let archived = uuid::Uuid::now_v7().to_string();
    write_session(&source, &old_dir, &parent, "首页文案", "请精简首屏");
    write_session(&source, &old_dir, &side, "侧边对话", "如何翻译");
    write_session(&source, &old_dir, &archived, "季度复盘", "归档的工作记录");
    let mut state = crate::meta::EchoAgentState::default();
    state.archived_sessions.push(archived.clone());
    for id in [&parent, &side, &archived] {
        state
            .session_workspaces
            .insert(id.to_owned(), old_dir.to_string_lossy().into_owned());
    }
    fs::write(
        source.join("echoagent-state.json"),
        serde_json::to_vec(&state).unwrap(),
    )
    .unwrap();
    crate::projects::write_to(&source.join("echoagent-projects.json"),&[json!({
        "id":"website","name":"官网改版","cwd":old_dir,"createdAt":"2026-01-01T12:00:00Z",
        "conversations":[{"sessionId":parent,"title":"首页文案","createdAt":"2026-01-01T12:00:00Z"}],
        "activity":[{"kind":"comment","id":"greeting","content":"讨论区发言"}]
    })]).unwrap();
    let note = old_dir.join("首屏.md");
    fs::write(&note, "选中的附件").unwrap();
    fs::write(old_dir.join("unrelated.txt"), "never export this").unwrap();
    fs::write(source.join("config.toml"), "secret-profile").unwrap();
    let links = SideChats::from([(parent, side)]);
    export_zip(&source, &zip, links, &[note]);
    let candidate = inspect(&home, &zip).unwrap();
    let preview = &candidate.preview;
    assert_eq!(
        (preview.projects, preview.conversations, preview.files),
        (1, 3, 1)
    );
    assert_eq!((preview.added, preview.skipped), (3, 0));
    assert_eq!(preview.missing_folders, ["官网改版"]);
    assert!(!home.join("echoagent-projects.json").exists());
    for e in &candidate.manifest.files {
        let raw = fs::read(candidate.stage.path().join(&e.name)).unwrap();
        let raw = String::from_utf8_lossy(&raw);
        assert!(!raw.contains("never export this") && !raw.contains("secret-profile"));
    }

    // Force a late project publication failure after the sessions and the
    // opted-in file have been staged. The existing file must survive and
    // neither imported history nor a live attachment directory may remain.
    let blocked_home = folder(tmp.path(), "blocked-profile");
    let blocked_base = folder(tmp.path(), "blocked-workspace");
    fs::write(blocked_home.join("projects"), "keep me").unwrap();
    let blocked = inspect(&blocked_home, &zip).unwrap();
    let failure = apply(&blocked_home, &blocked_base, &blocked).err().unwrap();
    assert!(failure.contains("项目备份失败"), "{failure}");
    assert_eq!(
        fs::read_to_string(blocked_home.join("projects")).unwrap(),
        "keep me"
    );
    assert!(sessions::list(&blocked_home).unwrap().is_empty());
    let rolled_back =
        crate::meta::read_state_from(&blocked_home.join("echoagent-state.json"), true).unwrap();
    assert!(rolled_back.session_workspaces.is_empty());
    assert!(rolled_back.session_projects.is_empty());
    assert!(rolled_back.archived_sessions.is_empty());
    assert!(!fs::read_dir(&blocked_base).unwrap().any(|item| item
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with("Echo-导入文件-")));

    let imported = apply(&home, &workspace, &candidate).unwrap();
    assert_eq!((imported.added, imported.skipped), (3, 0));
    let mut restored_links = imported.side_chats;
    let result = catalog(&home, &mut restored_links).unwrap();
    assert_eq!(result.projects.len(), 1);
    let project = &result.projects[0];
    assert_eq!(imported.pending_folders.len(), 1);
    assert_eq!(imported.pending_folders[0].id, project.id);
    assert_eq!(imported.pending_folders[0].name, project.name);
    assert_eq!(project.name, "官网改版");
    assert!(project.discussion);
    assert_eq!(project.sessions.len(), 1);
    assert_eq!(restored_links.len(), 1);
    assert!(restored_links.contains_key(&project.sessions[0].id));
    let parent_id = &project.sessions[0].id;
    let child_id = &restored_links[parent_id];
    let state = crate::meta::read_state_from(&home.join("echoagent-state.json"), true).unwrap();
    assert_eq!(
        state.session_workspaces[parent_id],
        state.session_workspaces[child_id]
    );
    assert!(!state.session_projects.contains_key(child_id));
    assert_eq!(result.sessions.len(), 1);
    assert!(result.sessions[0].archived);
    let directory = PathBuf::from(imported.files_directory.unwrap());
    assert!(directory.starts_with(&workspace));
    let files = fs::read_dir(directory)
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(fs::read_to_string(files[0].path()).unwrap(), "选中的附件");

    let duplicate = inspect(&home, &zip).unwrap();
    assert_eq!((duplicate.preview.added, duplicate.preview.skipped), (0, 3));
    let repeated = apply(&home, &workspace, &duplicate).unwrap();
    assert_eq!(repeated.side_chats, restored_links);
    assert_eq!(projects::list(&home, &HashSet::new()).unwrap().len(), 1);
    assert_eq!(sessions::list(&home).unwrap().len(), 3);
    assert_eq!(fs::read_to_string(files[0].path()).unwrap(), "选中的附件");
    projects::relink(&home, &project.id, &folder(tmp.path(), "relocated")).unwrap();
    let catalogue = home.join("echoagent-projects.json");
    let mut renamed = crate::projects::read_from(&catalogue).unwrap();
    renamed[0]["name"] = json!("本机新项目名");
    renamed[0]["conversations"][0]["title"] = json!("本机新任务名");
    crate::projects::write_to(&catalogue, &renamed).unwrap();
    let after_link = inspect(&home, &zip).unwrap();
    assert!(after_link.preview.missing_folders.is_empty());
    assert_eq!(
        (after_link.preview.added, after_link.preview.skipped),
        (0, 3)
    );
    let imported_again = apply(&home, &workspace, &after_link).unwrap();
    assert_eq!(
        imported_again.project_id.as_deref(),
        Some(project.id.as_str())
    );
    assert_eq!(crate::projects::read_from(&catalogue).unwrap(), renamed);
}

#[test]
fn reimport_after_followup_preserves_the_extended_conversation() {
    use std::io::Write;
    let tmp = tempfile::tempdir().unwrap();
    let source = folder(tmp.path(), "old");
    let home = folder(tmp.path(), "new");
    let base = folder(tmp.path(), "workspace");
    let zip = tmp.path().join("old.zip");
    let id = uuid::Uuid::now_v7().to_string();
    write_session(&source, &base, &id, "项目任务", "第一轮");
    let history = source
        .join("sessions")
        .join(encode_cwd_dirname(base.to_str().unwrap()))
        .join(&id)
        .join("chat_history.jsonl");
    let prompt = |text: &str| format!("{}\n", json!({"type":"system","content":text}));
    fs::write(history, prompt("初始设置")).unwrap();
    export_zip(&source, &zip, SideChats::new(), &[]);
    let old = inspect(&home, &zip).unwrap();
    let local = apply(&home, &base, &old).unwrap().session_id.unwrap();
    let state = crate::meta::read_state_from(&home.join("echoagent-state.json"), true).unwrap();
    let dir = home
        .join("sessions")
        .join(encode_cwd_dirname(&state.session_workspaces[&local]))
        .join(&local);
    let path = dir.join("updates.jsonl");
    let chat = dir.join("chat_history.jsonl");
    assert_eq!(fs::read_to_string(&chat).unwrap(), prompt("初始设置"));
    let summary_path = dir.join("summary.json");
    let mut summary: Value = serde_json::from_slice(&fs::read(&summary_path).unwrap()).unwrap();
    summary["generated_title"] = json!("我改过的名字");
    fs::write(&summary_path, summary.to_string()).unwrap();
    let renamed = inspect(&home, &zip).unwrap();
    assert_eq!((renamed.preview.added, renamed.preview.skipped), (0, 1));
    let roundtrip = tmp.path().join("renamed.zip");
    export_zip(&home, &roundtrip, SideChats::new(), &[]);
    let original_machine = inspect(&source, &roundtrip).unwrap();
    assert_eq!(
        (
            original_machine.preview.added,
            original_machine.preview.skipped
        ),
        (0, 1)
    );
    let mut event: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    event["params"]["update"]["content"]["text"] = json!("继续聊");
    writeln!(
        fs::OpenOptions::new().append(true).open(&path).unwrap(),
        "{event}"
    )
    .unwrap();
    fs::write(&chat, prompt("换模型后的设置")).unwrap();
    let original = fs::read(&path).unwrap();
    let duplicate = inspect(&home, &zip).unwrap();
    assert_eq!((duplicate.preview.added, duplicate.preview.skipped), (0, 1));
    let result = apply(&home, &base, &duplicate).unwrap();
    assert_eq!(result.session_id.as_deref(), Some(local.as_str()));
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(fs::read_to_string(&chat).unwrap(), prompt("换模型后的设置"));
    assert_eq!(sessions::list(&home).unwrap()[0].title, "我改过的名字");
    assert_eq!(sessions::list(&home).unwrap().len(), 1);

    // Changing an earlier message instead of appending is a true conflict.
    fs::write(&path, format!("{event}\n{event}\n")).unwrap();
    let conflict = inspect(&home, &zip).unwrap();
    assert_eq!((conflict.preview.added, conflict.preview.skipped), (1, 0));
}

#[test]
fn same_id_and_title_with_different_history_preserves_both() {
    let tmp = tempfile::tempdir().unwrap();
    let source = folder(tmp.path(), "source");
    let home = folder(tmp.path(), "home");
    let base = folder(tmp.path(), "workspace");
    let zip = tmp.path().join("task.zip");
    let id = uuid::Uuid::now_v7().to_string();
    write_session(&source, &base, &id, "同名任务", "带来的历史");
    write_session(&home, &base, &id, "同名任务", "本机的历史");
    export_zip(&source, &zip, SideChats::new(), &[]);
    let c = inspect(&home, &zip).unwrap();
    assert_eq!((c.preview.added, c.preview.skipped), (1, 0));
    let result = apply(&home, &base, &c).unwrap();
    assert_ne!(result.session_id.as_deref(), Some(id.as_str()));
    let records = sessions::list(&home).unwrap();
    assert_eq!(records.len(), 2);
    let mut texts = HashSet::new();
    for entry in walkdir::WalkDir::new(home.join("sessions")) {
        let entry = entry.unwrap();
        if entry.file_name() == "updates.jsonl" {
            let raw = fs::read_to_string(entry.path()).unwrap();
            let event: Value = serde_json::from_str(raw.lines().next().unwrap()).unwrap();
            texts.insert(
                event["params"]["update"]["content"]["text"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
            );
        }
    }
    assert_eq!(
        texts,
        HashSet::from(["带来的历史".to_owned(), "本机的历史".to_owned()])
    );
    let repeated = inspect(&home, &zip).unwrap();
    assert_eq!((repeated.preview.added, repeated.preview.skipped), (0, 1));
}

#[test]
fn staged_edit_after_preview_does_not_install_any_records() {
    let tmp = tempfile::tempdir().unwrap();
    let source = folder(tmp.path(), "source");
    let home = folder(tmp.path(), "home");
    let base = folder(tmp.path(), "workspace");
    let zip = tmp.path().join("task.zip");
    write_session(
        &source,
        &base,
        &uuid::Uuid::now_v7().to_string(),
        "记录",
        "内容",
    );
    export_zip(&source, &zip, SideChats::new(), &[]);
    let c = inspect(&home, &zip).unwrap();
    // Still valid JSON, same number of projects and sessions.
    fs::write(c.stage.path().join("projects.json"), b"[  ]").unwrap();
    assert!(apply(&home, &base, &c).is_err());
    assert!(!home.join("echoagent-state.json").exists());
    assert!(!home.join("echoagent-projects.json").exists());
    assert_eq!(sessions::list(&home).unwrap().len(), 0);
}

#[test]
fn rejects_zip_checksum_mismatch_and_untrusted_paths_before_publication() {
    let tmp = tempfile::tempdir().unwrap();
    let home = folder(tmp.path(), "home");
    let file = tmp.path().join("invalid.zip");
    let expected = format!("{:x}", Sha256::digest(b"[]"));
    for name in [
        "projects.json",
        "../outside",
        "projects/bad/assets/../outside",
        "projects/id/assets/1.bin:stream",
    ] {
        let mut zip = ZipWriter::new(File::create(&file).unwrap());
        let options = SimpleFileOptions::default();
        let mut files = vec![json!({"name":"projects.json","bytes":2,"sha256":expected})];
        zip.start_file("projects.json", options).unwrap();
        if name == "projects.json" {
            // Same byte length, wrong SHA-256.
            zip.write_all(b"{}").unwrap();
        } else {
            zip.write_all(b"[]").unwrap();
            files.push(json!({"name":name,"bytes":2,"sha256":expected}));
            zip.start_file("unused", options).unwrap();
            zip.write_all(b"[]").unwrap();
        }
        zip.start_file(MANIFEST, options).unwrap();
        let manifest = json!({"version":VERSION,"createdAt":"2026-01-01T12:00:00Z","files":files,"sideChats":{}});
        zip.write_all(manifest.to_string().as_bytes()).unwrap();
        zip.finish().unwrap();
        let failure = unpack(&file, &folder(tmp.path(), "stage")).err().unwrap();
        if name == "projects.json" {
            assert!(failure.contains("校验失败"), "{failure}");
        } else {
            assert!(!allowed(name));
            assert!(failure.contains("无效条目"), "{failure}");
        }
    }
    assert!(!tmp.path().join("outside").exists());
    assert!(!home.join("echoagent-projects.json").exists());
}
