//! editor: a terminal-first editor. The window is a GPU terminal (xterm.js on a real PTY) with
//! Ghostty colour schemes, plus a dock for markdown documents and generative UI, a voice bar
//! (placeholder) and a settings drawer for the AI agent. Config: ~/.config/editor/editor.toml.
//!
//! `editor [DIR] [--config FILE] [--safe] [--print-schema]`: DIR is where new terminals start.
//!
//! Extensions (`~/.config/editor/extensions/`) change the editor while it runs: saving a file
//! there reloads the UI, and the shells survive the reload (see extensions.rs, pty.rs).

// No console window on Windows release builds; harmless elsewhere.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ansi;
mod config;
mod docs;
mod error;
mod extensions;
mod mcp;
mod mcp_stdio;
mod paths;
mod process;
mod pty;
mod themes;

use std::path::PathBuf;

use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{Emitter, Manager, RunEvent, State};
use tracing_subscriber::EnvFilter;

use crate::config::ConfigView;
use crate::error::Result;
use crate::pty::{Exit, SessionInfo, Sessions, SpawnOptions};

const USAGE: &str = "usage: editor [DIR] [--config FILE] [--extensions DIR] [--safe]
       editor --list-extensions | --eject NAME | --reset NAME | --print-schema
       editor --mcp [--launch]

  DIR               start new terminals here (default: terminal.cwd, then $HOME)
  --config FILE     use FILE instead of ~/.config/editor/editor.toml
  --extensions DIR  use DIR instead of ~/.config/editor/extensions
  --safe            only the built-in extensions as shipped (to recover from a broken change)
  --list-extensions print every extension (built-in and yours) and whether it loads
  --eject NAME      copy a built-in extension into the extensions folder to change it
  --reset NAME      delete your copy of a built-in, so the built-in loads again
  --print-schema    print the JSON schema of the config file and exit
  --mcp             MCP over stdio, bridged to the running editor's server (for coding
                    assistants: `claude mcp add editor -- editor --mcp`); --launch starts the
                    editor first if it isn't running";

struct App {
    config_path: PathBuf,
    start_dir: Option<PathBuf>,
    themes: themes::Themes,
    sessions: Sessions,
    extensions: extensions::Extensions,
    processes: process::Processes,
    mcp: mcp::Mcp,
    watcher: std::sync::Mutex<Option<notify_debouncer_mini::Debouncer<notify_debouncer_mini::notify::RecommendedWatcher>>>,
}

impl App {
    fn config(&self) -> ConfigView {
        config::load(&self.config_path)
    }
    fn docs(&self) -> docs::Docs {
        docs::Docs::new(&self.config().config.docs.dirs)
    }

    /// Starts the user's shell in a new session (the page attaches to it).
    fn spawn_shell(&self, cols: u16, rows: u16) -> Result<SessionInfo> {
        let t = self.config().config.terminal;
        let program = t
            .shell
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| std::env::var("SHELL").ok())
            .unwrap_or_else(|| "/bin/sh".into());
        let cwd = self
            .start_dir
            .clone()
            .or_else(|| t.cwd.as_deref().map(paths::expand))
            .filter(|p| p.is_dir())
            .unwrap_or_else(paths::home);
        let options = SpawnOptions::builder()
            .program(program.clone())
            .args(t.args.clone())
            .cwd(cwd.clone())
            .cols(cols)
            .rows(rows)
            .build();
        let info = self.sessions.spawn(options)?;
        tracing::info!(id = info.id, %program, cwd = %cwd.display(), "terminal started");
        Ok(info)
    }

    /// Your extensions: `enabled` in their extension.toml. Built-ins: `[extensions] disabled`.
    fn set_extension_enabled(&self, name: &str, enabled: bool) -> Result<()> {
        if self.extensions.has_user(name) {
            return self.extensions.set_enabled(name, enabled);
        }
        if !extensions::Extensions::is_builtin(name) {
            return Err(error::Error::Extension(format!("no extension \"{name}\"")));
        }
        let mut disabled = self.config().config.extensions.disabled;
        disabled.retain(|n| n != name);
        if !enabled {
            disabled.push(name.to_owned());
        }
        config::set_table(&self.config_path, "extensions", &serde_json::json!({ "disabled": disabled }))?;
        Ok(())
    }
}

#[tauri::command]
fn get_config(app: State<'_, App>) -> ConfigView {
    app.config()
}

