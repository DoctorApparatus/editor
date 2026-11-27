//! Background programs for extensions (`process = ["node", "server.mjs"]` in extension.toml):
//! backend features in any language, with no Rust and no rebuild.
//!
//! Protocol: newline-delimited JSON over the program's stdin/stdout, one message per line. The
//! page sends `{"id":1,"method":"status","params":{...}}` and expects `{"id":1,"result":...}` or
//! `{"id":1,"error":{"message":"..."}}`. Lines without an `id` are notifications either way
//! (`{"method":"changed","params":{...}}`). Rust only relays lines; it doesn't parse them.
//!
//! A program outlives page reloads, like the shells: when the page loads the extension again and
//! nothing in its folder changed, it reconnects to the running program; if files changed, the
//! program is restarted. stderr goes to a ring buffer shown in the Extensions panel and in
//! .status.json. Programs stop when their extension is no longer loaded and when the editor exits.

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::error::{Error, Result};

/// Lines kept while no page is attached (a reload in progress), and stderr lines kept for display.
const KEEP_LINES: usize = 500;
const STDERR_LINES: usize = 100;
/// A single message larger than this is dropped (a runaway program shouldn't fill memory).
const MAX_LINE: usize = 4 * 1024 * 1024;

type LineFn = Box<dyn Fn(String) + Send>;

#[derive(Default)]
struct Sink {
    output: Option<LineFn>,
    pending: VecDeque<String>,
    stderr: VecDeque<String>,
    exit: Option<String>,
}

struct Proc {
    child: Child,
    stdin: ChildStdin,
    fingerprint: u64,
    sink: Arc<Mutex<Sink>>,
}

#[derive(Default, Clone)]
pub struct Processes {
    map: Arc<Mutex<HashMap<String, Proc>>>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub running: bool,
    pub pid: Option<u32>,
    /// How it ended, if it did ("exit code 1", "signal 9").
    pub exit: Option<String>,
    /// The last lines it wrote to stderr.
    pub stderr: Vec<String>,
}

/// What a program depends on: its command and every file in the extension folder (size and
/// modification time). A different fingerprint means "restart it".
pub fn fingerprint(dir: &Path, cmd: &[String]) -> u64 {
    fn walk(dir: &Path, out: &mut Vec<(PathBuf, u64, u128)>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            let name = e.file_name();
            if name == "node_modules" || name.to_string_lossy().starts_with('.') {
                continue;
            }
            let Ok(meta) = e.metadata() else { continue };
            if meta.is_dir() {
                walk(&e.path(), out);
            } else {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_nanos());
                out.push((e.path(), meta.len(), mtime));
            }
        }
    }
    let mut files = Vec::new();
    walk(dir, &mut files);
    files.sort();
    let mut h = DefaultHasher::new();
    cmd.hash(&mut h);
    files.hash(&mut h);
    h.finish()
}

impl Processes {
    /// Starts the extension's program, or keeps the running one if nothing changed. Returns true
    /// when it (re)started.
    pub fn ensure(&self, name: &str, dir: &Path, cmd: &[String], env: &[(&str, String)]) -> Result<bool> {
        let fp = fingerprint(dir, cmd);
        let mut map = self.map.lock().expect("processes lock");
        if let Some(p) = map.get_mut(name) {
            let alive = matches!(p.child.try_wait(), Ok(None));
            if alive && p.fingerprint == fp {
                return Ok(false);
            }
            let _ = p.child.kill();
            let _ = p.child.wait();
            map.remove(name);
        }
        let Some((program, args)) = cmd.split_first() else {
            return Err(Error::Extension(format!("{name}: process is empty")));
        };
        // "./server" and "bin/server" start in the extension folder; "node" is looked up in PATH.
        let program = if program.contains('/') && !Path::new(program).is_absolute() {
            dir.join(program)
        } else {
            PathBuf::from(program)
        };
        let mut child = Command::new(&program)
            .args(args)
            .current_dir(dir)
            .envs(env.iter().map(|(k, v)| (*k, v.as_str())))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| Error::Extension(format!("{name}: can't start {}: {e}", program.display())))?;
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let sink = Arc::new(Mutex::new(Sink::default()));

