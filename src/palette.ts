import { api } from "./fs";

const MAX_RESULTS = 60;

/** Score `query` as a subsequence of `path`; higher is better, -1 means no match. */
function score(query: string, path: string): number {
  const p = path.toLowerCase();
  const nameStart = p.lastIndexOf("/") + 1;
  let s = 0;
  let pi = 0;
  let prev = -2;
  for (const ch of query) {
    const found = p.indexOf(ch, pi);
    if (found < 0) return -1;
    if (found === prev + 1) s += 5; // consecutive run
    if (found >= nameStart) s += 3; // inside the file name
    if (found === 0 || "/_-. ".includes(p[found - 1])) s += 4; // word start
    prev = found;
    pi = found + 1;
  }
  return s - p.length * 0.05;
}

/** ⌘P quick open over all files under the current root. */
export class Palette {
  private files: string[] = [];
  private root = "";
  private results: string[] = [];
  private active = 0;
  private list: HTMLUListElement;

  constructor(
    private el: HTMLElement,
    private input: HTMLInputElement,
    private onPick: (absPath: string) => void,
    private onClose: () => void,
  ) {
    this.list = el.querySelector("ul")!;
    input.addEventListener("input", () => this.update());
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) this.move(1);
      else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) this.move(-1);
      else if (e.key === "Enter") this.pick(this.active);
      else if (e.key === "Escape") this.close();
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    this.list.addEventListener("mousedown", (e) => {
      const li = (e.target as HTMLElement).closest("li");
      if (li) {
        e.preventDefault();
        this.pick(Number(li.dataset.i));
      }
    });
    input.addEventListener("blur", () => this.close());
  }

  get isOpen() {
    return !this.el.hidden;
  }

  open(root: string) {
    if (!root) return;
    if (root !== this.root) {
      this.root = root;
      this.files = [];
    }
    this.el.hidden = false;
    this.input.value = "";
    this.input.focus();
    this.update();
    // Always re-index in the background so new files show up; show the cached list meanwhile.
    api.listFiles(root).then((files) => {
      if (this.root !== root) return;
      this.files = files;
      if (this.isOpen) this.update();
    });
  }

  close() {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.onClose();
  }

  private update() {
    const q = this.input.value.trim().toLowerCase().replace(/\s+/g, "");
    if (!q) {
      this.results = this.files.slice(0, MAX_RESULTS);
    } else {
      this.results = this.files
        .map((f) => [f, score(q, f)] as const)
        .filter(([, s]) => s >= 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_RESULTS)
        .map(([f]) => f);
    }
    this.active = 0;
    this.render();
  }

  private render() {
    const frag = document.createDocumentFragment();
    this.results.forEach((rel, i) => {
      const li = document.createElement("li");
      li.dataset.i = String(i);
      if (i === this.active) li.className = "active";
      const slash = rel.lastIndexOf("/");
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = rel.slice(slash + 1);
      const dir = document.createElement("span");
      dir.className = "dir";
      dir.textContent = slash > 0 ? rel.slice(0, slash) : "";
      li.append(name, dir);
      frag.append(li);
    });
    if (!this.results.length) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = this.files.length ? "일치하는 파일이 없어요" : "파일 목록을 읽는 중…";
      frag.append(li);
    }
    this.list.replaceChildren(frag);
  }

  private move(d: number) {
    if (!this.results.length) return;
    this.active = (this.active + d + this.results.length) % this.results.length;
    this.render();
    this.list.children[this.active]?.scrollIntoView({ block: "nearest" });
  }

  private pick(i: number) {
    const rel = this.results[i];
    if (rel === undefined) return;
    this.close();
    this.onPick(`${this.root}/${rel}`);
  }
}
