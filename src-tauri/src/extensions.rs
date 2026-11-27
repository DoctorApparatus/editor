//! Extensions: folders in `~/.config/editor/extensions/<name>/` with an `extension.toml` and one
//! ES module (`activate(editor)`), loaded by the page at startup. Saving a file in the folder
//! reloads the page (shells survive, see pty.rs), so agents can extend the editor while it runs.
//!
//! The folder is a git repo: every change is committed as a snapshot, and a snapshot can be
//! restored from the UI. `--safe` starts with every extension off.

use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{DebounceEventResult, DebouncedEventBatch, Debouncer, new_debouncer};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

const MAX_BYTES: u64 = 2 * 1024 * 1024;
/// Files an extension may hand to the page, as text.
const TEXT_FILES: &[&str] = &["js", "mjs", "css", "json", "svg", "md", "txt", "html"];
/// Files whose change reloads the page (editor swap files and the generated docs don't).
const WATCHED: &[&str] = &["js", "mjs", "css", "json", "svg", "toml", "html"];
pub const API_TYPES: &str = include_str!("../../src/extensions/editor-api.d.ts");
pub const AGENTS_MD: &str = include_str!("../assets/extensions-AGENTS.md");
/// Limits for files written through write_files (the MCP server).
const MAX_WRITE_FILES: usize = 100;
const MARKER: &str = "<!-- Written by the editor.";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub struct Manifest {
    pub name: String,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_entry")]
    pub entry: String,
    #[serde(default)]
    pub styles: Vec<String>,
    #[serde(default = "yes")]
    pub enabled: bool,
    /// A background program for this extension: program and arguments, e.g. ["node", "server.mjs"].
    /// A relative program path starts in the extension's folder. It talks newline-delimited JSON
    /// over stdin/stdout (see process.rs). Only for extensions in your folder, not built-ins.
    #[serde(default)]
    pub process: Vec<String>,
}

fn default_version() -> String {
    "0.1.0".into()
}
fn default_entry() -> String {
    "index.js".into()
}
fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionInfo {
    /// The folder name.
    pub name: String,
    /// "builtin" (shipped inside the editor) or "user" (your extensions folder).
    pub source: Source,
    /// The folder, for your extensions (built-ins have none: eject one to get a copy).
    pub dir: Option<PathBuf>,
    pub manifest: Option<Manifest>,
    /// Will the page load it: enabled, no problems, not switched off by safe mode or a copy.
    pub load: bool,
    pub problems: Vec<String>,
    /// A built-in with this name exists (for a user entry: it's a changed copy of one).
    pub builtin: bool,
    /// A built-in that your copy in the extensions folder replaces.
    pub shadowed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Builtin,
    User,
}

/// The built-in extensions (the repo's `extensions/` folder), compiled into the binary.
static BUILTIN: include_dir::Dir<'_> = include_dir::include_dir!("$CARGO_MANIFEST_DIR/../extensions");

fn builtin_names() -> Vec<String> {
    let mut v: Vec<String> = BUILTIN
        .dirs()
        .filter_map(|d| d.path().file_name()?.to_str().map(str::to_owned))
        .collect();
    v.sort();
    v
}

fn builtin_text(name: &str, rel: &str) -> Option<&'static str> {
    BUILTIN.get_file(Path::new(name).join(rel))?.contents_utf8()
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub rev: String,
    pub time: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub dir: PathBuf,
    pub safe: bool,
    pub git: bool,
}

#[derive(Debug, Clone)]
pub struct Extensions {
    dir: PathBuf,
    safe: bool,
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !name.starts_with('-')
}

impl Extensions {
    pub fn new(dir: PathBuf, safe: bool) -> Self {
        Self { dir, safe }
    }

