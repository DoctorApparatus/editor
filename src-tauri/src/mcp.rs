//! MCP server: coding assistants and agents (Claude Code, opencode, Codex, ...) connect to it to
//! drive the editor: terminals, extensions, the canvas, commands, config, schemes, documents.
//!
//! Transport: Streamable HTTP (MCP 2025-11-25) on `http://127.0.0.1:<port>/mcp`, one JSON
//! response per request (no SSE stream; GET answers 405, which the spec allows). Started with the
//! editor unless `[mcp] enabled = false`. Clients that only speak stdio use `editor --mcp`
//! (mcp_stdio.rs), which finds the port and token by itself.
//!
//! Security: bound to 127.0.0.1 only; the Host header must be a loopback name with our port and
//! a present Origin must be loopback too (both against DNS rebinding from web pages); every
//! request needs `Authorization: Bearer <token>` (`~/.config/editor/mcp-token`, created once,
//! mode 0600) unless `require-token = false`.
//!
//! Tools that need the page (canvas, commands, the visible terminal screen) go through a small
//! request/reply bridge: Rust emits `mcp-ui` to the window, the page answers with `mcp_ui_reply`.
//! Every tool call is logged and sent to the page as `mcp-activity` (the mcp-status extension).

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::body::Bytes;
use axum::extract::State as AxState;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{oneshot, watch};

use crate::App;
use crate::extensions::Source;

pub const PROTOCOL_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const UI_TIMEOUT: Duration = Duration::from_secs(10);
const LOAD_TIMEOUT: Duration = Duration::from_secs(15);
const ACTIVITY: usize = 100;

const INSTRUCTIONS: &str = "This server controls the user's terminal editor while it runs. \
Everything in the editor except the terminal is an extension: to add or change features, write files with extension_write_files \
(read extension_guide first; it returns the rules and the full API) and check the returned load status. \
Built-in extensions can be copied and changed with extension_eject. Every change is snapshotted (snapshots_list, snapshot_restore). \
Use terminal_read to see what the user sees, terminal_send only for actions the user asked for, and canvas_show to present results as UI.";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub time: u64,
    pub client: String,
    pub tool: String,
    pub ok: bool,
    pub ms: u64,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub enabled: bool,
    pub url: Option<String>,
    pub token_file: PathBuf,
    pub require_token: bool,
    pub allow_terminal_input: bool,
    pub stdio_command: String,
    pub activity: Vec<Activity>,
    pub error: Option<String>,
}

pub struct Mcp {
    token: String,
    pub enabled: bool,
    pub require_token: bool,
    pub allow_terminal_input: bool,
    port: Mutex<Option<u16>>,
    error: Mutex<Option<String>>,
    ui_next: AtomicU64,
    ui_pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    /// Bumped every time the page reports an extension load (extension_write_files waits on it).
    pub loads: watch::Sender<u64>,
    activity: Mutex<VecDeque<Activity>>,
    clients: Mutex<HashMap<String, String>>,
}

pub fn token_path() -> PathBuf {
    crate::paths::config_home().join(crate::paths::APP).join("mcp-token")
}

/// Where the running editor records its MCP address for `editor --mcp`.
pub fn runtime_path() -> PathBuf {
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::paths::home().join(".cache"));
    base.join(crate::paths::APP).join("mcp.json")
}