/// Sets keys of one config table (`[agent]`, `[terminal]`, ...); `null` removes a key. Comments
/// in the file survive; invalid values are refused and nothing is written.
#[tauri::command]
fn config_set(app: State<'_, App>, table: String, values: serde_json::Value) -> Result<ConfigView> {
    let view = config::set_table(&app.config_path, &table, &values)?;
    tracing::info!(path = %app.config_path.display(), table, "saved");
    Ok(view)
}

/// Whether an environment variable is set (the agent menu shows if the key variable exists);
/// never returns the value.
#[tauri::command]
fn env_present(name: String) -> bool {
    std::env::var_os(&name).is_some_and(|v| !v.is_empty())
}

#[tauri::command]
fn list_themes(app: State<'_, App>) -> Vec<themes::ThemeEntry> {
    app.themes.list()
}

#[tauri::command]
fn read_theme(app: State<'_, App>, name: String) -> Result<String> {
    app.themes.read(&name)
}

#[tauri::command]
fn docs_roots(app: State<'_, App>) -> Vec<docs::DocRoot> {
    app.docs().roots().to_vec()
}

#[tauri::command]
fn list_docs(app: State<'_, App>) -> Vec<docs::DocEntry> {
    app.docs().list()
}

#[tauri::command]
fn read_doc(app: State<'_, App>, root: usize, path: String) -> Result<String> {
    app.docs().read(root, &path)
}

#[tauri::command]
fn write_doc(app: State<'_, App>, root: usize, path: String, text: String) -> Result<()> {
    app.docs().write(root, &path, &text)
}

/// Starts a shell; the page then attaches to it with `pty_attach`.
#[tauri::command]
fn pty_spawn(app: State<'_, App>, cols: u16, rows: u16) -> Result<SessionInfo> {
    app.spawn_shell(cols, rows)
}

/// Connects the page to a running shell: replays its recent output, then streams. Used for new
/// tabs and to reconnect every tab after the UI reloads.
#[tauri::command]
fn pty_attach(app: State<'_, App>, id: u32, output: Channel<InvokeResponseBody>, exit: Channel<Exit>) -> Result<SessionInfo> {
    pty::attach_channels(&app.sessions, id, output, exit)
}

#[tauri::command]
fn pty_list(app: State<'_, App>) -> Vec<SessionInfo> {
    app.sessions.list()
}

#[tauri::command]
fn extensions_state(app: State<'_, App>) -> extensions::State {
    app.extensions.state()
}

#[tauri::command]
fn list_extensions(app: State<'_, App>) -> Vec<extensions::ExtensionInfo> {
    app.extensions.list(&app.config().config.extensions.disabled)
}

#[tauri::command]
fn read_extension_file(app: State<'_, App>, name: String, source: extensions::Source, path: String) -> Result<String> {
    app.extensions.read(&name, source, &path)
}

/// Your extensions: `enabled` in their extension.toml (the watcher then reloads the page).
/// Built-ins: `[extensions] disabled` in editor.toml (the page reloads itself).
#[tauri::command]
fn set_extension_enabled(app: State<'_, App>, name: String, enabled: bool) -> Result<()> {
    app.set_extension_enabled(&name, enabled)
}

/// Copies a built-in into the extensions folder (the watcher reloads the page with the copy).
#[tauri::command]
fn eject_extension(app: State<'_, App>, name: String) -> Result<PathBuf> {
    app.extensions.eject(&name)
}

#[tauri::command]
fn reset_extension(app: State<'_, App>, name: String) -> Result<()> {
    app.extensions.reset(&name)
}

/// Starts (or keeps) an extension's background program; true when it (re)started.
#[tauri::command]
fn ext_process_start(app: State<'_, App>, name: String) -> Result<bool> {
    let info = app
        .extensions
        .list(&[])
        .into_iter()
        .find(|e| e.name == name && e.source == extensions::Source::User);
    let Some(info) = info.filter(|i| i.load) else {
        return Err(error::Error::Extension(format!(
            "{name} is not a loadable extension in your folder"
        )));
    };
    let cmd = info.manifest.map(|m| m.process).unwrap_or_default();
    let dir = info.dir.expect("user extensions have a folder");
    let env = [
        ("EDITOR_EXTENSION", name.clone()),
        ("EDITOR_EXTENSIONS_DIR", app.extensions.dir().display().to_string()),
        ("EDITOR_CONFIG", app.config_path.display().to_string()),
    ];
    app.processes.ensure(&name, &dir, &cmd, &env)
}

