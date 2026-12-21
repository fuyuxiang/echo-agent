use std::collections::BTreeSet;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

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
}

#[derive(serde::Deserialize)]
struct Manifest {
    experts: Vec<Expert>,
    skills: Vec<Skill>,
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
        self.0.contains(relative_path)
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
        Installations::read().is_ok_and(|installations| installations.contains(&path))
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