fn random_hex(bytes: usize) -> String {
    use std::io::Read;
    let mut buf = vec![0u8; bytes];
    if std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buf))
        .is_err()
    {
        // Not expected on Linux; still unpredictable enough for a local token.
        let t = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        for (i, b) in buf.iter_mut().enumerate() {
            *b = (t >> ((i % 16) * 8)) as u8 ^ (std::process::id() as u8).wrapping_mul(i as u8 + 1);
        }
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// The token from ~/.config/editor/mcp-token, created (0600) on first use.
pub fn load_or_create_token() -> std::io::Result<String> {
    let path = token_path();
    if let Ok(t) = std::fs::read_to_string(&path) {
        let t = t.trim().to_owned();
        if t.len() >= 16 {
            return Ok(t);
        }
    }
    let token = random_hex(24);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(&path, format!("{token}\n"))?;
    std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    Ok(token)
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

impl Mcp {
    pub fn new(config: &crate::config::Mcp) -> Self {
        let (token, error) = match load_or_create_token() {
            Ok(t) => (t, None),
            Err(e) => (
                random_hex(24),
                Some(format!("can't store the token in {}: {e}", token_path().display())),
            ),
        };
        Self {
            token,
            enabled: config.enabled,
            require_token: config.require_token,
            allow_terminal_input: config.allow_terminal_input,
            port: Mutex::new(None),
            error: Mutex::new(error),
            ui_next: AtomicU64::new(1),
            ui_pending: Mutex::default(),
            loads: watch::Sender::new(0),
            activity: Mutex::default(),
            clients: Mutex::default(),
        }
    }

    pub fn url(&self) -> Option<String> {
        self.port.lock().expect("port lock").map(|p| format!("http://127.0.0.1:{p}/mcp"))
    }

    pub fn info(&self) -> Info {
        Info {
            enabled: self.enabled,
            url: self.url(),
            token_file: token_path(),
            require_token: self.require_token,
            allow_terminal_input: self.allow_terminal_input,
            stdio_command: "editor --mcp".into(),
            activity: self.activity.lock().expect("activity lock").iter().cloned().collect(),
            error: self.error.lock().expect("error lock").clone(),
        }
    }

    /// The page answered a bridge request.
    pub fn reply(&self, id: u64, result: Result<Value, String>) {
        if let Some(tx) = self.ui_pending.lock().expect("pending lock").remove(&id) {
            let _ = tx.send(result);
        }
    }

    fn record(&self, app: &AppHandle, a: Activity) {
        let mut log = self.activity.lock().expect("activity lock");
        log.push_back(a.clone());
        if log.len() > ACTIVITY {
            log.pop_front();
        }
        drop(log);
        let _ = app.emit("mcp-activity", a);
    }
}

/// Asks the page to do something only it can (canvas, commands, the visible screen).
async fn ui(app: &AppHandle, method: &str, params: Value) -> Result<Value, String> {
    let mcp = &app.state::<App>().mcp;
    let id = mcp.ui_next.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    mcp.ui_pending.lock().expect("pending lock").insert(id, tx);
    if app.get_webview_window("main").is_none()
        || app
            .emit_to("main", "mcp-ui", json!({ "id": id, "method": method, "params": params }))
            .is_err()
    {
        mcp.ui_pending.lock().expect("pending lock").remove(&id);
        return Err("the editor window isn't open".into());
    }
    match tokio::time::timeout(UI_TIMEOUT, rx).await {
        Ok(Ok(r)) => r,
        _ => {
            mcp.ui_pending.lock().expect("pending lock").remove(&id);
            Err("the editor window didn't answer (it may be reloading; try again)".into())
        }
    }
}

// --- HTTP ---------------------------------------------------------------------------------------

/// Starts the server on 127.0.0.1 (the configured port or one of the next ten) and records the
/// address for `editor --mcp`. Runs until the editor exits.
pub async fn serve(app: AppHandle, port: u16) {
    let mcp = &app.state::<App>().mcp;
    let mut listener = None;
    for p in port..=port.saturating_add(10) {
        if let Ok(l) = tokio::net::TcpListener::bind(("127.0.0.1", p)).await {
            listener = Some((l, p));
            break;
        }
    }
    let Some((listener, port)) = listener else {
        let msg = format!("ports {port}..{} on 127.0.0.1 are all taken", port.saturating_add(10));
        tracing::warn!("mcp: {msg}");
        *mcp.error.lock().expect("error lock") = Some(msg);
        return;
    };
    *mcp.port.lock().expect("port lock") = Some(port);
    let record = json!({ "url": format!("http://127.0.0.1:{port}/mcp"), "pid": std::process::id(), "tokenFile": token_path() });
    let path = runtime_path();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Err(e) = std::fs::write(&path, record.to_string()) {
        tracing::warn!("mcp: can't write {}: {e}", path.display());
    }
    tracing::info!("MCP server on http://127.0.0.1:{port}/mcp");
    let router = Router::new()
        .route("/mcp", post(handle_post).get(handle_get).delete(handle_get))
        .with_state(app.clone());
    if let Err(e) = axum::serve(listener, router).await {
        tracing::warn!("mcp server stopped: {e}");
    }
}

/// Removes the runtime record (on exit), if it is ours.
pub fn cleanup() {
    let path = runtime_path();
    let ours = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v["pid"].as_u64())
        == Some(u64::from(std::process::id()));
    if ours {
        let _ = std::fs::remove_file(path);
    }
}

fn error_response(status: StatusCode, message: &str) -> Response {
    (
        status,
        axum::Json(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32600, "message": message } })),
    )
        .into_response()
}

fn loopback_host(host: &str) -> bool {
    let host = host.trim();
    let name = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().map(|h| format!("[{h}]"))
    } else {
        host.split(':').next().map(str::to_owned)
    };
    matches!(name.as_deref(), Some("127.0.0.1" | "localhost" | "[::1]"))
}

