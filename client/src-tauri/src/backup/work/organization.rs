//! The public layer stays independently importable. Only the encrypted
//! layer contains organization identities, protected rows and their journals.
use super::*;

pub(super) fn check_generation(generation: Option<u64>) -> Result<(), String> {
    if generation.is_some_and(|expected| crate::org::knowledge_account_generation() != expected) {
        return Err("组织账号已改变，请重新核验备份。".into());
    }
    Ok(())
}

pub(super) struct Export {
    pub bindings: Bindings,
    selection: Selection,
    available: HashSet<String>,
    links: SideChats,
}

impl Export {
    pub fn prepare(
        home: &Path,
        selection: Selection,
        mut links: SideChats,
    ) -> Result<Self, String> {
        let mut bindings = sessions::bindings(home)?;
        let current = catalog_with(home, &mut links, &bindings)?;
        let selection = resolve_selection(&current, selection, &mut links)?;
        let selected: HashSet<_> = selection.session_ids.iter().collect();
        bindings.retain(|s, _| selected.contains(s));
        for (parent, children) in &links {
            for child in children {
                if bindings.get(parent) != bindings.get(child) {
                    return Err("侧边对话与主任务的组织归属不一致，请核对记录。".into());
                }
            }
        }
        let available = current
            .projects
            .iter()
            .flat_map(|g| g.sessions.iter().map(|s| s.id.clone()))
            .collect();
        Ok(Self {
            bindings,
            selection,
            available,
            links,
        })
    }

    pub fn save(
        self,
        home: &Path,
        destination: &Path,
        files: &[PathBuf],
        password: &str,
        generation: Option<u64>,
    ) -> Result<(), String> {
        let Self {
            selection,
            available,
            links,
            bindings,
        } = self;
        if !bindings.is_empty() {
            if generation.is_none() {
                return Err("请先核验组织权限".into());
            }
            sealed::validate_password(password)?;
        }
        check_generation(generation)?;
        let public = stage_dir(home)?;
        projects::export_including(
            home,
            public.path(),
            &selection.project_ids,
            &selection.discussion_ids,
            &selection.session_ids,
            &available,
            &bindings,
        )?;
        let (protected, personal): (Vec<_>, Vec<_>) = selection
            .session_ids
            .into_iter()
            .partition(|s| bindings.contains_key(s));
        sessions::export(home, public.path(), &personal)?;
        let (team_links, local_links): (SideChats, SideChats) = links
            .into_iter()
            .partition(|(s, _)| bindings.contains_key(s));
        let count = protected.len() - side_chat_link_count(&team_links);
        if count > 0 {
            let private = stage_dir(home)?;
            projects::split_index(public.path(), private.path(), &bindings)?;
            sessions::export_organization(
                home,
                private.path(),
                &protected,
                &bindings,
                personal.len(),
            )?;
            let scratch = stage_dir(home)?;
            let payload = scratch.path().join("private.zip");
            pack(
                private.path(),
                &payload,
                team_links,
                &[],
                count,
                bindings,
                generation,
            )?;
            sealed::seal(&payload, &public.path().join(ENCRYPTED), password)?;
        }
        pack(
            public.path(),
            destination,
            local_links,
            files,
            count,
            Bindings::new(),
            generation,
        )
    }
}

pub(super) struct Opened {
    pub manifest: WorkArchive,
    stage: TempDir,
}

impl Opened {
    // The archive is authenticated and checked in a private directory. Never
    // replace the personal preview if the password or the account check fails.
    pub fn decrypt(home: &Path, locked: &Candidate, password: &str) -> Result<Self, String> {
        if !locked.preview.organization_locked {
            return Err("当前备份没有待解锁的组织任务".into());
        }
        let scratch = stage_dir(home)?;
        let payload = scratch.path().join("private.zip");
        sealed::open(&locked.stage.path().join(ENCRYPTED), &payload, password)?;
        let stage = stage_dir(home)?;
        let manifest = unpack_layer(&payload, stage.path(), true)?;
        if manifest.organization_count != locked.manifest.organization_count
            || manifest
                .bindings
                .iter()
                .any(|(s, b)| uuid::Uuid::parse_str(s).is_err() || !sessions::valid_binding(b))
        {
            return Err("备份中的组织任务关联无效".into());
        }
        let mut missing: HashSet<_> = manifest.bindings.keys().map(String::as_str).collect();
        for entry in manifest
            .files
            .iter()
            .filter(|e| e.name.ends_with("/summary.json"))
        {
            let summary: serde_json::Value = serde_json::from_slice(
                &shell_fs::read_regular_file_bounded(&stage.path().join(&entry.name), 1024 * 1024)?,
            )
            .map_err(error)?;
            if !summary["id"].as_str().is_some_and(|s| missing.remove(s)) {
                return Err("组织会话与授权记录不匹配".into());
            }
        }
        if !missing.is_empty() {
            return Err("组织会话备份不完整".into());
        }
        Ok(Self { manifest, stage })
    }

    pub fn combine(self, home: &Path, locked: &Candidate) -> Result<Candidate, String> {
        let Self {
            mut manifest,
            stage,
        } = self;
        let mut remaining = MAX_TOTAL;
        for f in &manifest.files {
            remaining = remaining.checked_sub(f.bytes).ok_or("备份内容过大")?;
        }
        for entry in &locked.manifest.files {
            if matches!(entry.name.as_str(), ENCRYPTED | "projects.json") {
                continue;
            }
            remaining = remaining.checked_sub(entry.bytes).ok_or("备份内容过大")?;
            let dest = stage.path().join(&entry.name);
            std::fs::create_dir_all(dest.parent().ok_or("备份路径无效")?).map_err(error)?;
            // Keep both previews independent without copying large artifacts.
            let source = locked.stage.path().join(&entry.name);
            if std::fs::hard_link(&source, &dest).is_err() {
                // Removable volumes may not support hard links. Never overwrite
                // an existing path when falling back to a verified copy.
                let input = shell_fs::open_regular_file_no_follow(&source)?;
                let output = File::create_new(&dest).map_err(error)?;
                let (bytes, digest) = copy_hash(input, output, entry.bytes)?;
                if bytes != entry.bytes || digest != entry.sha256 {
                    return Err("临时备份文件校验失败，请重新选择备份。".into());
                }
            }
            manifest.files.push(entry.clone());
        }
        for (k, v) in &locked.manifest.side_chats {
            if manifest.side_chats.insert(k.clone(), v.clone()).is_some() {
                return Err("备份中的侧边对话关联冲突".into());
            }
        }
        let mut next = preview(home, Path::new(&locked.preview.file_name), stage, manifest)?;
        next.preview.token.clone_from(&locked.preview.token);
        Ok(next)
    }
}
