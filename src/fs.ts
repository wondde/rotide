import { invoke } from "@tauri-apps/api/core";

export interface Entry {
  name: string;
  path: string;
  is_dir: boolean;
}

export type FileData =
  | { kind: "text"; text: string; size: number; mtime: number }
  | { kind: "binary"; size: number; mtime: number }
  | { kind: "too_large"; size: number; mtime: number };

export type GitState = "modified" | "added" | "untracked" | "deleted" | "renamed" | "conflict";
export interface GitStatus {
  repo: string | null;
  files: Record<string, GitState>;
}
export interface Hunk {
  start: number;
  end: number;
  kind: "added" | "modified" | "deleted";
}
export interface SearchMatch {
  path: string;
  line: number;
  col: number;
  len: number;
  text_col: number;
  text: string;
}
export interface SearchResults {
  matches: SearchMatch[];
  truncated: boolean;
  cancelled: boolean;
}

export const api = {
  resolve: (path: string) => invoke<{ root: string; file: string | null }>("resolve", { path }),
  listDir: (path: string) => invoke<Entry[]>("list_dir", { path }),
  listFiles: (root: string) => invoke<string[]>("list_files", { root }),
  readFile: (path: string) => invoke<FileData>("read_file", { path }),
  mtime: (path: string) => invoke<number>("file_mtime", { path }),
  writeFile: (path: string, text: string) => invoke<number>("write_file", { path, text }),
  takeInitialPath: () => invoke<string | null>("take_initial_path"),
  markUsed: () => invoke<void>("mark_used"),
  dismiss: () => invoke<void>("dismiss"),
  gitStatus: (root: string) => invoke<GitStatus>("git_status", { root }),
  gitDiff: (path: string) => invoke<Hunk[]>("git_diff", { path }),
  search: (root: string, query: string) => invoke<SearchResults>("search", { root, query }),
};

export const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
export const dirname = (p: string) => p.slice(0, Math.max(p.lastIndexOf("/"), 1));
export const extname = (p: string) => {
  const b = basename(p);
  const i = b.lastIndexOf(".");
  return i > 0 ? b.slice(i + 1).toLowerCase() : "";
};

/** Join a relative path onto a directory, resolving `.` and `..`. */
export function joinPath(dir: string, rel: string): string {
  const parts = (rel.startsWith("/") ? rel : `${dir}/${rel}`).split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return "/" + out.join("/");
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}