/// Host must be loopback with our port; a present Origin must be loopback; the token must match.
#[allow(clippy::result_large_err)] // a ready HTTP response; built once per rejected request
pub fn check_request(headers: &HeaderMap, port: Option<u16>, token: Option<&str>) -> Result<(), Response> {
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or_default();
    let port_ok = port.is_none_or(|p| host.ends_with(&format!(":{p}")));
    if !loopback_host(host) || !port_ok {
        return Err(error_response(StatusCode::FORBIDDEN, "Host must be 127.0.0.1 or localhost"));
    }
    if let Some(origin) = headers.get(header::ORIGIN) {
        let o = origin.to_str().unwrap_or_default();
        let rest = o.strip_prefix("http://").or_else(|| o.strip_prefix("https://"));
        if !rest.is_some_and(|r| loopback_host(r.split('/').next().unwrap_or_default())) {
            return Err(error_response(StatusCode::FORBIDDEN, "requests from web pages are not allowed"));
        }
    }
    if let Some(token) = token {
        let got = headers
            .get(header::AUTHORIZATION)
            .and_then(|h| h.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .unwrap_or_default();
        // Constant-time comparison: don't leak the token through timing.
        let same = got.len() == token.len() && got.bytes().zip(token.bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0;
        if !same {
            return Err(error_response(
                StatusCode::UNAUTHORIZED,
                &format!(
                    "missing or wrong token: send \"Authorization: Bearer <token>\" with the token from {} (or connect with `editor --mcp`)",
                    token_path().display()
                ),
            ));
        }
    }
    if let Some(v) = headers.get("mcp-protocol-version")
        && !PROTOCOL_VERSIONS.contains(&v.to_str().unwrap_or_default())
    {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            &format!("unsupported MCP-Protocol-Version (supported: {})", PROTOCOL_VERSIONS.join(", ")),
        ));
    }
    Ok(())
}

async fn handle_get(AxState(app): AxState<AppHandle>, headers: HeaderMap) -> Response {
    let mcp = &app.state::<App>().mcp;
    if let Err(r) = check_request(
        &headers,
        *mcp.port.lock().expect("port lock"),
        mcp.require_token.then_some(mcp.token.as_str()),
    ) {
        return r;
    }
    // No server-initiated stream and no session teardown needed: the spec allows 405 for both.
    StatusCode::METHOD_NOT_ALLOWED.into_response()
}

async fn handle_post(AxState(app): AxState<AppHandle>, headers: HeaderMap, body: Bytes) -> Response {
    let mcp = &app.state::<App>().mcp;
    if let Err(r) = check_request(
        &headers,
        *mcp.port.lock().expect("port lock"),
        mcp.require_token.then_some(mcp.token.as_str()),
    ) {
        return r;
    }
    let msg: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": format!("parse error: {e}") } })),
            )
                .into_response();
        }
    };
    if !msg.is_object() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "send one JSON-RPC message per request (batches aren't supported)",
        );
    }
    let session = headers.get("mcp-session-id").and_then(|v| v.to_str().ok()).map(str::to_owned);
    let (Some(method), Some(id)) = (msg["method"].as_str(), msg.get("id").filter(|v| !v.is_null())) else {
        // A notification or a response from the client: accepted, nothing to answer.
        return StatusCode::ACCEPTED.into_response();
    };
    let mut new_session = None;
    let client = if method == "initialize" {
        let sid = random_hex(16);
        let name = msg["params"]["clientInfo"]["name"].as_str().unwrap_or("client").to_owned();
        mcp.clients.lock().expect("clients lock").insert(sid.clone(), name.clone());
        new_session = Some(sid);
        name
    } else {
        session
            .and_then(|s| mcp.clients.lock().expect("clients lock").get(&s).cloned())
            .unwrap_or_else(|| "client".into())
    };
    let reply = match dispatch(&app, method, &msg["params"], &client).await {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err((code, message)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
    };
    let mut response = axum::Json(reply).into_response();
    if let Some(sid) = new_session.and_then(|s| HeaderValue::from_str(&s).ok()) {
        response.headers_mut().insert("mcp-session-id", sid);
    }
    response
}

type RpcResult = Result<Value, (i64, String)>;

async fn dispatch(app: &AppHandle, method: &str, params: &Value, client: &str) -> RpcResult {
    match method {
        "initialize" => {
            let asked = params["protocolVersion"].as_str().unwrap_or_default();
            let version = if PROTOCOL_VERSIONS.contains(&asked) {
                asked
            } else {
                PROTOCOL_VERSIONS[0]
            };
            Ok(json!({
                "protocolVersion": version,
                "capabilities": { "tools": { "listChanged": false }, "resources": { "listChanged": false } },
                "serverInfo": { "name": "editor", "title": "editor", "version": env!("CARGO_PKG_VERSION") },
                "instructions": INSTRUCTIONS,
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tool_list() })),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or_default().to_owned();
            if !TOOLS.iter().any(|t| t.name == name) {
                return Err((-32602, format!("unknown tool \"{name}\"")));
            }
            let args = params
                .get("arguments")
                .cloned()
                .filter(|a| !a.is_null())
                .unwrap_or_else(|| json!({}));
            let started = Instant::now();
            let result = call_tool(app, &name, args.clone()).await;
            let mcp = &app.state::<App>().mcp;
            let summary = summarize(&name, &args);
            mcp.record(
                app,
                Activity {
                    time: now(),
                    client: client.into(),
                    tool: name,
                    ok: result.is_ok(),
                    ms: started.elapsed().as_millis() as u64,
                    summary,
                },
            );
            Ok(match result {
                Ok(value) => {
                    let text = match &value {
                        Value::String(s) => s.clone(),
                        v => serde_json::to_string_pretty(v).unwrap_or_default(),
                    };
                    let mut r = json!({ "content": [{ "type": "text", "text": text }], "isError": false });
                    if value.is_object() {
                        r["structuredContent"] = value;
                    }
                    r
                }
                Err(e) => json!({ "content": [{ "type": "text", "text": e }], "isError": true }),
            })
        }
        "resources/list" => Ok(json!({ "resources": [
            { "uri": "editor://extensions/guide", "name": "extension-guide", "title": "How to write editor extensions", "mimeType": "text/markdown" },
            { "uri": "editor://extensions/api", "name": "extension-api", "title": "The extension API (TypeScript declarations)", "mimeType": "text/plain" },
        ] })),
        "resources/read" => {
            let uri = params["uri"].as_str().unwrap_or_default();
            let (text, mime) = match uri {
                "editor://extensions/guide" => (crate::extensions::AGENTS_MD, "text/markdown"),
                "editor://extensions/api" => (crate::extensions::API_TYPES, "text/plain"),
                _ => return Err((-32002, format!("no resource {uri}"))),
            };
            Ok(json!({ "contents": [{ "uri": uri, "mimeType": mime, "text": text }] }))
        }
        _ => Err((-32601, format!("method not found: {method}"))),
    }
}

