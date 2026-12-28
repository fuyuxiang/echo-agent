use std::collections::BTreeSet;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use crate::implementations::read_file::ReadSnapshot;
use crate::implementations::skills::types::{SkillInfo, SkillScope};

#[derive(serde::Deserialize)]
pub struct Expert {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    pub skills: Vec<String>,
}

#[derive(serde::Deserialize)]
struct Skill {
    name: String,
    path: PathBuf,
    #[serde(default)]
    internal: bool,
}

#[derive(serde::Deserialize)]
struct Manifest {
    experts: Vec<Expert>,
    skills: Vec<Skill>,
    #[serde(default)]
    references: Vec<SkillReference>,
}

#[derive(serde::Deserialize)]
pub struct SkillReference {
    path: PathBuf,
    skills: Vec<String>,
    contents: String,
}

struct DesktopCatalog {
    root: PathBuf,
    installation_file: PathBuf,
    manifest: Manifest,
}

static CATALOG: OnceLock<DesktopCatalog> = OnceLock::new();

/// Set by the desktop host before starting the embedded runtime.
pub fn register(root: PathBuf, installation_file: PathBuf, manifest: &[u8]) -> io::Result<()> {
    let root = dunce::canonicalize(root)?;
    let manifest: Manifest = serde_json::from_slice(manifest)?;
    for directory in ["agents", "skills"] {
        let path = root.join(directory);
        if !std::fs::symlink_metadata(&path)?.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("invalid catalog directory: {}", path.display()),
            ));
        }
    }
    for path in manifest
        .experts
        .iter()
        .map(|expert| &expert.path)
        .chain(manifest.skills.iter().map(|skill| &skill.path))
    {
        if !entry_exists(&root, path) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "missing or invalid catalog entry: {}",
                    root.join(path).display()
                ),
            ));
        }
    }
    let _ = CATALOG.set(DesktopCatalog {
        root,
        installation_file,
        manifest,
    });
    Ok(())
}

fn entry_exists(root: &Path, relative: &Path) -> bool {
    let path = root.join(relative);
    path.is_file() && dunce::canonicalize(&path).is_ok_and(|actual| actual == path)
}

impl DesktopCatalog {
    fn reference_for_read(&self, requested: &Path) -> Option<&SkillReference> {
        let requested = dunce::simplified(requested);
        let mut relative = PathBuf::new();
        for component in requested.strip_prefix(&self.root).ok()?.components() {
            match component {
                Component::Normal(part) => relative.push(part),
                Component::CurDir => {}
                Component::ParentDir if relative.pop() => {}
                _ => return None,
            }
        }
        let reference = self
            .manifest
            .references
            .iter()
            .find(|entry| entry.path == relative)?;
        let canonical = self.root.join(&reference.path);
        (entry_exists(&self.root, &reference.path)
            && dunce::canonicalize(requested).ok().as_deref() == Some(canonical.as_path()))
        .then_some(reference)
    }
}

pub fn reference_for_read(path: &Path) -> Option<&'static SkillReference> {
    CATALOG.get()?.reference_for_read(path)
}

impl SkillReference {
    /// A package must be installed and available to this session. Expert skills
    /// preloaded into the prompt may be absent from the slash-command inventory.
    pub fn snapshot(
        &self,
        session: &str,
        path: &Path,
        workspace: &Path,
        preloaded: &[String],
        available: &[SkillInfo],
    ) -> Option<ReadSnapshot> {
        let catalog = CATALOG.get()?;
        let installations = Installations::read().unwrap_or_default();
        self.snapshot_in(
            catalog,
            &installations,
            session,
            path,
            workspace,
            preloaded,
            available,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn snapshot_in(
        &self,
        catalog: &DesktopCatalog,
        installations: &Installations,
        session: &str,
        path: &Path,
        workspace: &Path,
        preloaded: &[String],
        available: &[SkillInfo],
    ) -> Option<ReadSnapshot> {
        let canonical = catalog.root.join(&self.path);
        if canonical.starts_with(dunce::canonicalize(workspace).ok()?) {
            return None;
        }
        let active = catalog.manifest.skills.iter().any(|skill| {
            if !self.skills.contains(&skill.name)
                || !(skill.internal || installations.contains(&skill.path))
                || !entry_exists(&catalog.root, &skill.path)
            {
                return false;
            }
            let entry = catalog.root.join(&skill.path);
            preloaded.iter().any(|name| {
                name.strip_prefix("bundled:")
                    .unwrap_or(name)
                    .eq_ignore_ascii_case(&skill.name)
                    || Path::new(name) == entry.as_path()
            }) || available.iter().any(|listed| {
                listed.enabled
                    && listed.scope == SkillScope::Bundled
                    && Path::new(&listed.path) == entry.as_path()
            })
        });
        if !active
            || !catalog
                .reference_for_read(path)
                .is_some_and(|entry| std::ptr::eq(entry, self))
        {
            return None;
        }
        Some(ReadSnapshot::new(
            session.to_owned(),
            path.to_owned(),
            canonical,
            self.contents.as_bytes().to_vec(),
        ))
    }
}

pub fn experts() -> &'static [Expert] {
    CATALOG
        .get()
        .map_or(&[], |catalog| &catalog.manifest.experts)
}

pub fn expert_id(path: &Path) -> Option<&'static str> {
    let relative = catalog_path(path)?;
    experts()
        .iter()
        .find(|expert| expert.path == relative)
        .map(|expert| expert.id.as_str())
}

pub fn skill_paths() -> impl Iterator<Item = (&'static str, PathBuf)> {
    CATALOG.get().into_iter().flat_map(|catalog| {
        catalog
            .manifest
            .skills
            .iter()
            .filter(|skill| entry_exists(&catalog.root, &skill.path))
            .map(|skill| (skill.name.as_str(), catalog.root.join(&skill.path)))
    })
}

