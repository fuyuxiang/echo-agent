use std::collections::BTreeSet;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

struct DesktopCatalog {
    root: PathBuf,
    installation_file: PathBuf,
}

static CATALOG: OnceLock<DesktopCatalog> = OnceLock::new();

/// Set by the desktop host before starting the embedded runtime.
pub fn register(root: PathBuf, installation_file: PathBuf) -> io::Result<()> {
    let root = dunce::canonicalize(root)?;
    let _ = CATALOG.set(DesktopCatalog {
        root,
        installation_file,
    });
    Ok(())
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
    let root = root()?;
    let path = dunce::canonicalize(path).ok()?;
    Some(path.strip_prefix(root).ok()?.to_path_buf())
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
    catalog_path(path).is_none_or(|path| {
        Installations::read().is_ok_and(|installations| installations.contains(&path))
    })
}