#[tauri::command]
fn ext_process_attach(app: State<'_, App>, name: String, output: Channel<String>) -> Result<()> {
    app.processes.attach(&name, move |line| {
        let _ = output.send(line);
    })
}

#[tauri::command]
fn ext_process_send(app: State<'_, App>, name: String, line: String) -> Result<()> {
    app.processes.send(&name, &line)
}

#[tauri::command]
fn ext_process_info(app: State<'_, App>, name: String) -> Option<process::ProcessInfo> {
    app.processes.info(&name)
}

/// Stops the programs of extensions that didn't load this time.
#[tauri::command]
fn ext_process_retain(app: State<'_, App>, names: Vec<String>) {
    app.processes.retain(&names);
}

/// The page reports each extension's load result; written to `<extensions>/.status.json`.
#[tauri::command]
fn report_extension_status(app: State<'_, App>, results: serde_json::Value) -> Result<()> {
    app.extensions.write_status(&results)?;
    app.mcp.loads.send_modify(|n| *n += 1);
    Ok(())
}

/// The MCP server's address, settings and recent tool calls (for the mcp-status extension).
#[tauri::command]
fn mcp_info(app: State<'_, App>) -> mcp::Info {
    let mut info = app.mcp.info();
    info.allow_terminal_input = app.config().config.mcp.allow_terminal_input;
    info
}

/// The page's answer to an `mcp-ui` request.
#[tauri::command]
fn mcp_ui_reply(app: State<'_, App>, id: u64, ok: bool, value: serde_json::Value) {
    app.mcp.reply(
        id,
        if ok {
            Ok(value)
        } else {
            Err(value.as_str().map(str::to_owned).unwrap_or_else(|| value.to_string()))
        },
    );
}

#[tauri::command]
fn extension_history(app: State<'_, App>) -> Vec<extensions::Snapshot> {
    app.extensions.history(20)
}

#[tauri::command]
fn restore_extension_snapshot(app: State<'_, App>, rev: String) -> Result<()> {
    app.extensions.restore(&rev)
}

#[tauri::command]
fn pty_write(app: State<'_, App>, id: u32, data: String) -> Result<()> {
    app.sessions.write(id, data.as_bytes())
}

#[tauri::command]
fn pty_resize(app: State<'_, App>, id: u32, cols: u16, rows: u16) -> Result<()> {
    app.sessions.resize(id, cols, rows)
}

#[tauri::command]
fn pty_kill(app: State<'_, App>, id: u32) -> Result<()> {
    app.sessions.kill(id)
}

fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();

    let mut config_path = config::default_path();
    let mut start_dir = None;
    let mut extensions_dir = extensions::Extensions::default_dir();
    let mut safe = false;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "-h" | "--help" => {
                println!("{USAGE}");
                return Ok(());
            }
            "--print-schema" => {
                println!("{}", config::schema());
                return Ok(());
            }
            "--safe" => safe = true,
            "--mcp" => {
                // stdio bridge for MCP clients: talks to the running editor's server.
                let launch = args.any(|a| a == "--launch");
                return mcp_stdio::run(&config_path, launch);
            }
            "--list-extensions" | "--eject" | "--reset" => {
                let ext = extensions::Extensions::new(extensions_dir.clone(), false);
                if let Err(e) = ext.prepare() {
                    anyhow::bail!("{}: {e}", ext.dir().display());
                }
                match arg.as_str() {
                    "--eject" => {
                        let name = args.next().ok_or_else(|| anyhow::anyhow!("--eject needs a name\n\n{USAGE}"))?;
                        println!("{}", ext.eject(&name)?.display());
                    }
                    "--reset" => {
                        let name = args.next().ok_or_else(|| anyhow::anyhow!("--reset needs a name\n\n{USAGE}"))?;
                        ext.reset(&name)?;
                        println!("{name}: the built-in loads again (your copy is in the snapshots)");
                    }
                    _ => {
                        let disabled = config::load(&config_path).config.extensions.disabled;
                        // What the running editor reported after its last load (import/activate errors).
                        let last: serde_json::Value = std::fs::read_to_string(ext.dir().join(".status.json"))
                            .ok()
                            .and_then(|t| serde_json::from_str(&t).ok())
                            .unwrap_or_default();
                        let runtime = |name: &str, source: &str| -> Option<(String, String)> {
                            let r = last["extensions"]
                                .as_array()?
                                .iter()
                                .find(|r| r["name"] == name && r["source"] == source)?;
                            Some((r["status"].as_str()?.to_owned(), r["error"].as_str().unwrap_or_default().to_owned()))
                        };
                        println!("{:<24} {:<10} {:<22} PROBLEMS", "NAME", "SOURCE", "STATE (last load)");
                        for e in ext.list(&disabled) {
                            let src = match e.source {
                                extensions::Source::Builtin => "built-in",
                                extensions::Source::User if e.builtin => "your copy",
                                extensions::Source::User => "yours",
                            };
                            let source = if e.source == extensions::Source::Builtin {
                                "builtin"
                            } else {
                                "user"
                            };
                            let (state, problems) = if e.shadowed {
                                ("replaced by your copy".to_owned(), String::new())
                            } else if let Some((status, error)) = runtime(&e.name, source) {
                                (status, if error.is_empty() { e.problems.join("; ") } else { error })
                            } else {
                                ((if e.load { "loads" } else { "off" }).to_owned(), e.problems.join("; "))
                            };
                            println!("{:<24} {:<10} {:<22} {}", e.name, src, state, problems);
                        }
                    }
                }
                return Ok(());
            }
            "--extensions" => {
                extensions_dir = args
                    .next()
                    .map(PathBuf::from)
                    .ok_or_else(|| anyhow::anyhow!("--extensions needs a folder\n\n{USAGE}"))?
            }
            "--config" => {
                config_path = args
                    .next()
                    .map(PathBuf::from)
                    .ok_or_else(|| anyhow::anyhow!("--config needs a file\n\n{USAGE}"))?
            }
            other if other.starts_with('-') => anyhow::bail!("unknown option {other}\n\n{USAGE}"),
            dir => {
                let p = std::fs::canonicalize(dir).map_err(|e| anyhow::anyhow!("{dir}: {e}"))?;
                anyhow::ensure!(p.is_dir(), "{dir} is not a folder");
                start_dir = Some(p);
            }
        }
    }

    let view = config::load(&config_path);
    for p in &view.problems {
        tracing::warn!("{p}");
    }

    let extensions = extensions::Extensions::new(extensions_dir, safe);
    if let Err(e) = extensions.prepare() {
        tracing::warn!(dir = %extensions.dir().display(), "extensions folder: {e}");
    }
    if safe {
        tracing::warn!("safe mode: extensions are off");
    }

    let view_mcp_port = view.config.mcp.port;
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(App {
            config_path,
            start_dir,
            themes: themes::Themes::system(),
            sessions: Sessions::default(),
            extensions,
            processes: process::Processes::default(),
            mcp: mcp::Mcp::new(&view.config.mcp),
            watcher: Default::default(),
        })
        .setup(move |app| {
            // Saving a file in an extension reloads the page; the shells keep running.
            let handle = app.handle().clone();
            let state = app.state::<App>();
            match state.extensions.watch(move |names| {
                tracing::info!(?names, "extensions changed, reloading the UI");
                let _ = handle.emit("extensions-changed", names);
            }) {
                Ok(w) => *state.watcher.lock().expect("watcher lock") = Some(w),
                Err(e) => tracing::warn!("not watching extensions: {e}"),
            }
            // The MCP server for coding assistants and agents (on unless [mcp] enabled = false).
            if state.mcp.enabled {
                let port = view_mcp_port;
                tauri::async_runtime::spawn(mcp::serve(app.handle().clone(), port));
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_config,
            config_set,
            env_present,
            list_themes,
            read_theme,
            docs_roots,
            list_docs,
            read_doc,
            write_doc,
            extensions_state,
            list_extensions,
            read_extension_file,
            set_extension_enabled,
            extension_history,
            restore_extension_snapshot,
            report_extension_status,
            mcp_info,
            mcp_ui_reply,
            eject_extension,
            reset_extension,
            ext_process_start,
            ext_process_attach,
            ext_process_send,
            ext_process_info,
            ext_process_retain,
            pty_spawn,
            pty_attach,
            pty_list,
            pty_write,
            pty_resize,
            pty_kill,
        ])
        .build(tauri::generate_context!())?;
    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            handle.state::<App>().sessions.kill_all();
            handle.state::<App>().processes.stop_all();
            mcp::cleanup();
        }
    });
    Ok(())
}