    pub fn default_dir() -> PathBuf {
        crate::paths::config_home().join(crate::paths::APP).join("extensions")
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn state(&self) -> State {
        State {
            dir: self.dir.clone(),
            safe: self.safe,
            git: self.dir.join(".git").is_dir(),
        }
    }

    /// Creates the folder with its agent docs and API types, and makes it a git repo (if git is
    /// installed). Safe to call on every start: user files are never touched.
    pub fn prepare(&self) -> Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        std::fs::write(self.dir.join("editor-api.d.ts"), API_TYPES)?;
        let agents = self.dir.join("AGENTS.md");
        let ours = std::fs::read_to_string(&agents).map(|t| t.starts_with(MARKER)).unwrap_or(true);
        if ours {
            std::fs::write(&agents, AGENTS_MD)?;
        }
        let claude = self.dir.join("CLAUDE.md");
        if !claude.exists() {
            std::fs::write(&claude, "@AGENTS.md\n")?;
        }
        if !self.dir.join(".git").exists() && git_available() {
            git(&self.dir, &["init", "-q"])?;
            std::fs::write(self.dir.join(".gitignore"), "node_modules/\n*.swp\n.status.json\n")?;
        }
        self.snapshot("Editor started")?;
        Ok(())
    }

    fn user_names(&self) -> Vec<String> {
        let Ok(entries) = std::fs::read_dir(&self.dir) else {
            return Vec::new();
        };
        let mut v: Vec<String> = entries
            .flatten()
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .filter_map(|e| e.file_name().to_str().map(str::to_owned))
            .filter(|n| !n.starts_with('.') && n != "node_modules")
            .collect();
        v.sort();
        v
    }

    /// Every extension, built-in and yours, sorted by name (a built-in before your copy of it).
    /// `disabled` is `[extensions] disabled` from editor.toml (built-ins switched off).
    ///
    /// Safe mode loads only the built-ins as shipped: none of yours, no copies, nothing disabled.
    pub fn list(&self, disabled: &[String]) -> Vec<ExtensionInfo> {
        let users = self.user_names();
        let builtins = builtin_names();
        let mut out: Vec<ExtensionInfo> = Vec::new();
        for name in &builtins {
            let mut info = self.inspect_builtin(name);
            let copied = users.contains(name);
            info.shadowed = copied && !self.safe;
            if info.shadowed {
                info.load = false;
            } else if !self.safe && disabled.contains(name) {
                info.load = false;
                info.problems.push("switched off in editor.toml ([extensions] disabled)".into());
            }
            out.push(info);
        }
        for name in &users {
            let mut info = self.inspect(name);
            info.builtin = builtins.contains(name);
            out.push(info);
        }
        out.sort_by(|a, b| {
            a.name
                .cmp(&b.name)
                .then((a.source == Source::User).cmp(&(b.source == Source::User)))
        });
        out
    }

    fn inspect_builtin(&self, name: &str) -> ExtensionInfo {
        let mut problems = Vec::new();
        let manifest = match builtin_text(name, "extension.toml").map(toml::from_str::<Manifest>) {
            Some(Ok(m)) => Some(m),
            Some(Err(e)) => {
                problems.push(format!("extension.toml: {}", e.message()));
                None
            }
            None => {
                problems.push("no extension.toml".into());
                None
            }
        };
        if let Some(m) = &manifest {
            for file in std::iter::once(&m.entry).chain(&m.styles) {
                if builtin_text(name, file).is_none() {
                    problems.push(format!("{name}: {file} is missing"));
                }
            }
            if !m.process.is_empty() {
                problems.push("built-in extensions can't run programs (eject it to use process)".into());
            }
        }
        let enabled = manifest.as_ref().is_some_and(|m| m.enabled);
        ExtensionInfo {
            name: name.into(),
            source: Source::Builtin,
            dir: None,
            load: enabled && problems.is_empty(),
            manifest,
            problems,
            builtin: true,
            shadowed: false,
        }
    }

