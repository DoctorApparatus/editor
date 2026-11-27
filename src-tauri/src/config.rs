//! `~/.config/editor/editor.toml`: terminal, colour scheme, documents and the AI agent.
//! Every key is optional; a missing file means the defaults. The agent menu in the UI writes the
//! `[agent]` table back with toml_edit, so comments elsewhere in the file survive.

use std::path::{Path, PathBuf};

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use strum::{Display, EnumString, VariantNames};

use crate::error::{Error, Result};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default, rename_all = "kebab-case", deny_unknown_fields)]
pub struct Config {
    pub terminal: Terminal,
    pub agent: Agent,
    pub docs: Docs,
    pub voice: Voice,
    pub extensions: ExtensionsConfig,
    pub mcp: Mcp,
}

/// The MCP server: coding assistants and agents connect to it to drive the editor (terminals,
/// extensions, canvas, config). Localhost only, with a token.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default, rename_all = "kebab-case", deny_unknown_fields)]
pub struct Mcp {
    /// Start the server with the editor.
    pub enabled: bool,
    /// Port on 127.0.0.1; if it's taken, the next free one of the following ten is used.
    pub port: u16,
    /// Require `Authorization: Bearer <token>` (token in ~/.config/editor/mcp-token).
    pub require_token: bool,
    /// Let agents type into the terminals (terminal_send).
    pub allow_terminal_input: bool,
}

impl Default for Mcp {
    fn default() -> Self {
        Self {
            enabled: true,
            port: 7437,
            require_token: true,
            allow_terminal_input: true,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default, rename_all = "kebab-case", deny_unknown_fields)]
pub struct ExtensionsConfig {
    /// Built-in extensions to switch off, by name (e.g. "voice"). Your own extensions are switched
    /// off with `enabled = false` in their extension.toml.
    pub disabled: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Display, EnumString, VariantNames)]
#[serde(rename_all = "kebab-case")]
#[strum(serialize_all = "kebab-case")]
pub enum CursorStyle {
    #[default]
    Block,
    Bar,
    Underline,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default, rename_all = "kebab-case", deny_unknown_fields)]
pub struct Terminal {
    /// A colour scheme by name: a built-in one or any Ghostty theme file found on the system.
    pub scheme: String,
    /// Window colours: "scheme" follows the terminal scheme, or a UI kit palette id ("clinical").
    pub chrome: String,
    pub font_family: String,
    pub font_size: f32,
    pub line_height: f32,
    /// Program to run; defaults to $SHELL.
    pub shell: Option<String>,
    pub args: Vec<String>,
    /// Start directory; defaults to the home folder.
    pub cwd: Option<String>,
    pub cursor_style: CursorStyle,
    pub cursor_blink: bool,
    pub scrollback: u32,
}

impl Default for Terminal {
    fn default() -> Self {
        Self {
            scheme: "Clinical Dark".into(),
            chrome: "scheme".into(),
            font_family: "\"JetBrains Mono\", \"Iosevka\", \"Fira Code\", monospace".into(),
            font_size: 14.0,
            line_height: 1.15,
            shell: None,
            args: Vec::new(),
            cwd: None,
            cursor_style: CursorStyle::Block,
            cursor_blink: true,
            scrollback: 10_000,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Display, EnumString, VariantNames)]
#[serde(rename_all = "kebab-case")]
#[strum(serialize_all = "kebab-case")]
pub enum Provider {
    /// Any OpenAI-compatible endpoint (OpenAI, Ollama, llama.cpp, vLLM, LM Studio, ...).
    #[default]
    Openai,
    Anthropic,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default, rename_all = "kebab-case", deny_unknown_fields)]
pub struct Agent {
    pub name: String,
    pub provider: Provider,
    pub model: String,
    /// Endpoint for OpenAI-compatible providers; empty means the provider's default.
    pub base_url: String,
    /// Name of the environment variable holding the API key. The key itself never goes in a file.
    pub key_env: String,
    pub system_prompt: String,
    pub temperature: f32,
    pub max_tokens: u32,
    /// Let the agent read the terminal's visible text as context.
    pub read_terminal: bool,
    /// Let the agent type into the terminal (always asks first).
    pub write_terminal: bool,
}

impl Default for Agent {
    fn default() -> Self {
        Self {
            name: "Assistant".into(),
            provider: Provider::Openai,
            model: "llama3.1:8b".into(),
            base_url: "http://localhost:11434/v1".into(),
            key_env: String::new(),
            system_prompt: "You are a concise assistant inside a terminal editor.".into(),
            temperature: 0.4,
            max_tokens: 2048,
            read_terminal: true,
            write_terminal: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default, rename_all = "kebab-case", deny_unknown_fields)]
pub struct Docs {
    /// Folders with markdown documents (`~` allowed). The editor only reads and writes in here.
    pub dirs: Vec<String>,
}

impl Default for Docs {
    fn default() -> Self {
        Self {
            dirs: vec!["~/Notes".into()],
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default, rename_all = "kebab-case", deny_unknown_fields)]
pub struct Voice {
    /// Placeholder until speech input exists.
    pub enabled: bool,
}

/// What the frontend gets: the config, where it came from, and anything wrong with it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigView {
    pub config: Config,
    pub path: PathBuf,
    pub exists: bool,
    pub problems: Vec<String>,
    pub providers: &'static [&'static str],
    pub cursor_styles: &'static [&'static str],
}

