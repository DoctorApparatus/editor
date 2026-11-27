//! Terminal sessions: one pseudo-terminal per tab (portable-pty).
//!
//! Sessions belong to this process, not to the page: when the UI reloads (an extension changed,
//! or a dev-mode edit), the shells keep running and the new page re-attaches. Each session keeps
//! the last `SCROLLBACK_BYTES` of output so the re-attached terminal shows what was on screen.
//!
//! Output goes to the attached page as raw bytes over a Tauri channel (no JSON or base64 on the
//! hot path). Input, resize and kill are commands. A session ends when its program exits.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use typed_builder::TypedBuilder;

use crate::error::{Error, Result};

/// Output kept per session for re-attaching (about 10k lines of typical shell output).
pub const SCROLLBACK_BYTES: usize = 1024 * 1024;

type OutputFn = Box<dyn Fn(&[u8]) + Send>;
type ExitFn = Box<dyn FnOnce(Exit) + Send>;

/// Where a session's output goes: the attached page (if any) plus the replay buffer.
#[derive(Default)]
struct Sink {
    buffer: VecDeque<u8>,
    output: Option<OutputFn>,
    exit: Option<ExitFn>,
}

impl Sink {
    fn push(&mut self, bytes: &[u8]) {
        self.buffer.extend(bytes);
        let over = self.buffer.len().saturating_sub(SCROLLBACK_BYTES);
        if over > 0 {
            self.buffer.drain(..over);
        }
        if let Some(out) = &self.output {
            out(bytes);
        }
    }
}

struct Session {
    info: SessionInfo,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn portable_pty::ChildKiller + Send + Sync>,
    sink: Arc<Mutex<Sink>>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub id: u32,
    pub program: String,
    pub cwd: PathBuf,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Default, Clone)]
pub struct Sessions {
    next: Arc<AtomicU32>,
    map: Arc<Mutex<HashMap<u32, Session>>>,
}

#[derive(Debug, Clone, TypedBuilder)]
pub struct SpawnOptions {
    pub program: String,
    #[builder(default)]
    pub args: Vec<String>,
    pub cwd: PathBuf,
    #[builder(default = 80)]
    pub cols: u16,
    #[builder(default = 24)]
    pub rows: u16,
    #[builder(default)]
    pub env: Vec<(String, String)>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Exit {
    pub id: u32,
    pub code: u32,
    pub signal: Option<String>,
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.max(2),
        rows: rows.max(1),
        pixel_width: 0,
        pixel_height: 0,
    }
}

