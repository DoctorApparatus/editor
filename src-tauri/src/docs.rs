//! Markdown documents from the folders in `[docs] dirs`. Reads and writes stay inside those
//! folders (checked after resolving symlinks) and only touch .md / .markdown files.

use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::error::{Error, Result};

const MAX_DEPTH: usize = 4;
const MAX_FILES: usize = 1000;
const MAX_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocRoot {
    pub index: usize,
    /// As written in the config (`~/Notes`).
    pub label: String,
    pub path: PathBuf,
    pub exists: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocEntry {
    pub root: usize,
    /// Relative to the root, with `/`.
    pub path: String,
    pub modified: u64,
    pub bytes: u64,
}

#[derive(Debug, Clone)]
pub struct Docs {
    roots: Vec<DocRoot>,
}

fn is_markdown(p: &Path) -> bool {
    matches!(
        p.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref(),
        Some("md" | "markdown")
    )
}

impl Docs {
    pub fn new(dirs: &[String]) -> Self {
        let roots = dirs
            .iter()
            .enumerate()
            .map(|(index, label)| {
                let path = crate::paths::expand(label);
                DocRoot {
                    index,
                    label: label.clone(),
                    exists: path.is_dir(),
                    path,
                }
            })
            .collect();
        Self { roots }
    }

    pub fn roots(&self) -> &[DocRoot] {
        &self.roots
    }

    /// Markdown files in every root, newest first; dot folders and node_modules are skipped.
    pub fn list(&self) -> Vec<DocEntry> {
        let mut out = Vec::new();
        for root in self.roots.iter().filter(|r| r.exists) {
            walk(&root.path, &root.path, root.index, 0, &mut out);
        }
        out.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.path.cmp(&b.path)));
        out
    }

    /// The absolute path for `root`/`rel`, refusing anything that leaves the root.
    fn resolve(&self, root: usize, rel: &str) -> Result<PathBuf> {
        let base = self.roots.get(root).ok_or_else(|| Error::OutsideDocs(rel.into()))?;
        let rel_path = Path::new(rel);
        if rel.is_empty() || rel_path.components().any(|c| !matches!(c, Component::Normal(_))) {
            return Err(Error::OutsideDocs(rel.into()));
        }
        if !is_markdown(rel_path) {
            return Err(Error::NotMarkdown(rel.into()));
        }
        let base_real = base.path.canonicalize()?;
        let full = base_real.join(rel_path);
        // The file may not exist yet (new document): check its folder instead.
        let check = if full.exists() {
            full.canonicalize()?
        } else {
            full.parent()
                .map(Path::canonicalize)
                .transpose()?
                .unwrap_or_default()
                .join(full.file_name().unwrap_or_default())
        };
        if !check.starts_with(&base_real) {
            return Err(Error::OutsideDocs(rel.into()));
        }
        Ok(check)
    }

    pub fn read(&self, root: usize, rel: &str) -> Result<String> {
        let path = self.resolve(root, rel)?;
        if std::fs::metadata(&path)?.len() > MAX_BYTES {
            return Err(Error::Io(std::io::Error::other(format!("{rel} is larger than 2 MiB"))));
        }
        Ok(std::fs::read_to_string(path)?)
    }

    pub fn write(&self, root: usize, rel: &str, text: &str) -> Result<()> {
        let path = self.resolve(root, rel)?;
        let tmp = path.with_extension("md.tmp");
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, &path)?;
        Ok(())
    }
}

fn walk(base: &Path, dir: &Path, root: usize, depth: usize, out: &mut Vec<DocEntry>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        if out.len() >= MAX_FILES {
            return;
        }
        let name = e.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') || name == "node_modules" || name == "target" {
            continue;
        }
        let path = e.path();
        let Ok(meta) = e.metadata() else { continue };
        if meta.is_dir() && depth < MAX_DEPTH {
            walk(base, &path, root, depth + 1, out);
        } else if meta.is_file() && is_markdown(&path) {
            let rel = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_secs());
            out.push(DocEntry {
                root,
                path: rel,
                modified,
                bytes: meta.len(),
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, Docs) {
        let dir = tempfile::tempdir().unwrap();
        let notes = dir.path().join("notes");
        std::fs::create_dir_all(notes.join("sub/.git")).unwrap();
        std::fs::write(notes.join("a.md"), "# A").unwrap();
        std::fs::write(notes.join("sub/b.markdown"), "# B").unwrap();
        std::fs::write(notes.join("sub/.git/c.md"), "no").unwrap();
        std::fs::write(notes.join("skip.txt"), "no").unwrap();
        std::fs::write(dir.path().join("secret.md"), "outside").unwrap();
        let docs = Docs::new(&[notes.to_string_lossy().into(), "/does/not/exist".into()]);
        (dir, docs)
    }

    #[test]
    fn lists_markdown_only() {
        let (_d, docs) = setup();
        let mut paths: Vec<_> = docs.list().into_iter().map(|e| e.path).collect();
        paths.sort();
        assert_eq!(paths, ["a.md", "sub/b.markdown"]);
        assert!(!docs.roots()[1].exists);
    }

    #[test]
    fn read_write_and_escapes() {
        let (dir, docs) = setup();
        assert_eq!(docs.read(0, "a.md").unwrap(), "# A");
        docs.write(0, "new.md", "hello").unwrap();
        assert_eq!(docs.read(0, "new.md").unwrap(), "hello");
        for bad in ["../secret.md", "/etc/passwd.md", "sub/../../secret.md", "skip.txt", ""] {
            assert!(docs.read(0, bad).is_err(), "{bad} should be refused");
        }
        std::os::unix::fs::symlink(dir.path().join("secret.md"), dir.path().join("notes/link.md")).unwrap();
        assert!(docs.read(0, "link.md").is_err(), "symlinks out of the folder are refused");
        assert!(docs.read(5, "a.md").is_err());
    }
}