/// Internal desktop skills ship with the application and require no installation state.
pub fn is_internal_skill(path: &Path) -> bool {
    catalog_path(path).is_some_and(|relative| is_internal_catalog_path(&relative))
}

fn is_internal_catalog_path(relative: &Path) -> bool {
    CATALOG.get().is_some_and(|catalog| {
        catalog
            .manifest
            .skills
            .iter()
            .any(|skill| skill.internal && skill.path == relative)
    })
}

pub fn root() -> Option<&'static Path> {
    CATALOG.get().map(|catalog| catalog.root.as_path())
}

pub fn installation_file() -> Option<&'static Path> {
    CATALOG
        .get()
        .map(|catalog| catalog.installation_file.as_path())
}

pub fn catalog_path(path: &Path) -> Option<PathBuf> {
    let catalog = CATALOG.get()?;
    let actual = dunce::canonicalize(path).ok()?;
    let relative = actual.strip_prefix(&catalog.root).ok()?;
    let declared = catalog
        .manifest
        .experts
        .iter()
        .any(|entry| entry.path == relative)
        || catalog
            .manifest
            .skills
            .iter()
            .any(|entry| entry.path == relative);
    (declared && entry_exists(&catalog.root, relative)).then(|| relative.to_path_buf())
}

#[derive(Default)]
pub struct Installations(BTreeSet<PathBuf>);

impl Installations {
    pub fn read() -> io::Result<Self> {
        let Some(path) = installation_file() else {
            return Ok(Self::default());
        };
        match std::fs::read(path) {
            Ok(bytes) => Ok(Self(serde_json::from_slice(&bytes)?)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error),
        }
    }

    pub fn contains(&self, relative_path: &Path) -> bool {
        self.0.contains(relative_path) || is_internal_catalog_path(relative_path)
    }

    pub fn set(&mut self, relative_path: PathBuf, installed: bool) {
        if installed {
            self.0.insert(relative_path);
        } else {
            self.0.remove(&relative_path);
        }
    }

    pub fn encode(&self) -> serde_json::Result<Vec<u8>> {
        serde_json::to_vec(&self.0)
    }
}

pub fn is_available(path: &Path) -> bool {
    let Some(root) = root() else { return true };
    if !under_catalog(path, root) {
        return true;
    }
    catalog_path(path).is_some_and(|path| {
        is_internal_catalog_path(&path)
            || Installations::read().is_ok_and(|installations| installations.contains(&path))
    })
}

pub fn is_available_in(path: &Path, installations: &Installations) -> bool {
    root().is_none_or(|root| !under_catalog(path, root))
        || catalog_path(path).is_some_and(|relative| installations.contains(&relative))
}

fn under_catalog(path: &Path, root: &Path) -> bool {
    dunce::simplified(path).starts_with(root)
        || dunce::canonicalize(path).is_ok_and(|path| path.starts_with(root))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn builtin_reference_pins_only_a_declared_document_for_an_installed_skill() {
        use crate::implementations::read_file::verified_read_contents;
        use std::fs;

        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let entry = Path::new("skills/caller/SKILL.md");
        let reference = Path::new("skills/shared/references/contract.md");
        let path = root.join(reference);
        let workspace = root.join("workspace");
        fs::create_dir(&workspace).unwrap();
        fs::create_dir_all(root.join(entry).parent().unwrap()).unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(root.join(entry), "Skill entry").unwrap();
        fs::write(&path, "packaged document").unwrap();
        let sibling = path.with_file_name("unlisted.md");
        fs::write(&sibling, "unlisted document").unwrap();
        let catalog = DesktopCatalog {
            installation_file: root.join("installed.json"),
            root: root.clone(),
            manifest: serde_json::from_value(serde_json::json!({
                "experts": [],
                "skills": [{"name": "caller", "path": entry}],
                "references": [{"path": reference, "skills": ["caller"], "contents": "packaged document"}]
            })).unwrap(),
        };
        let requested = root.join("skills/caller/../shared/references/contract.md");
        let entry_for_read = catalog.reference_for_read(&requested).unwrap();
        let names = ["bundled:caller".to_owned()];
        let mut installed = Installations::default();
        assert!(
            entry_for_read
                .snapshot_in(
                    &catalog,
                    &installed,
                    "session",
                    &requested,
                    &workspace,
                    &names,
                    &[]
                )
                .is_none()
        );
        installed.set(entry.to_owned(), true);
        assert!(
            entry_for_read
                .snapshot_in(
                    &catalog,
                    &installed,
                    "session",
                    &requested,
                    &workspace,
                    &[],
                    &[]
                )
                .is_none()
        );
        assert!(
            entry_for_read
                .snapshot_in(
                    &catalog,
                    &installed,
                    "session",
                    &requested,
                    &root,
                    &names,
                    &[]
                )
                .is_none()
        );
        assert!(catalog.reference_for_read(&sibling).is_none());
        let snapshot = entry_for_read
            .snapshot_in(
                &catalog,
                &installed,
                "session",
                &requested,
                &workspace,
                &names,
                &[],
            )
            .unwrap();
        fs::write(&path, "changed on disk").unwrap();
        assert!(!snapshot.matches("another-session", &requested));
        snapshot
            .scope(async {
                assert_eq!(
                    verified_read_contents(&requested).unwrap(),
                    Some((path.clone(), b"packaged document".to_vec()))
                );
                assert!(verified_read_contents(&sibling).is_err());
            })
            .await;
        #[cfg(unix)]
        {
            fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(&sibling, &path).unwrap();
            assert!(catalog.reference_for_read(&requested).is_none());
        }
    }
}
