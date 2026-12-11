import { api, dirname, type Entry, type GitState } from "./fs";

interface Row {
  entry: Entry;
  depth: number;
}

/** Lazily loaded file tree. Selecting a file calls `onOpen` right away, like Quick Look. */
export class Tree {
  root = "";
  selected = "";
  private children = new Map<string, Entry[]>();
  private expanded = new Set<string>();
  private rows: Row[] = [];
  private git: Record<string, GitState> = {};
  /** Folders that contain at least one changed file. */
  private gitDirs = new Set<string>();

  constructor(
    private el: HTMLElement,
    private focusEl: HTMLElement,
    private onOpen: (path: string) => void,
    /** Double-click: open the file in a pinned tab. */
    private onPin: (path: string) => void,
  ) {
    el.addEventListener("click", (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>(".row");
      if (!row) return;
      const { entry } = this.rows[Number(row.dataset.i)];
      this.focusEl.focus();
      if (entry.is_dir) this.toggle(entry.path);
      else this.choose(entry.path);
    });
    el.addEventListener("dblclick", (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>(".row");
      const entry = row && this.rows[Number(row.dataset.i)]?.entry;
      if (entry && !entry.is_dir) this.onPin(entry.path);
    });
    focusEl.addEventListener("keydown", (e) => this.onKey(e));
  }

  async setRoot(root: string) {
    this.root = root;
    this.children.clear();
    this.expanded = new Set([root]);
    this.selected = "";
    this.git = {};
    this.gitDirs.clear();
    await this.load(root);
    this.render();
  }

  /** Color files by git status. Re-renders only when something changed. */
  setGit(files: Record<string, GitState>) {
    const same =
      Object.keys(files).length === Object.keys(this.git).length &&
      Object.entries(files).every(([k, v]) => this.git[k] === v);
    if (same) return;
    this.git = files;
    this.gitDirs.clear();
    for (const path of Object.keys(files)) {
      for (let d = dirname(path); d.length > 1 && !this.gitDirs.has(d); d = dirname(d)) this.gitDirs.add(d);
    }
    this.render();
  }

  clear() {
    this.root = "";
    this.children.clear();
    this.rows = [];
    this.el.replaceChildren();
  }

  /** Re-read every loaded folder, keeping expansion state. */
  async refresh() {
    if (!this.root) return;
    const dirs = [...this.children.keys()];
    await Promise.all(dirs.map((d) => this.load(d).catch(() => this.children.delete(d))));
    this.render();
  }

  /** Expand all ancestors of `path`, select it, and scroll it into view. */
  async reveal(path: string) {
    if (!path.startsWith(this.root + "/")) return;
    const chain: string[] = [];
    for (let d = dirname(path); d.length >= this.root.length && d !== this.root; d = dirname(d)) chain.unshift(d);
    for (const d of chain) {
      this.expanded.add(d);
      if (!this.children.has(d)) await this.load(d);
    }
    this.selected = path;
    this.render();
    this.el.querySelector(".row.selected")?.scrollIntoView({ block: "nearest" });
  }

  private async load(dir: string) {
    this.children.set(dir, await api.listDir(dir));
  }

  private async toggle(dir: string, open = !this.expanded.has(dir)) {
    this.selected = dir;
    if (open) {
      this.expanded.add(dir);
      if (!this.children.has(dir)) await this.load(dir).catch(() => this.children.set(dir, []));
    } else {
      this.expanded.delete(dir);
    }
    this.render();
  }

  private choose(path: string) {
    this.selected = path;
    this.render();
    this.onOpen(path);
  }

  private render() {
    this.rows = [];
    const walk = (dir: string, depth: number) => {
      for (const entry of this.children.get(dir) ?? []) {
        this.rows.push({ entry, depth });
        if (entry.is_dir && this.expanded.has(entry.path)) walk(entry.path, depth + 1);
      }
    };
    walk(this.root, 0);

    const frag = document.createDocumentFragment();
    this.rows.forEach(({ entry, depth }, i) => {
      const row = document.createElement("div");
      row.className = "row" + (entry.is_dir ? " dir" : "") + (entry.path === this.selected ? " selected" : "");
      if (entry.name.startsWith(".")) row.classList.add("dot");
      row.dataset.i = String(i);
      row.style.paddingLeft = `${10 + depth * 14}px`;
      const twisty = document.createElement("span");
      twisty.className = "twisty";
      twisty.textContent = entry.is_dir ? (this.expanded.has(entry.path) ? "▾" : "▸") : "";
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = entry.name;
      row.append(twisty, name);
      const git = this.git[entry.path];
      if (git) {
        row.classList.add(`git-${git}`);
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = { modified: "M", added: "A", untracked: "U", deleted: "D", renamed: "R", conflict: "!" }[git];
        row.append(badge);
      } else if (entry.is_dir && this.gitDirs.has(entry.path)) {
        row.classList.add("git-dir");
      }
      frag.append(row);
    });
    this.el.replaceChildren(frag);
  }

  private onKey(e: KeyboardEvent) {
    // Ignore keys typed into inputs inside the sidebar (the search box).
    if (e.target !== this.focusEl || e.metaKey || e.ctrlKey || e.altKey) return;
    const i = this.rows.findIndex((r) => r.entry.path === this.selected);
    const cur = this.rows[i]?.entry;
    const go = (j: number) => {
      const row = this.rows[Math.max(0, Math.min(this.rows.length - 1, j))];
      if (!row) return;
      if (row.entry.is_dir) {
        this.selected = row.entry.path;
        this.render();
      } else this.choose(row.entry.path);
      this.el.querySelector(".row.selected")?.scrollIntoView({ block: "nearest" });
    };
    switch (e.key) {
      case "ArrowDown":
        go(i + 1);
        break;
      case "ArrowUp":
        go(i < 0 ? 0 : i - 1);
        break;
      case "ArrowRight":
        if (cur?.is_dir) {
          if (!this.expanded.has(cur.path)) this.toggle(cur.path, true);
          else go(i + 1);
        }
        break;
      case "ArrowLeft":
        if (cur?.is_dir && this.expanded.has(cur.path)) this.toggle(cur.path, false);
        else if (cur && dirname(cur.path) !== this.root) {
          this.selected = dirname(cur.path);
          this.render();
          this.el.querySelector(".row.selected")?.scrollIntoView({ block: "nearest" });
        }
        break;
      case "Enter":
        if (cur?.is_dir) this.toggle(cur.path);
        break;
      default:
        return;
    }
    e.preventDefault();
  }
}
