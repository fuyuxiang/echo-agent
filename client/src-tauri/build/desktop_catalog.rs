pub(crate) fn write_desktop_catalog(
    manifest_dir: &std::path::Path,
    output: &std::path::Path,
    dev: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    use serde_json::{json, Value};
    use std::collections::HashSet;
    use std::fs;
    use std::path::Path;

    const INDEX: &str = "../src/lib/builtin-capabilities.json";
    const ROOT: &str = "resources/desktop-capabilities";
    let index: Value = serde_json::from_slice(&fs::read(manifest_dir.join(INDEX))?)?;
    let root = manifest_dir.join(ROOT);
    let entry = |path: &str, name: &str| -> Result<Option<Value>, Box<dyn std::error::Error>> {
        let file = root.join(path);
        let metadata = match fs::symlink_metadata(&file) {
            Ok(metadata) => metadata,
            Err(error) if dev && error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("{}: {error}", file.display()).into()),
        };
        if !metadata.is_file() || file.canonicalize()? != root.canonicalize()?.join(path) {
            return Err(format!("invalid desktop capability entry: {path}").into());
        }
        let raw = fs::read_to_string(&file)?;
        let mut lines = raw.lines();
        if lines.next() != Some("---") {
            return Err(format!("missing YAML frontmatter: {path}").into());
        }
        let fields: Vec<_> = lines.by_ref().take_while(|line| *line != "---").collect();
        if lines.next().is_none() {
            return Err(format!("incomplete capability definition: {path}").into());
        }
        let metadata: Value = serde_yaml::from_str(&fields.join("\n"))?;
        if metadata["name"].as_str() != Some(name) {
            return Err(format!("expected capability {name} at {path}").into());
        }
        Ok(Some(metadata))
    };
    let valid_id = |id: &str| {
        !id.is_empty()
            && id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    let skill_index = index["skills"].as_object().ok_or("missing skill index")?;
    let mut skills = Vec::new();
    for name in skill_index.keys() {
        if !valid_id(name) {
            return Err(format!("invalid built-in skill ID: {name}").into());
        }
        let path = format!("skills/{name}/SKILL.md");
        if entry(&path, name)?.is_some() {
            skills.push(json!({ "name": name, "path": path }));
        }
    }
    let mut ids = HashSet::new();
    let mut paths = HashSet::new();
    let mut experts = Vec::new();
    for (name, row) in index["experts"].as_object().ok_or("missing expert index")? {
        let id = row["id"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or("invalid expert ID")?;
        let default_file = format!("{name}.md");
        let file = row["file"].as_str().unwrap_or(&default_file);
        if file.contains(['/', '\\', ':'])
            || Path::new(file).extension().and_then(|value| value.to_str()) != Some("md")
            || !ids.insert(id)
            || !paths.insert(file.to_owned())
        {
            return Err(format!("invalid or duplicate built-in expert entry: {name}").into());
        }
        let path = format!("agents/{file}");
        let Some(metadata) = entry(&path, name)? else {
            continue;
        };
        let links: Vec<String> = serde_json::from_value(metadata["skills"].clone())?;
        if links
            .iter()
            .any(|link| !skill_index.contains_key(link.strip_prefix("bundled:").unwrap_or(link)))
        {
            return Err(format!("unknown built-in skill referenced by {name}").into());
        }
        experts.push(json!({ "id": id, "name": name, "path": path, "skills": links }));
    }
    fs::write(
        output.join("desktop-capabilities.json"),
        serde_json::to_vec(&json!({
            "experts": experts, "skills": skills
        }))?,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn deleted_dev_resource_leaves_inventory_and_is_required_for_release() {
        let fixture = tempfile::tempdir().unwrap();
        let manifest_dir = fixture.path().join("src-tauri");
        let resources = manifest_dir.join("resources/desktop-capabilities");
        let expert = resources.join("agents/original.md");
        let skill = resources.join("skills/sample/SKILL.md");
        let frontend = fixture.path().join("src/lib");
        let output = fixture.path().join("out");
        for directory in [
            expert.parent().unwrap(),
            skill.parent().unwrap(),
            &frontend,
            &output,
        ] {
            fs::create_dir_all(directory).unwrap();
        }
        fs::write(
            frontend.join("builtin-capabilities.json"),
            r#"{
            "experts": {"New name": {"id": "stable-expert", "file": "original.md"}},
            "skills": {"sample": {}}
        }"#,
        )
        .unwrap();
        fs::write(
            &expert,
            "---\nname: New name\nskills: [sample]\n---\nExpert",
        )
        .unwrap();
        fs::write(&skill, "---\nname: sample\n---\nSkill").unwrap();
        write_desktop_catalog(&manifest_dir, &output, false).unwrap();
        let read = || -> serde_json::Value {
            serde_json::from_slice(&fs::read(output.join("desktop-capabilities.json")).unwrap())
                .unwrap()
        };
        assert_eq!(read()["experts"][0]["id"], "stable-expert");
        let copied = fixture.path().join("copied.md");
        fs::copy(&expert, &copied).unwrap();
        fs::remove_file(expert).unwrap();
        assert!(write_desktop_catalog(&manifest_dir, &output, false).is_err());
        write_desktop_catalog(&manifest_dir, &output, true).unwrap();
        assert!(read()["experts"].as_array().unwrap().is_empty());
        assert_eq!(read()["skills"][0]["name"], "sample");
        assert!(copied.is_file());
    }
}