fn summarize(tool: &str, args: &Value) -> String {
    let pick = |k: &str| {
        args[k].as_str().map(|s| {
            if s.chars().count() > 60 {
                format!("{}…", s.chars().take(60).collect::<String>())
            } else {
                s.to_owned()
            }
        })
    };
    match tool {
        "terminal_send" => pick("text").map(|t| format!("typed {t:?}")),
        "extension_write_files" => Some(format!(
            "{}: {}",
            pick("name").unwrap_or_default(),
            args["files"]
                .as_object()
                .map(|f| f.keys().cloned().collect::<Vec<_>>().join(", "))
                .unwrap_or_default()
        )),
        "command_run" => pick("id"),
        "panel_place" => pick("panel"),
        "config_set" => pick("table"),
        "scheme_set"
        | "extension_eject"
        | "extension_reset"
        | "extension_remove"
        | "extension_read_file"
        | "extension_logs"
        | "extension_set_enabled" => pick("name"),
        "doc_read" | "doc_write" => pick("path"),
        _ => None,
    }
    .unwrap_or_default()
}

// --- tools --------------------------------------------------------------------------------------

struct ToolDef {
    name: &'static str,
    title: &'static str,
    description: &'static str,
    schema: fn() -> Value,
    read_only: bool,
    destructive: bool,
}