    fn inspect(&self, name: &str) -> ExtensionInfo {
        let dir = self.dir.join(name);
        let mut problems = Vec::new();
        if !valid_name(name) {
            problems.push(format!("folder name \"{name}\" must be lowercase letters, digits and dashes"));
        }
        let manifest = match std::fs::read_to_string(dir.join("extension.toml")) {
            Ok(text) => match toml::from_str::<Manifest>(&text) {
                Ok(m) => Some(m),
                Err(e) => {
                    problems.push(format!("extension.toml: {}", e.message()));
                    None
                }
            },
            Err(_) => {
                problems.push("no extension.toml".into());
                None
            }
        };
        if let Some(m) = &manifest {
            if m.name != name {
                problems.push(format!(
                    "name \"{}\" in extension.toml must equal the folder name \"{name}\"",
                    m.name
                ));
            }
            for file in std::iter::once(&m.entry).chain(&m.styles) {
                if let Err(e) = self.resolve(name, file) {
                    problems.push(e.to_string());
                }
            }
        }
        let enabled = manifest.as_ref().is_some_and(|m| m.enabled);
        if self.safe && enabled {
            problems.push("safe mode: your extensions are off (started with --safe)".into());
        }
        ExtensionInfo {
            name: name.into(),
            source: Source::User,
            dir: Some(dir),
            load: enabled && problems.is_empty(),
            manifest,
            problems,
            builtin: false,
            shadowed: false,
        }
    }

    /// Copies a built-in into your folder so you (or an agent) can change it. Your copy replaces
    /// the built-in from the next load on.
    pub fn eject(&self, name: &str) -> Result<PathBuf> {
        let Some(src) = BUILTIN.get_dir(name) else {
            return Err(Error::Extension(format!(
                "no built-in extension \"{name}\" (built-ins: {})",
                builtin_names().join(", ")
            )));
        };
        let dest = self.dir.join(name);
        if dest.exists() {
            return Err(Error::Extension(format!("{} already exists", dest.display())));
        }
        self.snapshot("Before ejecting")?;
        fn copy(dir: &include_dir::Dir<'_>, root: &Path, dest: &Path) -> std::io::Result<()> {
            for f in dir.files() {
                let rel = f.path().strip_prefix(root).unwrap_or(f.path());
                let to = dest.join(rel);
                if let Some(parent) = to.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(to, f.contents())?;
            }
            for d in dir.dirs() {
                copy(d, root, dest)?;
            }
            Ok(())
        }
        std::fs::create_dir_all(&dest)?;
        copy(src, src.path(), &dest)?;
        self.snapshot(&format!("Ejected {name} (copy of the built-in)"))?;
        Ok(dest)
    }

