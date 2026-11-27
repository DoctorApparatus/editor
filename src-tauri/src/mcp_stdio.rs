//! `editor --mcp`: MCP over stdio for clients that launch a command (Claude Code, opencode, Codex,
//! Cursor, ...). Each JSON-RPC line on stdin is POSTed to the running editor's Streamable HTTP
//! server, the reply goes to stdout. The address comes from the runtime file the editor writes
//! (mcp.json), the token from ~/.config/editor/mcp-token, so nothing needs configuring.
//!
//! If the editor isn't running, requests get a JSON-RPC error that says so; `--launch` starts the
//! editor (in its own process group, so it outlives the client) and waits for its server.

use std::io::{BufRead, Write};
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::mcp;

const LAUNCH_WAIT: Duration = Duration::from_secs(20);

fn server_url(config_path: &Path) -> String {
    std::fs::read_to_string(mcp::runtime_path())
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v["url"].as_str().map(str::to_owned))
        .unwrap_or_else(|| format!("http://127.0.0.1:{}/mcp", crate::config::load(config_path).config.mcp.port))
}

struct Bridge {
    agent: ureq::Agent,
    token: String,
    config_path: std::path::PathBuf,
    session: Option<String>,
    version: Option<String>,
    launch: bool,
    launched: bool,
}

enum Sent {
    Reply(String),
    Nothing,
    Down(String),
}

impl Bridge {
    fn post(&mut self, line: &str) -> Sent {
        let url = server_url(&self.config_path);
        let mut req = self
            .agent
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .header("Authorization", &format!("Bearer {}", self.token));
        if let Some(s) = &self.session {
            req = req.header("Mcp-Session-Id", s);
        }
        if let Some(v) = &self.version {
            req = req.header("MCP-Protocol-Version", v);
        }
        let resp = match req.send(line) {
            Ok(r) => r,
            Err(e) => return Sent::Down(format!("{url}: {e}")),
        };
        if let Some(s) = resp.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
            self.session = Some(s.to_owned());
        }
        let status = resp.status().as_u16();
        let body = resp.into_body().read_to_string().unwrap_or_default();
        if status == 202 || body.trim().is_empty() {
            return Sent::Nothing;
        }
        Sent::Reply(body)
    }

    fn launch_editor(&mut self) -> bool {
        if self.launched {
            return false;
        }
        self.launched = true;
        let Ok(exe) = std::env::current_exe() else { return false };
        let mut cmd = std::process::Command::new(exe);
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
        if cmd.spawn().is_err() {
            return false;
        }
        eprintln!("editor --mcp: started the editor, waiting for its MCP server");
        let start = Instant::now();
        while start.elapsed() < LAUNCH_WAIT {
            std::thread::sleep(Duration::from_millis(300));
            let url = server_url(&self.config_path);
            let probe = self
                .agent
                .post(&url)
                .header("Authorization", &format!("Bearer {}", self.token))
                .send(r#"{"jsonrpc":"2.0","id":0,"method":"ping"}"#);
            if probe.is_ok() {
                return true;
            }
        }
        false
    }
}

pub fn run(config_path: &Path, launch: bool) -> anyhow::Result<()> {
    let token = mcp::load_or_create_token()?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(120)))
        .build()
        .into();
    let mut bridge = Bridge {
        agent,
        token,
        config_path: config_path.to_owned(),
        session: None,
        version: None,
        launch,
        launched: false,
    };
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let id = msg.get("id").cloned().filter(|v| !v.is_null());
        let is_request = id.is_some() && msg.get("method").is_some();
        let mut sent = bridge.post(&line);
        if matches!(sent, Sent::Down(_)) && bridge.launch && bridge.launch_editor() {
            sent = bridge.post(&line);
        }
        let reply = match sent {
            Sent::Nothing => continue,
            Sent::Reply(body) => match serde_json::from_str::<Value>(&body) {
                Ok(mut v) => {
                    // Errors raised before the server knew the request id (auth, Host checks) carry
                    // id null; give them the request's id so the client can match them.
                    if v.get("id").is_some_and(Value::is_null)
                        && let Some(id) = &id
                    {
                        v["id"] = id.clone();
                    }
                    if msg["method"] == "initialize" {
                        bridge.version = v["result"]["protocolVersion"].as_str().map(str::to_owned);
                    }
                    v
                }
                Err(_) => {
                    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32603, "message": format!("the editor sent something that isn't JSON: {}", body.chars().take(200).collect::<String>()) } })
                }
            },
            Sent::Down(why) => {
                if !is_request {
                    continue;
                }
                let hint = if bridge.launch {
                    "and starting it failed"
                } else {
                    "start it (or connect with `editor --mcp --launch`)"
                };
                json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": format!("The editor isn't running {hint}. ({why})") } })
            }
        };
        if !is_request {
            continue;
        }
        writeln!(stdout, "{}", serde_json::to_string(&reply)?)?;
        stdout.flush()?;
    }
    Ok(())
}