fn schema<T: JsonSchema>() -> Value {
    let mut v = serde_json::to_value(schemars::schema_for!(T)).unwrap_or_default();
    if let Some(o) = v.as_object_mut() {
        o.remove("$schema");
        o.remove("title");
        o.entry("properties").or_insert_with(|| json!({}));
    }
    v
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct NoArgs {}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct TerminalRead {
    /// Terminal session id (from terminals_list); default: the tab in front.
    session: Option<u32>,
    /// How many lines from the end (default 80, at most 2000).
    lines: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct TerminalSend {
    /// Terminal session id; default: the tab in front.
    session: Option<u32>,
    /// Text to type, like pasting.
    text: String,
    /// Press Enter after the text (default false).
    #[serde(default)]
    enter: bool,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct TerminalNew {}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SessionArg {
    session: u32,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct NameArg {
    /// Extension name (folder name).
    name: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ExtensionReadFile {
    name: String,
    /// Path inside the extension's folder, e.g. "index.js".
    path: String,
    /// "user" (the extensions folder) or "builtin" (shipped); default: the user copy if there is one.
    source: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ExtensionWriteFiles {
    /// Extension name: lowercase letters, digits, dashes. Created if it doesn't exist.
    name: String,
    /// Files to write, path inside the folder → full content. Include extension.toml for a new extension.
    files: BTreeMap<String, String>,
    /// Wait for the editor to reload and return this extension's load result (default true).
    wait: Option<bool>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetEnabled {
    name: String,
    enabled: bool,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct RevArg {
    /// Snapshot id from snapshots_list.
    rev: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CanvasShow {
    /// A generative-UI spec: { "type": "card", "children": [ { "type": "text", "text": "..." } ] }. See extension_guide for the types.
    spec: Value,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Notify {
    message: String,
    /// "info" (default), "ok" or "error".
    tone: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CommandRun {
    /// Command id from commands_list, e.g. "new-tab" or "docs.toggle".
    id: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ConfigSet {
    /// Table: terminal, agent, docs, voice, extensions or mcp.
    table: String,
    /// Keys to set (kebab-case, as in editor.toml); null removes a key.
    values: serde_json::Map<String, Value>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SchemeSet {
    /// Scheme name from schemes_list.
    name: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PanelPlace {
    /// Panel id "<extension>.<id>" from editor_state (panels).
    panel: String,
    /// Move it to this dock: "left", "right", "top" or "bottom". Remembered across restarts.
    side: Option<String>,
    /// The dock's size in pixels (width for left/right, height for top/bottom).
    size: Option<u32>,
    /// false closes its dock; otherwise the panel is shown (default true).
    open: Option<bool>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct DocRef {
    /// Folder index from docs_list.
    root: usize,
    /// Path inside that folder.
    path: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct DocWrite {
    root: usize,
    path: String,
    text: String,
}

macro_rules! tool {
    ($name:literal, $title:literal, $args:ty, $ro:expr, $destructive:expr, $desc:literal) => {
        ToolDef {
            name: $name,
            title: $title,
            description: $desc,
            schema: schema::<$args>,
            read_only: $ro,
            destructive: $destructive,
        }
    };
}

const TOOLS: &[ToolDef] = &[
    tool!(
        "editor_state",
        "Editor state",
        NoArgs,
        true,
        false,
        "Version, extensions folder, safe mode, running terminals, the four docks with their panels, and the MCP settings."
    ),
    tool!(
        "terminals_list",
        "List terminals",
        NoArgs,
        true,
        false,
        "Running terminal sessions (id, program, folder, size) and which one is in front."
    ),
    tool!(
        "terminal_read",
        "Read a terminal",
        TerminalRead,
        true,
        false,
        "The last lines of a terminal as plain text: what the user sees (screen and scrollback)."
    ),
    tool!(
        "terminal_send",
        "Type into a terminal",
        TerminalSend,
        false,
        true,
        "Types text into a terminal, optionally pressing Enter. Runs in the user's shell: only for actions the user asked for."
    ),
    tool!(
        "terminal_new",
        "Open a terminal tab",
        TerminalNew,
        false,
        false,
        "Opens a new terminal tab with the user's shell; returns its session id."
    ),
    tool!(
        "terminal_close",
        "Close a terminal",
        SessionArg,
        false,
        true,
        "Ends a terminal session (kills its program)."
    ),
    tool!(
        "extension_guide",
        "Extension guide",
        NoArgs,
        true,
        false,
        "How extensions work (rules, layout, background programs) and the full API as TypeScript declarations. Read this before writing an extension."
    ),
    tool!(
        "extensions_list",
        "List extensions",
        NoArgs,
        true,
        false,
        "Built-in and user extensions with whether they loaded last time, errors, and what they added."
    ),
    tool!(
        "extension_read_file",
        "Read an extension file",
        ExtensionReadFile,
        true,
        false,
        "A file of an extension (built-in or user), e.g. a built-in's index.js to learn from it."
    ),
    tool!(
        "extension_write_files",
        "Write extension files",
        ExtensionWriteFiles,
        false,
        false,
        "Creates or updates files of a user extension. The editor reloads within a second; returns the extension's load result (loaded, or failed with the error)."
    ),
    tool!(
        "extension_remove",
        "Remove an extension",
        NameArg,
        false,
        true,
        "Deletes a user extension's folder (kept in the snapshots)."
    ),
    tool!(
        "extension_eject",
        "Copy a built-in",
        NameArg,
        false,
        false,
        "Copies a built-in extension into the user folder so it can be changed; the copy replaces the built-in."
    ),
    tool!(
        "extension_reset",
        "Back to the built-in",
        NameArg,
        false,
        true,
        "Deletes the user's copy of a built-in so the built-in loads again (the copy stays in the snapshots)."
    ),
    tool!(
        "extension_set_enabled",
        "Switch an extension on or off",
        SetEnabled,
        false,
        false,
        "Turns an extension on or off (user: its extension.toml; built-in: [extensions] disabled)."
    ),
    tool!(
        "extension_logs",
        "Background program output",
        NameArg,
        true,
        false,
        "Whether an extension's background program runs, its exit status and recent stderr."
    ),
    tool!(
        "snapshots_list",
        "List snapshots",
        NoArgs,
        true,
        false,
        "Recent snapshots of the extensions folder (one per change)."
    ),
    tool!(
        "snapshot_restore",
        "Restore a snapshot",
        RevArg,
        false,
        true,
        "Puts the extensions folder back to a snapshot (the current state stays in the snapshots)."
    ),
    tool!(
        "canvas_show",
        "Show UI in the canvas",
        CanvasShow,
        false,
        false,
        "Shows a generative-UI spec in the editor's canvas panel (validated first; returns problems if any)."
    ),
    tool!(
        "notify",
        "Notify the user",
        Notify,
        false,
        false,
        "Shows a short message at the bottom of the editor window."
    ),
    tool!(
        "commands_list",
        "List commands",
        NoArgs,
        true,
        false,
        "Commands (built-in and from extensions) with their shortcuts."
    ),
    tool!(
        "command_run",
        "Run a command",
        CommandRun,
        false,
        false,
        "Runs a command by id, as if its shortcut was pressed."
    ),
    tool!(
        "config_get",
        "Read the config",
        NoArgs,
        true,
        false,
        "editor.toml as JSON, its path and any problems."
    ),
    tool!(
        "config_set",
        "Change the config",
        ConfigSet,
        false,
        false,
        "Sets keys of one editor.toml table (comments survive); invalid values are refused with the reason."
    ),
    tool!(
        "panel_place",
        "Place a panel",
        PanelPlace,
        false,
        false,
        "Shows, hides, resizes or moves any panel to the left, right, top or bottom dock. To add a new panel, write an extension (extension_guide)."
    ),
    tool!(
        "schemes_list",
        "List colour schemes",
        NoArgs,
        true,
        false,
        "Available colour schemes (built-in, Ghostty themes, user themes) and the current one."
    ),
    tool!(
        "scheme_set",
        "Switch colour scheme",
        SchemeSet,
        false,
        false,
        "Switches the terminal colour scheme and saves it."
    ),
    tool!(
        "docs_list",
        "List documents",
        NoArgs,
        true,
        false,
        "Markdown documents in the folders from [docs] dirs."
    ),
    tool!("doc_read", "Read a document", DocRef, true, false, "A markdown document's text."),
    tool!(
        "doc_write",
        "Write a document",
        DocWrite,
        false,
        true,
        "Writes a markdown document (inside the [docs] folders only)."
    ),
];

fn tool_list() -> Vec<Value> {
    TOOLS
        .iter()
        .map(|t| {
            json!({
                "name": t.name,
                "title": t.title,
                "description": t.description,
                "inputSchema": (t.schema)(),
                "annotations": { "title": t.title, "readOnlyHint": t.read_only, "destructiveHint": t.destructive, "openWorldHint": false },
            })
        })
        .collect()
}

fn args<T: for<'de> Deserialize<'de>>(v: Value) -> Result<T, String> {
    serde_json::from_value(v).map_err(|e| format!("invalid arguments: {e}"))
}

fn ok<T: Serialize>(v: T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

/// The front terminal according to the page, else the newest session.
async fn front_session(app: &AppHandle) -> Result<u32, String> {
    if let Ok(v) = ui(app, "terminal.front", json!({})).await
        && let Some(id) = v.as_u64()
    {
        return Ok(id as u32);
    }
    app.state::<App>()
        .sessions
        .list()
        .last()
        .map(|s| s.id)
        .ok_or_else(|| "no terminal is running".into())
}

fn last_status(state: &App) -> Value {
    std::fs::read_to_string(state.extensions.dir().join(".status.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(Value::Null)
}

async fn call_tool(app: &AppHandle, name: &str, a: Value) -> Result<Value, String> {
    let state = app.state::<App>();
    let st: &App = &state;
    match name {
        "editor_state" => {
            let _: NoArgs = args(a)?;
            Ok(json!({
                "version": env!("CARGO_PKG_VERSION"),
                "config": st.config_path,
                "extensions": st.extensions.state(),
                "terminals": st.sessions.list(),
                "docks": ui(app, "panels.layout", json!({})).await.ok(),
                "mcp": { "url": st.mcp.url(), "allowTerminalInput": st.config().config.mcp.allow_terminal_input },
            }))
        }
        "panel_place" => {
            let p: PanelPlace = args(a)?;
            if let Some(side) = &p.side
                && !["left", "right", "top", "bottom"].contains(&side.as_str())
            {
                return Err(format!("side must be \"left\", \"right\", \"top\" or \"bottom\", not {side:?}"));
            }
            let docks = ui(app, "panels.place", json!({ "panel": p.panel, "side": p.side, "size": p.size, "open": p.open })).await?;
            Ok(json!({ "docks": docks }))
        }
        "terminals_list" => {
            let _: NoArgs = args(a)?;
            let front = ui(app, "terminal.front", json!({})).await.ok();
            Ok(json!({ "terminals": st.sessions.list(), "front": front }))
        }
        "terminal_read" => {
            let p: TerminalRead = args(a)?;
            let lines = p.lines.unwrap_or(80).clamp(1, 2000);
            let session = match p.session {
                Some(s) => s,
                None => front_session(app).await?,
            };
            // The page's terminal knows exactly what's on screen; the replay buffer is the fallback.
            if let Ok(v) = ui(app, "terminal.read", json!({ "session": session, "lines": lines })).await
                && let Some(text) = v.as_str()
            {
                return Ok(json!({ "session": session, "text": text }));
            }
            let raw = st.sessions.tail(session, 256 * 1024).map_err(|e| e.to_string())?;
            Ok(json!({ "session": session, "text": crate::ansi::last_lines(&crate::ansi::strip(&String::from_utf8_lossy(&raw)), lines) }))
        }
        "terminal_send" => {
            let p: TerminalSend = args(a)?;
            // Read the config each time, so switching it in the editor applies at once.
            if !st.config().config.mcp.allow_terminal_input {
                return Err("typing into terminals is off ([mcp] allow-terminal-input = false in editor.toml)".into());
            }
            let session = match p.session {
                Some(s) => s,
                None => front_session(app).await?,
            };
            let mut text = p.text;
            if p.enter {
                text.push('\r');
            }
            st.sessions.write(session, text.as_bytes()).map_err(|e| e.to_string())?;
            Ok(json!({ "session": session, "sent": text.len() }))
        }
        "terminal_new" => {
            let _: TerminalNew = args(a)?;
            let info = st.spawn_shell(120, 32).map_err(|e| e.to_string())?;
            let _ = app.emit("sessions-changed", ());
            ok(info)
        }
        "terminal_close" => {
            let p: SessionArg = args(a)?;
            st.sessions.kill(p.session).map_err(|e| e.to_string())?;
            Ok(json!({ "closed": p.session }))
        }
        "extension_guide" => {
            let _: NoArgs = args(a)?;
            Ok(Value::String(format!(
                "{}\n\n---\n\n# editor-api.d.ts\n\n```ts\n{}\n```\n\nThe user's extensions folder: {}",
                crate::extensions::AGENTS_MD,
                crate::extensions::API_TYPES,
                st.extensions.dir().display()
            )))
        }
        "extensions_list" => {
            let _: NoArgs = args(a)?;
            Ok(
                json!({ "extensions": st.extensions.list(&st.config().config.extensions.disabled), "lastLoad": last_status(st), "dir": st.extensions.dir() }),
            )
        }
        "extension_read_file" => {
            let p: ExtensionReadFile = args(a)?;
            let source = match p.source.as_deref() {
                Some("builtin") => Source::Builtin,
                Some("user") => Source::User,
                Some(other) => return Err(format!("source must be \"user\" or \"builtin\", not \"{other}\"")),
                None if st.extensions.has_user(&p.name) => Source::User,
                None => Source::Builtin,
            };
            st.extensions
                .read(&p.name, source, &p.path)
                .map(Value::String)
                .map_err(|e| e.to_string())
        }
        "extension_write_files" => {
            let p: ExtensionWriteFiles = args(a)?;
            let mut loads = st.mcp.loads.subscribe();
            loads.mark_unchanged();
            let written = st.extensions.write_files(&p.name, &p.files).map_err(|e| e.to_string())?;
            if p.wait == Some(false) {
                return Ok(json!({ "written": written }));
            }
            // The watcher snapshots and reloads the page; the page reports the load.
            if tokio::time::timeout(LOAD_TIMEOUT, loads.changed()).await.is_err() {
                return Ok(
                    json!({ "written": written, "loaded": null, "note": "written, but the editor didn't report a reload within 15 s (is its window open?)" }),
                );
            }
            let status = last_status(st);
            let entry = status["extensions"]
                .as_array()
                .and_then(|l| l.iter().find(|e| e["name"] == p.name.as_str() && e["source"] == "user").cloned());
            Ok(
                json!({ "written": written, "load": entry.unwrap_or(json!({ "status": "not listed: is extension.toml there and valid?" })) }),
            )
        }
        "extension_remove" => {
            let p: NameArg = args(a)?;
            st.extensions.remove(&p.name).map_err(|e| e.to_string())?;
            Ok(json!({ "removed": p.name }))
        }
        "extension_eject" => {
            let p: NameArg = args(a)?;
            ok(json!({ "copied_to": st.extensions.eject(&p.name).map_err(|e| e.to_string())? }))
        }
        "extension_reset" => {
            let p: NameArg = args(a)?;
            st.extensions.reset(&p.name).map_err(|e| e.to_string())?;
            Ok(json!({ "reset": p.name }))
        }
        "extension_set_enabled" => {
            let p: SetEnabled = args(a)?;
            st.set_extension_enabled(&p.name, p.enabled).map_err(|e| e.to_string())?;
            if crate::extensions::Extensions::is_builtin(&p.name) && !st.extensions.has_user(&p.name) {
                let _ = app.emit("extensions-changed", vec![p.name.clone()]);
            }
            Ok(json!({ "name": p.name, "enabled": p.enabled }))
        }
        "extension_logs" => {
            let p: NameArg = args(a)?;
            ok(json!({ "process": st.processes.info(&p.name) }))
        }
        "snapshots_list" => {
            let _: NoArgs = args(a)?;
            ok(json!({ "snapshots": st.extensions.history(30) }))
        }
        "snapshot_restore" => {
            let p: RevArg = args(a)?;
            st.extensions.restore(&p.rev).map_err(|e| e.to_string())?;
            Ok(json!({ "restored": p.rev }))
        }
        "canvas_show" => {
            let p: CanvasShow = args(a)?;
            let problems = ui(app, "canvas.show", json!({ "spec": p.spec })).await?;
            Ok(json!({ "shown": problems.as_array().is_some_and(Vec::is_empty), "problems": problems }))
        }
        "notify" => {
            let p: Notify = args(a)?;
            ui(
                app,
                "notify",
                json!({ "message": p.message, "tone": p.tone.unwrap_or_else(|| "info".into()) }),
            )
            .await?;
            Ok(json!({ "shown": true }))
        }
        "commands_list" => {
            let _: NoArgs = args(a)?;
            Ok(json!({ "commands": ui(app, "commands.list", json!({})).await? }))
        }
        "command_run" => {
            let p: CommandRun = args(a)?;
            ui(app, "commands.run", json!({ "id": p.id })).await?;
            Ok(json!({ "ran": p.id }))
        }
        "config_get" => {
            let _: NoArgs = args(a)?;
            ok(st.config())
        }
        "config_set" => {
            let p: ConfigSet = args(a)?;
            let view = crate::config::set_table(&st.config_path, &p.table, &Value::Object(p.values)).map_err(|e| e.to_string())?;
            let _ = app.emit("config-changed", &p.table);
            ok(view)
        }
        "schemes_list" => {
            let _: NoArgs = args(a)?;
            Ok(json!({ "current": st.config().config.terminal.scheme, "schemes": st.themes.list() }))
        }
        "scheme_set" => {
            let p: SchemeSet = args(a)?;
            st.themes.read(&p.name).map_err(|e| e.to_string())?;
            if ui(app, "scheme.set", json!({ "name": p.name })).await.is_err() {
                crate::config::set_table(&st.config_path, "terminal", &json!({ "scheme": p.name })).map_err(|e| e.to_string())?;
            }
            Ok(json!({ "scheme": p.name }))
        }
        "docs_list" => {
            let _: NoArgs = args(a)?;
            let docs = st.docs();
            Ok(json!({ "roots": docs.roots(), "documents": docs.list() }))
        }
        "doc_read" => {
            let p: DocRef = args(a)?;
            st.docs().read(p.root, &p.path).map(Value::String).map_err(|e| e.to_string())
        }
        "doc_write" => {
            let p: DocWrite = args(a)?;
            st.docs().write(p.root, &p.path, &p.text).map_err(|e| e.to_string())?;
            Ok(json!({ "written": p.path }))
        }
        _ => Err(format!("unknown tool {name}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(
                axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        h
    }

    #[test]
    fn requests_must_be_local_and_carry_the_token() {
        let ok = headers(&[("host", "127.0.0.1:7437"), ("authorization", "Bearer secret-token-123")]);
        assert!(check_request(&ok, Some(7437), Some("secret-token-123")).is_ok());
        let localhost = headers(&[
            ("host", "localhost:7437"),
            ("origin", "http://localhost:3000"),
            ("authorization", "Bearer secret-token-123"),
        ]);
        assert!(check_request(&localhost, Some(7437), Some("secret-token-123")).is_ok());
        let status = |h: &HeaderMap, token: Option<&str>| check_request(h, Some(7437), token).err().map(|r| r.status());
        assert_eq!(
            status(&headers(&[("host", "127.0.0.1:7437")]), Some("secret-token-123")),
            Some(StatusCode::UNAUTHORIZED)
        );
        assert_eq!(
            status(
                &headers(&[("host", "127.0.0.1:7437"), ("authorization", "Bearer wrong-token-xxxx")]),
                Some("secret-token-123")
            ),
            Some(StatusCode::UNAUTHORIZED)
        );
        // DNS rebinding: a page on evil.com resolving to 127.0.0.1 sends its own Host / Origin.
        assert_eq!(status(&headers(&[("host", "evil.com:7437")]), None), Some(StatusCode::FORBIDDEN));
        assert_eq!(
            status(&headers(&[("host", "127.0.0.1:7437"), ("origin", "http://evil.com")]), None),
            Some(StatusCode::FORBIDDEN)
        );
        assert_eq!(
            status(
                &headers(&[("host", "127.0.0.1:7437"), ("origin", "http://localhost.evil.com")]),
                None
            ),
            Some(StatusCode::FORBIDDEN)
        );
        assert_eq!(
            status(&headers(&[("host", "127.0.0.1:7437"), ("origin", "null")]), None),
            Some(StatusCode::FORBIDDEN)
        );
        assert_eq!(
            status(&headers(&[("host", "127.0.0.1:9999")]), None),
            Some(StatusCode::FORBIDDEN),
            "another port"
        );
        assert_eq!(
            status(
                &headers(&[("host", "127.0.0.1:7437"), ("mcp-protocol-version", "1999-01-01")]),
                None
            ),
            Some(StatusCode::BAD_REQUEST)
        );
        assert!(
            check_request(
                &headers(&[("host", "[::1]:7437"), ("mcp-protocol-version", "2025-06-18")]),
                Some(7437),
                None
            )
            .is_ok()
        );
    }

    #[test]
    fn every_tool_has_an_object_schema_and_a_dispatch_arm() {
        let src = include_str!("mcp.rs");
        for t in TOOLS {
            let s = (t.schema)();
            assert_eq!(s["type"], "object", "{}", t.name);
            assert!(s["properties"].is_object(), "{}", t.name);
            assert!(
                src.contains(&format!("        \"{}\" => {{", t.name)),
                "{} has no arm in call_tool",
                t.name
            );
        }
        let names: std::collections::HashSet<_> = TOOLS.iter().map(|t| t.name).collect();
        assert_eq!(names.len(), TOOLS.len(), "duplicate tool names");
        let w = schema::<ExtensionWriteFiles>();
        assert_eq!(w["required"], json!(["name", "files"]));
    }

    #[test]
    fn tokens_are_long_random_hex() {
        let a = random_hex(24);
        assert_eq!(a.len(), 48);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, random_hex(24));
    }
}
