mod git;
mod menu;
mod pty;
mod search;

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, RunEvent, State, TitleBarStyle, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

/// Text files bigger than this are not loaded into the editor.
const MAX_TEXT_BYTES: u64 = 50 * 1024 * 1024;
/// Upper bound for the quick-open file index.
const MAX_INDEX_FILES: usize = 30_000;
/// Directory names never shown in the tree.
const HIDDEN_NAMES: &[&str] = &[".git", ".DS_Store"];

#[derive(Default)]
struct AppState {
    /// Paths waiting to be picked up by a window's frontend, keyed by window label.
    pending: Mutex<HashMap<String, String>>,
    /// Windows that currently show nothing and can be reused for the next open request.
    empty: Mutex<HashSet<String>>,
    counter: AtomicU32,
}

#[derive(Serialize)]
struct Entry {
    name: String,
    path: String,
    is_dir: bool,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum FileData {
    Text { text: String, size: u64, mtime: u64 },
    Binary { size: u64, mtime: u64 },
    TooLarge { size: u64, mtime: u64 },
}

#[derive(Serialize)]
struct Resolved {
    root: String,
    file: Option<String>,
}

fn mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn path_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

#[tauri::command]
fn resolve(path: String) -> Result<Resolved, String> {
    let p = fs::canonicalize(&path).map_err(|e| format!("{path}: {e}"))?;
    if p.is_dir() {
        Ok(Resolved { root: path_str(&p), file: None })
    } else {
        let root = p.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("/"));
        Ok(Resolved { root: path_str(&root), file: Some(path_str(&p)) })
    }
}

#[tauri::command]
fn list_dir(path: String) -> Result<Vec<Entry>, String> {
    let mut out: Vec<Entry> = fs::read_dir(&path)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if HIDDEN_NAMES.contains(&name.as_str()) {
                return None;
            }
            let p = e.path();
            // Follow symlinks so linked folders are browsable.
            let is_dir = fs::metadata(&p).map(|m| m.is_dir()).unwrap_or(false);
            Some(Entry { name, path: path_str(&p), is_dir })
        })
        .collect();
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

/// Relative paths of all files under `root`, honoring .gitignore.
#[tauri::command]
async fn list_files(root: String) -> Result<Vec<String>, String> {
    let base = PathBuf::from(&root);
    let walker = ignore::WalkBuilder::new(&base)
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .parents(true)
        .require_git(false)
        .filter_entry(|e| !HIDDEN_NAMES.contains(&e.file_name().to_string_lossy().as_ref()))
        .build();
    let mut out = Vec::new();
    for entry in walker.filter_map(Result::ok) {
        if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            if let Ok(rel) = entry.path().strip_prefix(&base) {
                out.push(path_str(rel));
            }
            if out.len() >= MAX_INDEX_FILES {
                break;
            }
        }
    }
    Ok(out)
}

#[tauri::command]
async fn read_file(path: String) -> Result<FileData, String> {
    let meta = fs::metadata(&path).map_err(|e| e.to_string())?;
    let (size, mtime) = (meta.len(), mtime_ms(&meta));
    if size > MAX_TEXT_BYTES {
        return Ok(FileData::TooLarge { size, mtime });
    }
    let mut bytes = Vec::with_capacity(size as usize);
    fs::File::open(&path)
        .and_then(|mut f| f.read_to_end(&mut bytes))
        .map_err(|e| e.to_string())?;
    // A NUL byte early in the file almost always means binary content.
    if bytes.iter().take(8192).any(|&b| b == 0) {
        return Ok(FileData::Binary { size, mtime });
    }
    let text = match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    };
    Ok(FileData::Text { text, size, mtime })
}