impl Sessions {
    /// Starts `options.program` with no page attached yet; call `attach` to receive output.
    pub fn spawn(&self, options: SpawnOptions) -> Result<SessionInfo> {
        let pty = native_pty_system()
            .openpty(size(options.cols, options.rows))
            .map_err(|e| Error::Pty(e.to_string()))?;
        let mut cmd = CommandBuilder::new(&options.program);
        cmd.args(&options.args);
        cmd.cwd(&options.cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", crate::paths::APP);
        cmd.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
        for (k, v) in &options.env {
            cmd.env(k, v);
        }
        let mut child = pty
            .slave
            .spawn_command(cmd)
            .map_err(|e| Error::Pty(format!("{}: {e}", options.program)))?;
        drop(pty.slave);
        let mut reader = pty.master.try_clone_reader().map_err(|e| Error::Pty(e.to_string()))?;
        let writer = pty.master.take_writer().map_err(|e| Error::Pty(e.to_string()))?;
        let killer = child.clone_killer();
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let info = SessionInfo {
            id,
            program: options.program.clone(),
            cwd: options.cwd.clone(),
            cols: options.cols,
            rows: options.rows,
        };
        let sink = Arc::new(Mutex::new(Sink::default()));
        self.map.lock().expect("sessions lock").insert(
            id,
            Session {
                info: info.clone(),
                master: pty.master,
                writer,
                killer,
                sink: sink.clone(),
            },
        );

        let read_sink = sink.clone();
        let reader_thread = std::thread::Builder::new().name(format!("pty-{id}-read")).spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => read_sink.lock().expect("sink lock").push(&buf[..n]),
                }
            }
        })?;
        let map = self.map.clone();
        std::thread::Builder::new().name(format!("pty-{id}-wait")).spawn(move || {
            let status = child.wait();
            // Drain what the program wrote last before reporting the exit.
            let _ = reader_thread.join();
            map.lock().expect("sessions lock").remove(&id);
            let (code, signal) = match status {
                Ok(s) => (s.exit_code(), s.signal().map(str::to_owned)),
                Err(_) => (1, None),
            };
            // With no page attached (mid-reload) nobody hears it; the page then finds the session gone.
            if let Some(report) = sink.lock().expect("sink lock").exit.take() {
                report(Exit { id, code, signal });
            }
        })?;
        Ok(info)
    }

    /// Connects a page to a session: replays the kept output, then streams live. A previous page's
    /// sink is replaced (it is gone after a reload). Fails with NoSession if it already ended.
    pub fn attach(
        &self,
        id: u32,
        output: impl Fn(&[u8]) + Send + 'static,
        exit: impl FnOnce(Exit) + Send + 'static,
    ) -> Result<SessionInfo> {
        let (info, sink) = {
            let map = self.map.lock().expect("sessions lock");
            let s = map.get(&id).ok_or(Error::NoSession(id))?;
            (s.info.clone(), s.sink.clone())
        };
        let mut sink = sink.lock().expect("sink lock");
        let (a, b) = sink.buffer.as_slices();
        let replay = [a, b].concat();
        if !replay.is_empty() {
            output(&replay);
        }
        sink.output = Some(Box::new(output));
        sink.exit = Some(Box::new(exit));
        Ok(info)
    }

    /// The last `max` bytes a session wrote (from the replay buffer).
    pub fn tail(&self, id: u32, max: usize) -> Result<Vec<u8>> {
        let sink = self
            .map
            .lock()
            .expect("sessions lock")
            .get(&id)
            .ok_or(Error::NoSession(id))?
            .sink
            .clone();
        let sink = sink.lock().expect("sink lock");
        let skip = sink.buffer.len().saturating_sub(max);
        Ok(sink.buffer.iter().skip(skip).copied().collect())
    }

    /// Running sessions, oldest first.
    pub fn list(&self) -> Vec<SessionInfo> {
        let mut v: Vec<_> = self.map.lock().expect("sessions lock").values().map(|s| s.info.clone()).collect();
        v.sort_by_key(|s| s.id);
        v
    }

    fn with<T>(&self, id: u32, f: impl FnOnce(&mut Session) -> Result<T>) -> Result<T> {
        let mut map = self.map.lock().expect("sessions lock");
        f(map.get_mut(&id).ok_or(Error::NoSession(id))?)
    }

    pub fn write(&self, id: u32, data: &[u8]) -> Result<()> {
        self.with(id, |s| {
            s.writer.write_all(data)?;
            Ok(s.writer.flush()?)
        })
    }

    pub fn resize(&self, id: u32, cols: u16, rows: u16) -> Result<()> {
        self.with(id, |s| {
            s.info.cols = cols;
            s.info.rows = rows;
            s.master.resize(size(cols, rows)).map_err(|e| Error::Pty(e.to_string()))
        })
    }

    pub fn kill(&self, id: u32) -> Result<()> {
        self.with(id, |s| s.killer.kill().map_err(Error::Io))
    }

    pub fn kill_all(&self) {
        for s in self.map.lock().expect("sessions lock").values_mut() {
            let _ = s.killer.kill();
        }
    }
}