pub fn default_path() -> PathBuf {
    crate::paths::config_home().join(crate::paths::APP).join("editor.toml")
}

impl Config {
    pub fn parse(text: &str) -> Result<Self> {
        let config: Self = toml::from_str(text).map_err(|e| Error::Config(e.to_string()))?;
        Ok(config)
    }

    /// Problems that don't stop the editor (it clamps or falls back), shown in the UI.
    pub fn problems(&self) -> Vec<String> {
        let mut out = Vec::new();
        let t = &self.terminal;
        if !(6.0..=72.0).contains(&t.font_size) {
            out.push(format!("terminal.font-size {} is outside 6..72", t.font_size));
        }
        if !(1.0..=2.0).contains(&t.line_height) {
            out.push(format!("terminal.line-height {} is outside 1..2", t.line_height));
        }
        if t.scrollback > 200_000 {
            out.push(format!("terminal.scrollback {} is above 200000", t.scrollback));
        }
        out.extend(self.agent.problems());
        out
    }
}

impl Agent {
    pub fn problems(&self) -> Vec<String> {
        let mut out = Vec::new();
        if self.name.trim().is_empty() {
            out.push("agent.name is empty".into());
        }
        if self.model.trim().is_empty() {
            out.push("agent.model is empty".into());
        }
        if !self.base_url.is_empty() && !(self.base_url.starts_with("http://") || self.base_url.starts_with("https://")) {
            out.push(format!("agent.base-url \"{}\" must start with http:// or https://", self.base_url));
        }
        if !self.key_env.is_empty() && !is_env_name(&self.key_env) {
            out.push(format!("agent.key-env \"{}\" is not an environment variable name", self.key_env));
        }
        if !(0.0..=2.0).contains(&self.temperature) {
            out.push(format!("agent.temperature {} is outside 0..2", self.temperature));
        }
        if self.max_tokens == 0 || self.max_tokens > 200_000 {
            out.push(format!("agent.max-tokens {} is outside 1..200000", self.max_tokens));
        }
        out
    }
}

fn is_env_name(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_uppercase() || c == '_')
        && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

/// Reads the config; a missing file gives the defaults, a broken one the defaults plus the error.
pub fn load(path: &Path) -> ConfigView {
    let (config, exists, mut problems) = match std::fs::read_to_string(path) {
        Ok(text) => match Config::parse(&text) {
            Ok(c) => (c, true, Vec::new()),
            Err(e) => (Config::default(), true, vec![format!("{e} (using defaults)")]),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Config::default(), false, Vec::new()),
        Err(e) => (Config::default(), false, vec![format!("{}: {e}", path.display())]),
    };
    problems.extend(config.problems());
    ConfigView {
        config,
        path: path.to_owned(),
        exists,
        problems,
        providers: Provider::VARIANTS,
        cursor_styles: CursorStyle::VARIANTS,
    }
}

/// Tables a caller may write with `set_table` (every table of the config).
pub const TABLES: &[&str] = &["terminal", "agent", "docs", "voice", "extensions", "mcp"];

/// Sets keys of one table (`[agent]`, `[terminal]`, ...) from JSON, keeping everything else in
/// the file as it was, comments included. `null` removes a key (back to its default). The result
/// must parse and the table must have no problems, or nothing is written.
pub fn set_table(path: &Path, table: &str, values: &serde_json::Value) -> Result<ConfigView> {
    if !TABLES.contains(&table) {
        return Err(Error::Config(format!("no table [{table}] (tables: {})", TABLES.join(", "))));
    }
    let Some(values) = values.as_object() else {
        return Err(Error::Config(format!("[{table}] values must be an object")));
    };
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    let mut doc: toml_edit::DocumentMut = text.parse().map_err(|e: toml_edit::TomlError| Error::Config(e.to_string()))?;
    let entry = doc.entry(table).or_insert(toml_edit::table());
    let Some(t) = entry.as_table_mut() else {
        return Err(Error::Config(format!("{table} in the config file is not a table")));
    };
    for (key, value) in values {
        if value.is_null() {
            t.remove(key);
        } else {
            t.insert(key, json_to_toml(value)?);
        }
    }
    let parsed = Config::parse(&doc.to_string())?;
    let prefix = format!("{table}.");
    let problems: Vec<String> = parsed.problems().into_iter().filter(|p| p.starts_with(&prefix)).collect();
    if !problems.is_empty() {
        return Err(Error::Config(problems.join("; ")));
    }
    write_checked(path, &doc)?;
    Ok(load(path))
}

