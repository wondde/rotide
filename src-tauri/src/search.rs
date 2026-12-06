//! Folder-wide text search that honors .gitignore, like a tiny ripgrep.

use serde::Serialize;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_MATCHES: usize = 2_000;
const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
const PREVIEW_CHARS: usize = 200;

/// Bumped on every search so a newer query cancels older ones still walking the tree.
static GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize)]
pub struct Match {
    /// Path relative to the search root.
    path: String,
    /// 1-based line number.
    line: u32,
    /// Character offset of the match within the full line, and its length in characters.
    col: u32,
    len: u32,
    /// Character offset of the match within `text` (which may be cut from a long line).
    text_col: u32,
    /// The matching line, trimmed around the match if very long.
    text: String,
}

#[derive(Serialize)]
pub struct Results {
    matches: Vec<Match>,
    truncated: bool,
    cancelled: bool,
}

#[tauri::command]
pub async fn search(root: String, query: String) -> Results {
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let mut results = Results { matches: vec![], truncated: false, cancelled: false };
    if query.is_empty() {
        return results;
    }
    // Smart case: case-insensitive unless the query has an uppercase letter.
    let fold = !query.chars().any(char::is_uppercase);
    let needle = if fold { query.to_lowercase() } else { query.clone() };
    let base = Path::new(&root);

    let walker = ignore::WalkBuilder::new(base)
        .hidden(false)
        .require_git(false)
        .filter_entry(|e| e.file_name() != ".git")
        .build();

    for entry in walker.filter_map(Result::ok) {
        if GENERATION.load(Ordering::SeqCst) != generation {
            results.cancelled = true;
            return results;
        }
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        if entry.metadata().map(|m| m.len() > MAX_FILE_BYTES).unwrap_or(true) {
            continue;
        }
        let Ok(bytes) = fs::read(entry.path()) else { continue };
        if bytes.iter().take(8192).any(|&b| b == 0) {
            continue; // binary
        }
        let text = String::from_utf8_lossy(&bytes);
        let rel = entry.path().strip_prefix(base).unwrap_or(entry.path()).to_string_lossy().into_owned();

        for (i, line) in text.lines().enumerate() {
            let hay = if fold { line.to_lowercase() } else { line.to_string() };
            let Some(byte_at) = hay.find(&needle) else { continue };
            // Lowercasing can change byte lengths, so count characters on the folded line.
            let col = hay[..byte_at].chars().count();
            let len = needle.chars().count();
            let chars: Vec<char> = line.chars().collect();
            let start = col.saturating_sub(PREVIEW_CHARS / 3).min(chars.len());
            let end = (start + PREVIEW_CHARS).min(chars.len());
            results.matches.push(Match {
                path: rel.clone(),
                line: i as u32 + 1,
                col: col as u32,
                len: len as u32,
                text_col: (col - start) as u32,
                text: chars[start..end].iter().collect(),
            });
            if results.matches.len() >= MAX_MATCHES {
                results.truncated = true;
                return results;
            }
        }
    }
    results
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_matches_with_smart_case_and_skips_binaries() {
        let dir = std::env::temp_dir().join(format!("rotide-search-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.rs"), "fn main() {}\nlet Main = 1;\n").unwrap();
        fs::write(dir.join("b.bin"), b"main\0\0").unwrap();
        fs::write(dir.join("한글.md"), "가나다 main 라마\n").unwrap();
        let root = dir.to_string_lossy().into_owned();

        let r = tauri::async_runtime::block_on(search(root.clone(), "main".into()));
        let mut hits: Vec<_> = r.matches.iter().map(|m| (m.path.clone(), m.line, m.col)).collect();
        hits.sort();
        assert_eq!(
            hits,
            vec![("a.rs".into(), 1, 3), ("a.rs".into(), 2, 4), ("한글.md".into(), 1, 4)]
        );

        let r = tauri::async_runtime::block_on(search(root, "Main".into()));
        assert_eq!(r.matches.len(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }
}
