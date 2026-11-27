//! Colour schemes in Ghostty's theme format (`background = #...`, `palette = 0=#...`). The
//! frontend parses them; this side only finds and reads the files.
//!
//! Search order, later wins on equal names: built-in (embedded), Ghostty's system themes
//! (`$XDG_DATA_DIRS/ghostty/themes`), Ghostty's user themes (`~/.config/ghostty/themes`), ours
//! (`~/.config/editor/themes`). So every Ghostty theme on the machine works as is.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::Serialize;

use crate::error::{Error, Result};
use crate::paths;

macro_rules! builtin {
    ($($name:literal),* $(,)?) => { &[$(($name, include_str!(concat!("../themes/", $name)))),*] };
}
const BUILTIN: &[(&str, &str)] = builtin![
    "Clinical",
    "Clinical Dark",
    "Classic",
    "Test Chamber",
    "Test Chamber Night",
    "Night Red",
    "Cream"
];

const MAX_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeEntry {
    pub name: String,
    /// "built-in", "ghostty" or "user".
    pub source: &'static str,
}

#[derive(Debug, Clone)]
pub struct Themes {
    dirs: Vec<(&'static str, PathBuf)>,
}

impl Themes {
    pub fn system() -> Self {
        let mut dirs: Vec<(&'static str, PathBuf)> = paths::data_dirs()
            .into_iter()
            .rev()
            .map(|d| ("ghostty", d.join("ghostty/themes")))
            .collect();
        dirs.push(("ghostty", paths::config_home().join("ghostty/themes")));
        dirs.push(("user", paths::config_home().join(paths::APP).join("themes")));
        Self { dirs }
    }

    #[cfg(test)]
    fn with_dirs(dirs: Vec<(&'static str, PathBuf)>) -> Self {
        Self { dirs }
    }

    /// Every scheme by name, sorted case-insensitively.
    pub fn list(&self) -> Vec<ThemeEntry> {
        let mut found: BTreeMap<String, ThemeEntry> = BTreeMap::new();
        for (name, _) in BUILTIN {
            found.insert(
                name.to_lowercase(),
                ThemeEntry {
                    name: (*name).into(),
                    source: "built-in",
                },
            );
        }
        for (source, dir) in &self.dirs {
            let Ok(entries) = std::fs::read_dir(dir) else { continue };
            for e in entries.flatten() {
                let ok = e.metadata().map(|m| m.is_file() && m.len() <= MAX_BYTES).unwrap_or(false);
                if let (true, Some(name)) = (ok, e.file_name().to_str().filter(|n| valid_name(n))) {
                    found.insert(name.to_lowercase(), ThemeEntry { name: name.into(), source });
                }
            }
        }
        found.into_values().collect()
    }

    /// The theme file's text, from the last place that has it.
    pub fn read(&self, name: &str) -> Result<String> {
        if !valid_name(name) {
            return Err(Error::NoTheme(name.into()));
        }
        for (_, dir) in self.dirs.iter().rev() {
            let path = dir.join(name);
            if std::fs::metadata(&path)
                .map(|m| m.is_file() && m.len() <= MAX_BYTES)
                .unwrap_or(false)
            {
                return Ok(std::fs::read_to_string(path)?);
            }
        }
        BUILTIN
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, text)| (*text).to_owned())
            .ok_or_else(|| Error::NoTheme(name.into()))
    }
}

/// A file name, not a path: no separators, no dot files.
fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 128 && !name.starts_with('.') && !name.contains('/') && !name.contains('\0')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_themes_have_all_colours() {
        for (name, text) in BUILTIN {
            for key in ["background", "foreground", "cursor-color", "selection-background"] {
                assert!(text.lines().any(|l| l.starts_with(&format!("{key} = #"))), "{name} lacks {key}");
            }
            for i in 0..16 {
                assert!(text.contains(&format!("palette = {i}=#")), "{name} lacks palette {i}");
            }
        }
    }

    #[test]
    fn user_files_override_and_paths_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let (ghostty, user) = (dir.path().join("g"), dir.path().join("u"));
        std::fs::create_dir_all(&ghostty).unwrap();
        std::fs::create_dir_all(&user).unwrap();
        std::fs::write(ghostty.join("Dracula"), "background = #282a36\n").unwrap();
        std::fs::write(user.join("Classic"), "background = #000000\n").unwrap();
        std::fs::write(user.join(".hidden"), "x").unwrap();
        let t = Themes::with_dirs(vec![("ghostty", ghostty), ("user", user)]);
        let list = t.list();
        assert!(list.contains(&ThemeEntry {
            name: "Dracula".into(),
            source: "ghostty"
        }));
        assert!(list.contains(&ThemeEntry {
            name: "Classic".into(),
            source: "user"
        }));
        assert!(!list.iter().any(|e| e.name == ".hidden"));
        assert_eq!(t.read("Classic").unwrap(), "background = #000000\n");
        assert!(t.read("Night Red").unwrap().contains("#c8281c"));
        assert!(t.read("../etc/passwd").is_err());
        assert!(t.read("nope").is_err());
    }
}