        let out_sink = sink.clone();
        let label = name.to_owned();
        std::thread::Builder::new().name(format!("ext-{name}-out")).spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(n) if n > MAX_LINE => tracing::warn!(extension = %label, "dropped a {n}-byte message"),
                    Ok(_) => {
                        let msg = line.trim_end_matches(['\n', '\r']).to_owned();
                        if msg.is_empty() {
                            continue;
                        }
                        let mut s = out_sink.lock().expect("sink lock");
                        match &s.output {
                            Some(f) => f(msg),
                            None => {
                                s.pending.push_back(msg);
                                if s.pending.len() > KEEP_LINES {
                                    s.pending.pop_front();
                                }
                            }
                        }
                    }
                }
            }
        })?;
        let err_sink = sink.clone();
        let label = name.to_owned();
        std::thread::Builder::new().name(format!("ext-{name}-err")).spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(std::result::Result::ok) {
                tracing::debug!(extension = %label, "{line}");
                let mut s = err_sink.lock().expect("sink lock");
                s.stderr.push_back(line);
                if s.stderr.len() > STDERR_LINES {
                    s.stderr.pop_front();
                }
            }
        })?;
        tracing::info!(extension = name, pid = child.id(), "background program started");
        map.insert(
            name.to_owned(),
            Proc {
                child,
                stdin,
                fingerprint: fp,
                sink,
            },
        );
        Ok(true)
    }

    /// Connects the page: messages buffered while it was away come first.
    pub fn attach(&self, name: &str, output: impl Fn(String) + Send + 'static) -> Result<()> {
        let map = self.map.lock().expect("processes lock");
        let p = map
            .get(name)
            .ok_or_else(|| Error::Extension(format!("{name}: no background program running")))?;
        let mut s = p.sink.lock().expect("sink lock");
        for line in s.pending.drain(..) {
            output(line);
        }
        s.output = Some(Box::new(output));
        Ok(())
    }

    /// Sends one message (a JSON line) to the program.
    pub fn send(&self, name: &str, line: &str) -> Result<()> {
        if line.contains('\n') {
            return Err(Error::Extension("a message must be a single line".into()));
        }
        let mut map = self.map.lock().expect("processes lock");
        let p = map
            .get_mut(name)
            .ok_or_else(|| Error::Extension(format!("{name}: no background program running")))?;
        p.stdin.write_all(line.as_bytes())?;
        p.stdin.write_all(b"\n")?;
        p.stdin.flush()?;
        Ok(())
    }

    pub fn info(&self, name: &str) -> Option<ProcessInfo> {
        let mut map = self.map.lock().expect("processes lock");
        let p = map.get_mut(name)?;
        let status = p.child.try_wait().ok().flatten();
        let mut s = p.sink.lock().expect("sink lock");
        if let Some(st) = status {
            s.exit = Some(match (st.code(), std::os::unix::process::ExitStatusExt::signal(&st)) {
                (Some(c), _) => format!("exit code {c}"),
                (None, Some(sig)) => format!("signal {sig}"),
                _ => "ended".into(),
            });
        }
        Some(ProcessInfo {
            running: status.is_none(),
            pid: Some(p.child.id()),
            exit: s.exit.clone(),
            stderr: s.stderr.iter().cloned().collect(),
        })
    }

    pub fn stop(&self, name: &str) {
        if let Some(mut p) = self.map.lock().expect("processes lock").remove(name) {
            let _ = p.child.kill();
            let _ = p.child.wait();
        }
    }

    /// Stops the programs of every extension not in `keep` (removed, disabled, failed to load).
    pub fn retain(&self, keep: &[String]) {
        let names: Vec<String> = self
            .map
            .lock()
            .expect("processes lock")
            .keys()
            .filter(|n| !keep.contains(n))
            .cloned()
            .collect();
        for n in names {
            tracing::info!(extension = %n, "background program stopped");
            self.stop(&n);
        }
    }

    pub fn stop_all(&self) {
        self.retain(&[]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    fn echo_ext() -> (tempfile::TempDir, Vec<String>) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("server.sh"),
            "#!/bin/sh\necho started >&2\necho '{\"method\":\"ready\"}'\nwhile read -r line; do echo \"$line\"; done\n",
        )
        .unwrap();
        std::fs::set_permissions(dir.path().join("server.sh"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        (dir, vec!["./server.sh".into()])
    }

    fn recv(rx: &mpsc::Receiver<String>) -> String {
        rx.recv_timeout(Duration::from_secs(5)).expect("a message")
    }

    #[test]
    fn relays_lines_both_ways_and_buffers_while_detached() {
        let (dir, cmd) = echo_ext();
        let p = Processes::default();
        assert!(p.ensure("echo", dir.path(), &cmd, &[("EDITOR_EXTENSION", "echo".into())]).unwrap());
        std::thread::sleep(Duration::from_millis(300));
        let (tx, rx) = mpsc::channel();
        p.attach("echo", move |l| tx.send(l).unwrap_or(())).unwrap();
        assert_eq!(recv(&rx), "{\"method\":\"ready\"}", "the line written before attaching is replayed");
        p.send("echo", "{\"id\":1,\"method\":\"ping\"}").unwrap();
        assert_eq!(recv(&rx), "{\"id\":1,\"method\":\"ping\"}");
        assert!(p.send("echo", "two\nlines").is_err());
        let info = p.info("echo").unwrap();
        assert!(info.running);
        assert_eq!(info.stderr, ["started"]);
        p.stop_all();
        assert!(p.info("echo").is_none());
    }

    #[test]
    fn reuses_the_program_until_its_files_change() {
        let (dir, cmd) = echo_ext();
        let p = Processes::default();
        assert!(p.ensure("echo", dir.path(), &cmd, &[]).unwrap());
        let pid = p.info("echo").unwrap().pid;
        assert!(!p.ensure("echo", dir.path(), &cmd, &[]).unwrap(), "same files: keep it running");
        assert_eq!(p.info("echo").unwrap().pid, pid);
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(dir.path().join("data.json"), "{}").unwrap();
        assert!(p.ensure("echo", dir.path(), &cmd, &[]).unwrap(), "a changed file restarts it");
        assert_ne!(p.info("echo").unwrap().pid, pid);
        p.retain(&["other".into()]);
        assert!(p.info("echo").is_none(), "retain stops programs of extensions no longer loaded");
    }

    #[test]
    fn reports_a_program_that_can_not_start_or_exits() {
        let dir = tempfile::tempdir().unwrap();
        let p = Processes::default();
        assert!(p.ensure("x", dir.path(), &["./missing".into()], &[]).is_err());
        assert!(p.ensure("x", dir.path(), &[], &[]).is_err());
        p.ensure(
            "quits",
            dir.path(),
            &["/bin/sh".into(), "-c".into(), "echo oops >&2; exit 3".into()],
            &[],
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(400));
        let info = p.info("quits").unwrap();
        assert!(!info.running);
        assert_eq!(info.exit.as_deref(), Some("exit code 3"));
        assert_eq!(info.stderr, ["oops"]);
    }
}