#[tauri::command]
fn file_mtime(path: String) -> Result<u64, String> {
    fs::metadata(&path).map(|m| mtime_ms(&m)).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_file(path: String, text: String) -> Result<u64, String> {
    fs::write(&path, text).map_err(|e| e.to_string())?;
    file_mtime(path)
}

/// Called by a window's frontend once it is listening; returns the path it was opened with.
#[tauri::command]
fn take_initial_path(window: WebviewWindow, state: State<AppState>) -> Option<String> {
    state.pending.lock().unwrap().remove(window.label())
}

/// The window now shows something and must not be reused for other open requests.
#[tauri::command]
fn mark_used(window: WebviewWindow, state: State<AppState>) {
    state.empty.lock().unwrap().remove(window.label());
}

/// Esc: close this window, or just hide it if it is the last one so the next open is instant.
#[tauri::command]
fn dismiss(window: WebviewWindow, app: AppHandle) {
    if app.webview_windows().len() > 1 {
        let _ = window.destroy();
    } else {
        park(&app, &window);
    }
}

/// Hide the window, clear its contents, and make it available for reuse.
fn park(app: &AppHandle, window: &WebviewWindow) {
    let _ = window.hide();
    let _ = app.emit_to(EventTarget::webview_window(window.label()), "reset", ());
    app.state::<AppState>().empty.lock().unwrap().insert(window.label().to_string());
}

fn build_window(app: &AppHandle, label: &str) -> tauri::Result<WebviewWindow> {
    WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("rotide")
        .inner_size(1100.0, 760.0)
        .min_inner_size(420.0, 300.0)
        .title_bar_style(TitleBarStyle::Overlay)
        .hidden_title(true)
        .build()
}

/// Show `path` in an empty window if there is one, otherwise in a new window.
fn open_path(app: &AppHandle, path: String) {
    let state = app.state::<AppState>();
    let reusable = {
        let mut empty = state.empty.lock().unwrap();
        let label = empty
            .iter()
            .find(|l| app.get_webview_window(l).is_some())
            .cloned();
        if let Some(l) = &label {
            empty.remove(l);
        }
        label
    };
    let window = match reusable {
        Some(label) => app.get_webview_window(&label),
        None => {
            let n = state.counter.fetch_add(1, Ordering::Relaxed) + 1;
            build_window(app, &format!("w{n}")).ok()
        }
    };
    let Some(window) = window else { return };
    state
        .pending
        .lock()
        .unwrap()
        .insert(window.label().to_string(), path);
    // Frontends that are already listening get the event; ones still loading pick up `pending`.
    let _ = app.emit_to(EventTarget::webview_window(window.label()), "open-path", ());
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .manage(pty::Ptys::default())
        .menu(|app| menu::build(app))
        .on_menu_event(|app, event| menu::dispatch(app, event.id().as_ref()))
        .setup(|app| {
            app.state::<AppState>().empty.lock().unwrap().insert("main".into());
            // Direct binary invocation (`rotide.app/Contents/MacOS/rotide <path>`).
            if let Some(arg) = std::env::args().nth(1).filter(|a| !a.starts_with('-')) {
                open_path(app.handle(), arg);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                if app.webview_windows().len() <= 1 {
                    if let Some(w) = app.get_webview_window(window.label()) {
                        api.prevent_close();
                        park(app, &w);
                    }
                }
            } else if let WindowEvent::Destroyed = event {
                let state = window.app_handle().state::<AppState>();
                state.empty.lock().unwrap().remove(window.label());
                state.pending.lock().unwrap().remove(window.label());
                window.app_handle().state::<pty::Ptys>().kill_window(window.label());
            }
        })
        .invoke_handler(tauri::generate_handler![
            resolve,
            list_dir,
            list_files,
            read_file,
            file_mtime,
            write_file,
            take_initial_path,
            mark_used,
            dismiss,
            git::git_status,
            git::git_diff,
            search::search,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill
        ])
        .build(tauri::generate_context!())
        .expect("error while building rotide")
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            RunEvent::Opened { urls } => {
                for url in urls {
                    if let Ok(p) = url.to_file_path() {
                        open_path(app, path_str(&p));
                    }
                }
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { has_visible_windows, .. } => {
                if !has_visible_windows {
                    if let Some(w) = app.webview_windows().values().next() {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
            }
            _ => {}
        });
}