/// A JSON value as a toml_edit item (via toml's serializer, so numbers, arrays and tables map the
/// way serde maps them when the config is read back).
fn json_to_toml(value: &serde_json::Value) -> Result<toml_edit::Item> {
    #[derive(Serialize)]
    struct Wrap<'a> {
        v: &'a serde_json::Value,
    }
    let text = toml::to_string(&Wrap { v: value }).map_err(|e| Error::Config(format!("can't store {value}: {e}")))?;
    let doc: toml_edit::DocumentMut = text.parse().map_err(|e: toml_edit::TomlError| Error::Config(e.to_string()))?;
    Ok(doc["v"].clone())
}

fn write_checked(path: &Path, doc: &toml_edit::DocumentMut) -> Result<()> {
    Config::parse(&doc.to_string())?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("toml.tmp");
    std::fs::write(&tmp, doc.to_string())?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

pub fn schema() -> String {
    serde_json::to_string_pretty(&schemars::schema_for!(Config)).expect("schema serializes")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_file_is_the_defaults() {
        assert_eq!(Config::parse("").unwrap(), Config::default());
        assert!(Config::default().problems().is_empty());
    }

    #[test]
    fn keys_are_kebab_case_and_unknown_keys_fail() {
        let c = Config::parse("[terminal]\nfont-size = 16\ncursor-style = \"bar\"\n[agent]\nprovider = \"anthropic\"\n").unwrap();
        assert_eq!(c.terminal.font_size, 16.0);
        assert_eq!(c.terminal.cursor_style, CursorStyle::Bar);
        assert_eq!(c.agent.provider, Provider::Anthropic);
        assert!(Config::parse("[terminal]\nfont_size = 16\n").is_err());
    }

    #[test]
    fn agent_problems() {
        let bad = Agent {
            base_url: "localhost".into(),
            key_env: "my key".into(),
            temperature: 3.0,
            ..Agent::default()
        };
        let p = bad.problems();
        assert_eq!(p.len(), 3, "{p:?}");
        assert!(
            Agent {
                key_env: "ANTHROPIC_API_KEY".into(),
                ..Agent::default()
            }
            .problems()
            .is_empty()
        );
    }

    #[test]
    fn missing_and_broken_files() {
        let dir = tempfile::tempdir().unwrap();
        let v = load(&dir.path().join("none.toml"));
        assert!(!v.exists && v.problems.is_empty());
        let broken = dir.path().join("broken.toml");
        std::fs::write(&broken, "[terminal\n").unwrap();
        let v = load(&broken);
        assert!(v.exists && v.problems.len() == 1 && v.config == Config::default());
    }

    #[test]
    fn set_table_keeps_comments_and_other_tables() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sub/editor.toml");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            "# my editor\n[terminal]\nscheme = \"Classic\" # dark\n\n[agent]\nmodel = \"old\"\n",
        )
        .unwrap();
        let v = set_table(&path, "agent", &serde_json::json!({ "model": "claude-sonnet-5-5", "provider": "anthropic", "key-env": "ANTHROPIC_API_KEY", "temperature": 0.2 })).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("# my editor\n[terminal]\nscheme = \"Classic\" # dark\n"), "{text}");
        assert_eq!(v.config.agent.model, "claude-sonnet-5-5");
        assert_eq!(v.config.agent.provider, Provider::Anthropic);
        assert_eq!(v.config.agent.temperature, 0.2);
        assert_eq!(v.config.terminal.scheme, "Classic");
        // null removes a key (back to the default)
        let v = set_table(&path, "agent", &serde_json::json!({ "temperature": null })).unwrap();
        assert_eq!(v.config.agent.temperature, Agent::default().temperature);
    }

    #[test]
    fn set_table_refuses_bad_values_and_leaves_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("editor.toml");
        std::fs::write(&path, "[terminal]\nfont-size = 15 # big\n").unwrap();
        let before = std::fs::read_to_string(&path).unwrap();
        for (table, values) in [
            ("agent", serde_json::json!({ "model": "" })),
            ("agent", serde_json::json!({ "nope": 1 })),
            ("terminal", serde_json::json!({ "font-size": "big" })),
            ("bogus", serde_json::json!({ "x": 1 })),
            ("agent", serde_json::json!(["not", "an", "object"])),
        ] {
            assert!(set_table(&path, table, &values).is_err(), "{table} {values}");
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
        set_table(&path, "terminal", &serde_json::json!({ "scheme": "Test Chamber" })).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("font-size = 15 # big"), "{text}");
        assert_eq!(Config::parse(&text).unwrap().terminal.scheme, "Test Chamber");
    }

    #[test]
    fn set_table_creates_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("new/editor.toml");
        let v = set_table(&path, "extensions", &serde_json::json!({ "disabled": ["voice"] })).unwrap();
        assert_eq!(v.config.extensions.disabled, ["voice"]);
    }
}

#[cfg(test)]
mod example_tests {
    use super::*;

    #[test]
    fn example_config_is_the_defaults() {
        let c = Config::parse(include_str!("../../config/editor.toml")).unwrap();
        assert_eq!(c, Config::default());
    }

    #[test]
    fn committed_schema_is_current() {
        assert_eq!(
            include_str!("../../config/editor.schema.json").trim(),
            schema().trim(),
            "run `just schema`"
        );
    }
}