    /// Creates or updates files of one of your extensions (made if missing). Paths stay inside its
    /// folder, no dot files; a script starting with "#!" becomes executable. Returns the paths.
    /// The watcher then snapshots and reloads the page.
    pub fn write_files(&self, name: &str, files: &std::collections::BTreeMap<String, String>) -> Result<Vec<String>> {
        if !valid_name(name) {
            return Err(Error::Extension(format!(
                "\"{name}\": an extension name is lowercase letters, digits and dashes"
            )));
        }
        if files.is_empty() || files.len() > MAX_WRITE_FILES {
            return Err(Error::Extension(format!("write 1 to {MAX_WRITE_FILES} files at a time")));
        }
        for (rel, text) in files {
            let p = Path::new(rel);
            let bad = rel.is_empty()
                || p.components().any(|c| !matches!(c, Component::Normal(_)))
                || p.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.'))
                || p.components().any(|c| c.as_os_str() == "node_modules");
            if bad {
                return Err(Error::Extension(format!(
                    "{name}: {rel} must be a plain path inside the extension's folder (no .., no dot files)"
                )));
            }
            if text.len() as u64 > MAX_BYTES {
                return Err(Error::Extension(format!("{name}: {rel} is larger than 2 MiB")));
            }
        }
        let dir = self.dir.join(name);
        std::fs::create_dir_all(&dir)?;
        let base = dir.canonicalize()?;
        let mut written = Vec::new();
        for (rel, text) in files {
            let path = base.join(rel);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
                // A symlinked subfolder could point outside: check where it really is.
                if !parent.canonicalize()?.starts_with(&base) {
                    return Err(Error::Extension(format!("{name}: {rel} is outside the extension's folder")));
                }
            }
            if path.is_symlink() {
                return Err(Error::Extension(format!("{name}: {rel} is a symlink; not overwriting it")));
            }
            std::fs::write(&path, text)?;
            if text.starts_with("#!") {
                std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o755))?;
            }
            written.push(rel.clone());
        }
        Ok(written)
    }

    /// Deletes one of your extensions (a copy of a built-in too). It stays in the snapshots.
    pub fn remove(&self, name: &str) -> Result<()> {
        let dir = self.dir.join(name);
        if !valid_name(name) || !dir.is_dir() {
            return Err(Error::Extension(format!("no extension \"{name}\" in your folder")));
        }
        self.snapshot(&format!("Before removing {name}"))?;
        std::fs::remove_dir_all(&dir)?;
        self.snapshot(&format!("Removed {name}"))?;
        Ok(())
    }

    /// Deletes your copy of a built-in, so the built-in loads again. The copy stays in the snapshots.
    pub fn reset(&self, name: &str) -> Result<()> {
        if BUILTIN.get_dir(name).is_none() {
            return Err(Error::Extension(format!(
                "\"{name}\" is not a built-in, so there's nothing to reset to"
            )));
        }
        let dest = self.dir.join(name);
        if !valid_name(name) || !dest.is_dir() {
            return Err(Error::Extension(format!("you have no copy of {name}")));
        }
        self.snapshot(&format!("Before resetting {name}"))?;
        std::fs::remove_dir_all(&dest)?;
        self.snapshot(&format!("Reset {name} to the built-in"))?;
        Ok(())
    }

    /// A file inside an extension's folder, refusing anything that leaves it.
    fn resolve(&self, name: &str, rel: &str) -> Result<PathBuf> {
        let bad = || Error::Extension(format!("{name}: {rel} is not a file in the extension's folder"));
        if !valid_name(name) || rel.is_empty() || Path::new(rel).components().any(|c| !matches!(c, Component::Normal(_))) {
            return Err(bad());
        }
        let ext = Path::new(rel)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !TEXT_FILES.contains(&ext.as_str()) {
            return Err(Error::Extension(format!(
                "{name}: {rel}: only {} files can be loaded",
                TEXT_FILES.join(", ")
            )));
        }
        let base = self.dir.join(name).canonicalize().map_err(|_| bad())?;
        let full = base.join(rel).canonicalize().map_err(|_| bad())?;
        if !full.starts_with(&base) || !full.is_file() {
            return Err(bad());
        }
        Ok(full)
    }

    /// The text of one of an extension's files (entry script, stylesheet, data).
    pub fn read(&self, name: &str, source: Source, rel: &str) -> Result<String> {
        if source == Source::Builtin {
            let ok = !rel.is_empty() && Path::new(rel).components().all(|c| matches!(c, Component::Normal(_)));
            return builtin_text(name, rel)
                .filter(|_| ok)
                .map(str::to_owned)
                .ok_or_else(|| Error::Extension(format!("{name}: {rel} is not a file of the built-in")));
        }
        let path = self.resolve(name, rel)?;
        if std::fs::metadata(&path)?.len() > MAX_BYTES {
            return Err(Error::Extension(format!("{name}: {rel} is larger than 2 MiB")));
        }
        Ok(std::fs::read_to_string(path)?)
    }

    /// Turns one of your extensions on or off in its extension.toml (comments survive). Built-ins
    /// are switched with `[extensions] disabled` in editor.toml instead.
    pub fn set_enabled(&self, name: &str, enabled: bool) -> Result<()> {
        if !valid_name(name) {
            return Err(Error::Extension(format!("no extension \"{name}\"")));
        }
        let path = self.dir.join(name).join("extension.toml");
        let text = std::fs::read_to_string(&path).map_err(|_| Error::Extension(format!("{name} has no extension.toml")))?;
        let mut doc: toml_edit::DocumentMut = text.parse().map_err(|e: toml_edit::TomlError| Error::Extension(e.to_string()))?;
        doc["enabled"] = toml_edit::value(enabled);
        std::fs::write(&path, doc.to_string())?;
        Ok(())
    }

    /// Commits everything as a snapshot, if the folder is a git repo and something changed.
    pub fn snapshot(&self, message: &str) -> Result<bool> {
        if !self.dir.join(".git").is_dir() {
            return Ok(false);
        }
        git(&self.dir, &["add", "-A"])?;
        let clean = Command::new("git")
            .args(["diff", "--cached", "--quiet"])
            .current_dir(&self.dir)
            .status()?
            .success();
        if clean {
            return Ok(false);
        }
        git(&self.dir, &["commit", "-q", "--no-verify", "-m", message])?;
        Ok(true)
    }

    /// The latest snapshots, newest first.
    pub fn history(&self, limit: usize) -> Vec<Snapshot> {
        if !self.dir.join(".git").is_dir() {
            return Vec::new();
        }
        let out = Command::new("git")
            .args(["log", &format!("-n{limit}"), "--format=%H%x1f%ct%x1f%s"])
            .current_dir(&self.dir)
            .output();
        let Ok(out) = out else { return Vec::new() };
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| {
                let mut p = l.split('\x1f');
                Some(Snapshot {
                    rev: p.next()?.into(),
                    time: p.next()?.parse().ok()?,
                    message: p.next().unwrap_or_default().into(),
                })
            })
            .collect()
    }

    /// Puts the whole folder back to a snapshot (files added since are removed), as a new snapshot.
    pub fn restore(&self, rev: &str) -> Result<()> {
        if rev.len() < 7 || !rev.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(Error::Extension(format!("\"{rev}\" is not a snapshot id")));
        }
        self.snapshot("Before restoring")?;
        git(&self.dir, &["restore", "--source", rev, "--staged", "--worktree", "--", "."])?;
        // The generated files always follow the running editor, not the snapshot.
        self.prepare_generated()?;
        self.snapshot(&format!("Restored {}", &rev[..7]))?;
        Ok(())
    }

    /// Writes what the page reported after loading (`.status.json`), so agents working in a
    /// terminal can check their extension without seeing the UI. Dot files never trigger a reload.
    pub fn write_status(&self, results: &serde_json::Value) -> Result<()> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let body = serde_json::json!({ "loadedAt": now, "safe": self.safe, "extensions": results });
        std::fs::write(
            self.dir.join(".status.json"),
            serde_json::to_string_pretty(&body).expect("json serializes"),
        )?;
        Ok(())
    }

    fn prepare_generated(&self) -> Result<()> {
        std::fs::write(self.dir.join("editor-api.d.ts"), API_TYPES)?;
        Ok(())
    }

    pub fn has_user(&self, name: &str) -> bool {
        valid_name(name) && self.dir.join(name).join("extension.toml").is_file()
    }

    pub fn is_builtin(name: &str) -> bool {
        BUILTIN.get_dir(name).is_some()
    }

    /// Which watch events should reload the page: files in extension folders, not git internals.
    pub fn is_relevant(&self, path: &Path) -> bool {
        let Ok(rel) = path
            .strip_prefix(&self.dir)
            .or_else(|_| path.strip_prefix(self.dir.canonicalize().unwrap_or_default()))
        else {
            return false;
        };
        let mut parts = rel.components();
        let first = parts.next().and_then(|c| c.as_os_str().to_str()).unwrap_or_default();
        if first.starts_with('.') || first == "node_modules" {
            return false; // .git and friends
        }
        if parts.clone().next().is_none() {
            // A top-level entry: a new or removed extension folder counts (a folder copied in at
            // once arrives as one event: its files are written before the watch reaches them);
            // top-level files (AGENTS.md, editor-api.d.ts) don't.
            return path.is_dir() || !path.exists() && path.extension().is_none();
        }
        if rel.components().any(|c| c.as_os_str() == "node_modules") {
            return false;
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase();
        WATCHED.contains(&ext.as_str())
    }

    /// Watches the folder; `on_change(names)` gets the extensions whose files changed (after the
    /// snapshot was taken). Keep the returned debouncer alive.
    pub fn watch(&self, on_change: impl Fn(Vec<String>) + Send + 'static) -> anyhow::Result<Debouncer<RecommendedWatcher>> {
        let this = self.clone();
        let mut debouncer = new_debouncer(Duration::from_millis(300), move |res: DebounceEventResult| {
            let events = match res {
                Ok(DebouncedEventBatch::Events(events)) => events,
                // Events were lost (rescan) or a newer kind of batch: reload for everything.
                Ok(_) => {
                    let _ = this.snapshot("Changed (rescan)");
                    return on_change(this.user_names());
                }
                Err(e) => return tracing::warn!("watch extensions: {e}"),
            };
            let mut names: Vec<String> = events
                .iter()
                .filter(|e| this.is_relevant(&e.path))
                .filter_map(|e| {
                    let rel = e
                        .path
                        .strip_prefix(&this.dir)
                        .ok()
                        .or_else(|| e.path.strip_prefix(this.dir.canonicalize().ok()?).ok())?;
                    rel.components().next()?.as_os_str().to_str().map(str::to_owned)
                })
                .collect();
            names.sort();
            names.dedup();
            if names.is_empty() {
                return;
            }
            if let Err(e) = this.snapshot(&format!("Changed {}", names.join(", "))) {
                tracing::warn!("extension snapshot failed: {e}");
            }
            on_change(names);
        })?;
        debouncer.watcher().watch(&self.dir, RecursiveMode::Recursive)?;
        Ok(debouncer)
    }
}