/// Glue for the commands: output and exit over Tauri channels.
pub fn attach_channels(sessions: &Sessions, id: u32, output: Channel<InvokeResponseBody>, exit: Channel<Exit>) -> Result<SessionInfo> {
    sessions.attach(
        id,
        move |bytes| {
            let _ = output.send(InvokeResponseBody::Raw(bytes.to_vec()));
        },
        move |e| {
            let _ = exit.send(e);
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    fn sh(script: &str) -> SpawnOptions {
        SpawnOptions::builder()
            .program("/bin/sh".into())
            .args(vec!["-c".into(), script.into()])
            .cwd(std::env::temp_dir())
            .build()
    }

    fn collect(rx: &mpsc::Receiver<Vec<u8>>) -> String {
        String::from_utf8_lossy(&rx.try_iter().flatten().collect::<Vec<u8>>()).into_owned()
    }

    #[test]
    fn runs_a_program_and_reports_output_and_exit() {
        let sessions = Sessions::default();
        let info = sessions
            .spawn(sh("printf \"$TERM:$TERM_PROGRAM:\"; read x; echo got-$x; exit 3"))
            .unwrap();
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let (etx, erx) = mpsc::channel();
        sessions
            .attach(info.id, move |b| tx.send(b.to_vec()).unwrap_or(()), move |e| etx.send(e).unwrap())
            .unwrap();
        sessions.resize(info.id, 100, 30).unwrap();
        sessions.write(info.id, b"hello\r").unwrap();
        let exit = erx.recv_timeout(Duration::from_secs(10)).expect("exit");
        let out = collect(&rx);
        assert_eq!(exit.code, 3);
        assert!(out.contains("xterm-256color:editor:"), "{out:?}");
        assert!(out.contains("got-hello"), "{out:?}");
        assert!(sessions.list().is_empty());
        assert!(matches!(sessions.write(info.id, b"x"), Err(Error::NoSession(_))));
    }

    #[test]
    fn a_second_attach_replays_the_output_and_takes_over() {
        let sessions = Sessions::default();
        let info = sessions.spawn(sh("echo first; read x; echo after-$x; read y")).unwrap();
        // The first page attaches, sees "first", then goes away (reload).
        let (tx1, rx1) = mpsc::channel::<Vec<u8>>();
        sessions
            .attach(info.id, move |b| tx1.send(b.to_vec()).unwrap_or(()), |_| {})
            .unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert!(collect(&rx1).contains("first"));
        assert_eq!(sessions.list(), vec![info.clone()]);
        // The new page gets the history, then live output; the old sink gets nothing more.
        let (tx2, rx2) = mpsc::channel::<Vec<u8>>();
        sessions
            .attach(info.id, move |b| tx2.send(b.to_vec()).unwrap_or(()), |_| {})
            .unwrap();
        assert!(collect(&rx2).contains("first"), "history replayed");
        sessions.write(info.id, b"two\r").unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert!(collect(&rx2).contains("after-two"));
        assert!(!collect(&rx1).contains("after-two"), "the old page no longer receives output");
        sessions.kill(info.id).unwrap();
    }

    #[test]
    fn exit_while_detached_is_reported_on_attach() {
        let sessions = Sessions::default();
        let info = sessions.spawn(sh("echo bye; exit 5")).unwrap();
        std::thread::sleep(Duration::from_millis(500));
        // The page treats NoSession as "ended" and drops the tab.
        assert!(matches!(sessions.attach(info.id, |_| {}, |_| {}), Err(Error::NoSession(_))));
    }

    #[test]
    fn tail_returns_recent_output() {
        let sessions = Sessions::default();
        let info = sessions.spawn(sh("echo one; echo two; sleep 5")).unwrap();
        std::thread::sleep(Duration::from_millis(400));
        let all = String::from_utf8(sessions.tail(info.id, 1 << 20).unwrap()).unwrap();
        assert!(all.contains("one") && all.contains("two"), "{all:?}");
        assert_eq!(sessions.tail(info.id, 4).unwrap().len(), 4);
        assert!(sessions.tail(999, 10).is_err());
        sessions.kill(info.id).unwrap();
    }

    #[test]
    fn the_buffer_keeps_only_the_tail() {
        let mut sink = Sink::default();
        sink.push(&vec![b'a'; SCROLLBACK_BYTES]);
        sink.push(b"tail");
        assert_eq!(sink.buffer.len(), SCROLLBACK_BYTES);
        assert!(sink.buffer.iter().rev().take(4).eq(b"liat".iter()));
    }

    #[test]
    fn kill_ends_the_session() {
        let sessions = Sessions::default();
        let info = sessions.spawn(sh("sleep 30")).unwrap();
        let (etx, erx) = mpsc::channel();
        sessions.attach(info.id, |_| {}, move |e| etx.send(e).unwrap()).unwrap();
        sessions.kill(info.id).unwrap();
        assert_eq!(erx.recv_timeout(Duration::from_secs(10)).expect("exit after kill").id, info.id);
    }
}
