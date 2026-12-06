//! Read-only git queries via the `git` CLI: working tree status and per-file line changes.

use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

fn git(dir: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git").arg("-C").arg(dir).args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

#[derive(Serialize, Default)]
pub struct Status {
    /// Repository top level, if `root` is inside a git work tree.
    repo: Option<String>,
    /// Absolute path → "modified" | "added" | "untracked" | "deleted" | "renamed" | "conflict".
    files: HashMap<String, &'static str>,
}

fn classify(xy: &str) -> &'static str {
    match xy {
        "??" => "untracked",
        "DD" | "AU" | "UD" | "UA" | "DU" | "AA" | "UU" => "conflict",
        _ if xy.contains('R') => "renamed",
        _ if xy.contains('A') => "added",
        _ if xy.contains('D') => "deleted",
        _ => "modified",
    }
}

#[tauri::command]
pub async fn git_status(root: String) -> Status {
    let root = Path::new(&root);
    let Some(top) = git(root, &["rev-parse", "--show-toplevel"]) else {
        return Status::default();
    };
    let top = top.trim().to_string();
    let mut files = HashMap::new();
    if let Some(out) = git(Path::new(&top), &["status", "--porcelain=v1", "-z", "--untracked-files=all"]) {
        let mut entries = out.split('\0');
        while let Some(entry) = entries.next() {
            if entry.len() < 4 {
                continue;
            }
            let (xy, path) = (&entry[..2], &entry[3..]);
            if xy.contains('R') || xy.contains('C') {
                entries.next(); // the rename source follows as its own entry
            }
            files.insert(format!("{top}/{path}"), classify(xy));
        }
    }
    Status { repo: Some(top), files }
}

#[derive(Serialize)]
pub struct Hunk {
    /// 1-based line range in the working copy, inclusive.
    start: u32,
    end: u32,
    kind: &'static str,
}

/// Parse "-a,b" or "+c,d" from a hunk header into (start, count).
fn range(s: &str) -> Option<(u32, u32)> {
    let s = &s[1..];
    Some(match s.split_once(',') {
        Some((a, b)) => (a.parse().ok()?, b.parse().ok()?),
        None => (s.parse().ok()?, 1),
    })
}

/// Lines of `path` that differ from HEAD.
#[tauri::command]
pub async fn git_diff(path: String) -> Vec<Hunk> {
    let p = Path::new(&path);
    let (Some(dir), Some(name)) = (p.parent(), p.file_name()) else {
        return vec![];
    };
    let name = name.to_string_lossy();
    let Some(out) = git(dir, &["diff", "--no-color", "--no-ext-diff", "-U0", "HEAD", "--", &name]) else {
        return vec![];
    };
    out.lines()
        .filter_map(|line| {
            let header = line.strip_prefix("@@ ")?;
            let mut parts = header.split(' ');
            let (_, old_count) = range(parts.next()?)?;
            let (new_start, new_count) = range(parts.next()?)?;
            Some(if new_count == 0 {
                // Deletion: mark the line the removed block used to sit below.
                let at = new_start.max(1);
                Hunk { start: at, end: at, kind: "deleted" }
            } else {
                Hunk {
                    start: new_start,
                    end: new_start + new_count - 1,
                    kind: if old_count == 0 { "added" } else { "modified" },
                }
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn run(dir: &Path, args: &[&str]) {
        assert!(Command::new("git").arg("-C").arg(dir).args(args).status().unwrap().success());
    }

    #[test]
    fn status_and_diff_on_a_real_repo() {
        let dir = std::env::temp_dir().join(format!("rotide-git-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let dir = fs::canonicalize(&dir).unwrap();
        run(&dir, &["init", "-q"]);
        run(&dir, &["config", "user.email", "t@t"]);
        run(&dir, &["config", "user.name", "t"]);
        fs::write(dir.join("a.txt"), "1\n2\n3\n4\n5\n").unwrap();
        fs::write(dir.join("gone.txt"), "x\n").unwrap();
        run(&dir, &["add", "."]);
        run(&dir, &["commit", "-qm", "init"]);

        // line 2 modified, old line 4 deleted (marked at 3), "six" added as line 5
        fs::write(dir.join("a.txt"), "1\ntwo\n3\n5\nsix\n").unwrap();
        fs::write(dir.join("new.txt"), "n\n").unwrap();
        fs::remove_file(dir.join("gone.txt")).unwrap();

        let rt = tauri::async_runtime::block_on(git_status(dir.to_string_lossy().into()));
        let d = dir.to_string_lossy();
        assert_eq!(rt.files.get(&format!("{d}/a.txt")), Some(&"modified"));
        assert_eq!(rt.files.get(&format!("{d}/new.txt")), Some(&"untracked"));
        assert_eq!(rt.files.get(&format!("{d}/gone.txt")), Some(&"deleted"));

        let hunks = tauri::async_runtime::block_on(git_diff(format!("{d}/a.txt")));
        let got: Vec<_> = hunks.iter().map(|h| (h.start, h.end, h.kind)).collect();
        assert_eq!(got, vec![(2, 2, "modified"), (3, 3, "deleted"), (5, 5, "added")]);

        // Not a repo: empty, no panic.
        let none = tauri::async_runtime::block_on(git_status("/".into()));
        assert!(none.repo.is_none());
        fs::remove_dir_all(&dir).unwrap();
    }
}
