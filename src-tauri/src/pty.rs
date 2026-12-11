//! Shell sessions for the built-in terminal panel, one pseudo-terminal per panel.

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{State, WebviewWindow};

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
    /// Label of the window that owns this shell, so closing the window can end it.
    window: String,
}

#[derive(Default)]
pub struct Ptys {
    sessions: Mutex<HashMap<u32, Session>>,
    next: AtomicU32,
}

impl Ptys {
    /// End every shell that belongs to `window`.
    pub fn kill_window(&self, window: &str) {
        let mut sessions = self.sessions.lock().unwrap();
        let ids: Vec<u32> = sessions.iter().filter(|(_, s)| s.window == window).map(|(id, _)| *id).collect();
        for id in ids {
            if let Some(mut s) = sessions.remove(&id) {
                let _ = s.child.kill();
                let _ = s.child.try_wait(); // reap
            }
        }
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 }
}

/// Start the user's login shell in `cwd`, streaming output to `on_data` from a reader thread.
/// `on_exit` runs once when the shell's output ends.
fn spawn_shell(
    cwd: &str,
    cols: u16,
    rows: u16,
    on_data: impl Fn(Vec<u8>) -> bool + Send + 'static,
    on_exit: impl FnOnce() + Send + 'static,
) -> Result<(Box<dyn MasterPty + Send>, Box<dyn Write + Send>, Box<dyn Child + Send + Sync>), String> {
    let pair = native_pty_system().openpty(size(cols, rows)).map_err(|e| e.to_string())?;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut cmd = CommandBuilder::new(&shell);
    // A login shell reads ~/.zprofile, so PATH matches a normal terminal even when the
    // app was started from Finder with launchd's minimal environment.
    cmd.arg("-l");
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".into());
    cmd.cwd(if cwd.is_empty() { home.as_str() } else { cwd });
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "rotide");
    if std::env::var("LANG").is_err() {
        cmd.env("LANG", "en_US.UTF-8");
    }

    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if !on_data(buf[..n].to_vec()) {
                        break;
                    }
                }
            }
        }
        on_exit();
    });
    Ok((pair.master, writer, child))
}

/// Start a shell for this window. Output streams through `on_data` as raw bytes;
/// `on_exit` fires once when the shell ends.
#[tauri::command]
pub fn pty_spawn(
    window: WebviewWindow,
    ptys: State<Ptys>,
    cwd: String,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
    on_exit: Channel<()>,
) -> Result<u32, String> {
    let (master, writer, child) = spawn_shell(
        &cwd,
        cols,
        rows,
        move |bytes| on_data.send(InvokeResponseBody::Raw(bytes)).is_ok(),
        move || {
            let _ = on_exit.send(());
        },
    )?;
    let id = ptys.next.fetch_add(1, Ordering::Relaxed) + 1;
    ptys.sessions
        .lock()
        .unwrap()
        .insert(id, Session { master, writer, child, window: window.label().to_string() });
    Ok(id)
}

#[tauri::command]
pub fn pty_write(ptys: State<Ptys>, id: u32, data: String) -> Result<(), String> {
    let mut sessions = ptys.sessions.lock().unwrap();
    let s = sessions.get_mut(&id).ok_or("no such terminal")?;
    s.writer.write_all(data.as_bytes()).and_then(|_| s.writer.flush()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_resize(ptys: State<Ptys>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let sessions = ptys.sessions.lock().unwrap();
    let s = sessions.get(&id).ok_or("no such terminal")?;
    s.master.resize(size(cols, rows)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_kill(ptys: State<Ptys>, id: u32) {
    if let Some(mut s) = ptys.sessions.lock().unwrap().remove(&id) {
        let _ = s.child.kill();
        let _ = s.child.try_wait(); // reap
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{mpsc, Arc};
    use std::time::Duration;

    #[test]
    fn login_shell_runs_in_cwd_and_exits() {
        let out = Arc::new(Mutex::new(Vec::new()));
        let (done_tx, done_rx) = mpsc::channel();
        let sink = out.clone();
        let (_master, mut writer, _child) = spawn_shell(
            "/tmp",
            80,
            24,
            move |b| {
                sink.lock().unwrap().extend(b);
                true
            },
            move || done_tx.send(()).unwrap(),
        )
        .unwrap();
        writer.write_all(b"echo \"cwd=$(pwd) term=$TERM\"; exit\n").unwrap();
        done_rx.recv_timeout(Duration::from_secs(15)).expect("shell did not exit");
        let text = String::from_utf8_lossy(&out.lock().unwrap()).into_owned();
        assert!(text.contains("cwd=/private/tmp term=xterm-256color") || text.contains("cwd=/tmp term=xterm-256color"), "{text}");
    }
}