fn git_available() -> bool {
    Command::new("git")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Runs git in `dir` with a fixed identity, so snapshots work without a global git config.
fn git(dir: &Path, args: &[&str]) -> Result<()> {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "editor")
        .env("GIT_AUTHOR_EMAIL", "editor@localhost")
        .env("GIT_COMMITTER_NAME", "editor")
        .env("GIT_COMMITTER_EMAIL", "editor@localhost")
        .output()?;
    if !out.status.success() {
        return Err(Error::Extension(format!(
            "git {}: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, rel: &str, text: &str) {
        let p = dir.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    fn setup() -> (tempfile::TempDir, Extensions) {
        let tmp = tempfile::tempdir().unwrap();
        let ext = Extensions::new(tmp.path().join("extensions"), false);
        ext.prepare().unwrap();
        write(ext.dir(), "hello/extension.toml", "name = \"hello\"\nstyles = [\"style.css\"]\n");
        write(ext.dir(), "hello/index.js", "export function activate(e) {}\n");
        write(ext.dir(), "hello/style.css", ".hello {}\n");
        write(ext.dir(), "off/extension.toml", "name = \"off\"\nenabled = false # for now\n");
        write(ext.dir(), "off/index.js", "");
        write(ext.dir(), "Bad Name/extension.toml", "name = \"Bad Name\"\n");
        write(
            ext.dir(),
            "wrong/extension.toml",
            "name = \"other\"\nentry = \"missing.js\"\nfoo = 1\n",
        );
        write(ext.dir(), "wrong2/extension.toml", "name = \"wrong2\"\nentry = \"missing.js\"\n");
        write(tmp.path(), "secret.js", "secret");
        (tmp, ext)
    }

    #[test]
    fn prepare_writes_docs_and_keeps_user_files() {
        let (_t, ext) = setup();
        let d = ext.dir();
        assert!(
            std::fs::read_to_string(d.join("editor-api.d.ts"))
                .unwrap()
                .contains("interface EditorApi")
        );
        assert!(std::fs::read_to_string(d.join("AGENTS.md")).unwrap().starts_with(MARKER));
        assert_eq!(std::fs::read_to_string(d.join("CLAUDE.md")).unwrap(), "@AGENTS.md\n");
        std::fs::write(d.join("AGENTS.md"), "my own notes").unwrap();
        ext.prepare().unwrap();
        assert_eq!(
            std::fs::read_to_string(d.join("AGENTS.md")).unwrap(),
            "my own notes",
            "a user-written AGENTS.md is left alone"
        );
    }

    #[test]
    fn lists_with_problems() {
        let (_t, ext) = setup();
        let list = ext.list(&[]);
        let by = |n: &str| list.iter().find(|e| e.name == n && e.source == Source::User).unwrap().clone();
        assert!(by("hello").load && by("hello").problems.is_empty());
        assert!(!by("off").load && by("off").problems.is_empty());
        assert!(!by("Bad Name").load);
        assert!(
            by("wrong").problems.iter().any(|p| p.contains("extension.toml")),
            "unknown key: {:?}",
            by("wrong").problems
        );
        let w2 = by("wrong2").problems;
        assert!(w2.iter().any(|p| p.contains("missing.js")), "{w2:?}");
    }

    #[test]
    fn safe_mode_turns_everything_off() {
        let (_t, ext) = setup();
        let safe = Extensions::new(ext.dir().to_owned(), true);
        let hello = safe.list(&[]).into_iter().find(|e| e.name == "hello").unwrap();
        assert!(!hello.load);
        assert!(hello.problems.iter().any(|p| p.contains("safe mode")));
    }

    #[test]
    fn reads_only_inside_the_folder() {
        let (_t, ext) = setup();
        assert!(ext.read("hello", Source::User, "index.js").unwrap().contains("activate"));
        for (name, rel) in [
            ("hello", "../../secret.js"),
            ("hello", "/etc/passwd"),
            ("hello", "extension.toml"),
            ("../x", "index.js"),
            ("hello", ""),
        ] {
            assert!(ext.read(name, Source::User, rel).is_err(), "{name}/{rel} should be refused");
        }
        std::os::unix::fs::symlink(ext.dir().join("../secret.js"), ext.dir().join("hello/link.js")).unwrap();
        assert!(ext.read("hello", Source::User, "link.js").is_err(), "symlinks out are refused");
    }

    #[test]
    fn enable_keeps_comments() {
        let (_t, ext) = setup();
        ext.set_enabled("off", true).unwrap();
        let text = std::fs::read_to_string(ext.dir().join("off/extension.toml")).unwrap();
        assert!(text.contains("enabled = true"), "{text}");
        assert!(ext.list(&[]).iter().find(|e| e.name == "off").unwrap().load);
    }

    #[test]
    fn relevant_paths() {
        let (_t, ext) = setup();
        let d = ext.dir();
        assert!(ext.is_relevant(&d.join("hello/index.js")));
        assert!(ext.is_relevant(&d.join("hello/extension.toml")));
        assert!(!ext.is_relevant(&d.join("hello/.index.js.swp")));
        assert!(!ext.is_relevant(&d.join(".git/index")));
        assert!(!ext.is_relevant(&d.join("AGENTS.md")));
        assert!(!ext.is_relevant(&d.join("editor-api.d.ts")));
        assert!(!ext.is_relevant(&d.join(".status.json")));
        assert!(!ext.is_relevant(&d.join("hello/node_modules/x/index.js")));
        assert!(ext.is_relevant(&d.join("hello")), "a new extension folder");
        assert!(ext.is_relevant(&d.join("removed-one")), "a deleted extension folder");
    }

    #[test]
    fn snapshots_and_restore() {
        if !git_available() {
            return;
        }
        let (_t, ext) = setup();
        assert!(ext.snapshot("Added hello").unwrap());
        assert!(!ext.snapshot("nothing").unwrap(), "no empty snapshots");
        let good = ext.history(1)[0].rev.clone();
        write(ext.dir(), "hello/index.js", "broken(");
        write(ext.dir(), "hello/new.js", "added later");
        ext.snapshot("Broke it").unwrap();
        ext.restore(&good).unwrap();
        assert!(ext.read("hello", Source::User, "index.js").unwrap().contains("activate"));
        assert!(
            !ext.dir().join("hello/new.js").exists(),
            "files added after the snapshot are removed"
        );
        let h = ext.history(5);
        assert!(h[0].message.starts_with("Restored "), "{h:?}");
        assert!(ext.restore("main; rm -rf").is_err());
    }

    #[test]
    fn builtins_are_listed_and_switched_off_from_the_config() {
        let (_t, ext) = setup();
        let list = ext.list(&[]);
        for name in ["docs", "canvas", "agent-settings", "voice", "scheme-picker", "extensions-manager", "mcp-status"] {
            let b = list
                .iter()
                .find(|e| e.name == name && e.source == Source::Builtin)
                .unwrap_or_else(|| panic!("built-in {name}"));
            assert!(b.load, "{name}: {:?}", b.problems);
            assert!(b.dir.is_none());
        }
        let off = ext.list(&["voice".into()]);
        let voice = off.iter().find(|e| e.name == "voice").unwrap();
        assert!(!voice.load && voice.problems[0].contains("disabled"));
        assert!(
            ext.read("docs", Source::Builtin, "index.js")
                .unwrap()
                .contains("export function activate")
        );
        assert!(ext.read("docs", Source::Builtin, "../canvas/index.js").is_err());
        assert!(ext.read("nope", Source::Builtin, "index.js").is_err());
    }

    #[test]
    fn eject_makes_a_copy_that_replaces_the_builtin_and_reset_removes_it() {
        let (_t, ext) = setup();
        let dir = ext.eject("docs").unwrap();
        assert!(dir.join("extension.toml").is_file() && dir.join("index.js").is_file() && dir.join("style.css").is_file());
        let list = ext.list(&[]);
        let builtin = list.iter().find(|e| e.name == "docs" && e.source == Source::Builtin).unwrap();
        let copy = list.iter().find(|e| e.name == "docs" && e.source == Source::User).unwrap();
        assert!(builtin.shadowed && !builtin.load);
        assert!(copy.load && copy.builtin, "{:?}", copy.problems);
        assert!(ext.eject("docs").is_err(), "a second eject refuses to overwrite");
        assert!(ext.eject("nope").is_err());
        // Safe mode ignores the copy and loads the built-in as shipped.
        let safe = Extensions::new(ext.dir().to_owned(), true).list(&["docs".into()]);
        assert!(safe.iter().find(|e| e.name == "docs" && e.source == Source::Builtin).unwrap().load);
        assert!(!safe.iter().find(|e| e.name == "docs" && e.source == Source::User).unwrap().load);
        ext.reset("docs").unwrap();
        assert!(!dir.exists());
        assert!(ext.list(&[]).iter().find(|e| e.name == "docs").unwrap().load);
        assert!(ext.reset("docs").is_err(), "nothing left to reset");
        assert!(ext.reset("hello").is_err(), "not a built-in");
    }

    #[test]
    fn write_files_stays_inside_and_remove_deletes() {
        let (tmp, ext) = setup();
        let mut files = std::collections::BTreeMap::new();
        files.insert(
            "extension.toml".to_owned(),
            "name = \"made\"\nprocess = [\"./run.sh\"]\n".to_owned(),
        );
        files.insert("index.js".to_owned(), "export function activate(e) {}\n".to_owned());
        files.insert("run.sh".to_owned(), "#!/bin/sh\necho hi\n".to_owned());
        files.insert("lib/util.js".to_owned(), "// nested\n".to_owned());
        assert_eq!(ext.write_files("made", &files).unwrap().len(), 4);
        let made = ext.list(&[]).into_iter().find(|e| e.name == "made").unwrap();
        assert!(made.load, "{:?}", made.problems);
        let mode = std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(ext.dir().join("made/run.sh")).unwrap().permissions());
        assert_eq!(mode & 0o111, 0o111, "scripts become executable");
        for bad in ["../escape.js", "/etc/x", ".hidden", "a/../../b", "node_modules/x.js", ""] {
            let mut f = std::collections::BTreeMap::new();
            f.insert(bad.to_owned(), "x".to_owned());
            assert!(ext.write_files("made", &f).is_err(), "{bad} should be refused");
        }
        assert!(ext.write_files("Bad Name", &files).is_err());
        std::os::unix::fs::symlink(tmp.path(), ext.dir().join("made/out")).unwrap();
        let mut f = std::collections::BTreeMap::new();
        f.insert("out/evil.js".to_owned(), "x".to_owned());
        assert!(
            ext.write_files("made", &f).is_err(),
            "writing through a symlinked folder is refused"
        );
        ext.remove("made").unwrap();
        assert!(!ext.dir().join("made").exists());
        assert!(ext.remove("made").is_err());
    }
}
