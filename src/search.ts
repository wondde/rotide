import { api, type SearchMatch } from "./fs";

const DEBOUNCE_MS = 150;

export interface Hit {
  path: string;
  line: number;
  col: number;
  len: number;
}

/** ⇧⌘F: search file contents under the root. Moving through results previews them right away. */
export class SearchPanel {
  private root = "";
  private matches: SearchMatch[] = [];
  private active = -1;
  private timer = 0;
  private seq = 0;
  private results: HTMLElement;
  private meta: HTMLElement;

  constructor(
    private el: HTMLElement,
    private input: HTMLInputElement,
    /** `commit` is true on Enter/click (move focus to the file), false while browsing. */
    private onPick: (hit: Hit, commit: boolean) => void,
    private onClose: () => void,
  ) {
    this.results = el.querySelector(".results")!;
    this.meta = el.querySelector(".meta")!;
    input.addEventListener("input", () => {
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => void this.run(), DEBOUNCE_MS);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") this.move(1);
      else if (e.key === "ArrowUp") this.move(-1);
      else if (e.key === "Enter") this.pick(this.active < 0 ? 0 : this.active, true);
      else if (e.key === "Escape") this.close();
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    this.results.addEventListener("mousedown", (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>(".hit");
      if (!row) return;
      e.preventDefault();
      this.pick(Number(row.dataset.i), true);
    });
  }

  get isOpen() {
    return !this.el.hidden;
  }

  open(root: string, initial = "") {
    if (!root) return;
    const rootChanged = root !== this.root;
    this.root = root;
    this.el.hidden = false;
    if (initial) this.input.value = initial;
    this.input.focus();
    this.input.select();
    if (rootChanged || initial) void this.run();
  }

  close() {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.onClose();
  }

  private async run() {
    const query = this.input.value;
    const seq = ++this.seq;
    if (!query.trim()) {
      this.matches = [];
      this.meta.textContent = "";
      this.render();
      return;
    }
    this.meta.textContent = "찾는 중…";
    const res = await api.search(this.root, query);
    if (seq !== this.seq || res.cancelled) return;
    this.matches = res.matches;
    this.active = -1;
    const files = new Set(res.matches.map((m) => m.path)).size;
    this.meta.textContent = res.matches.length
      ? `${files}개 파일에서 ${res.matches.length}${res.truncated ? "+" : ""}개`
      : "결과 없음";
    this.render();
  }

  private render() {
    const frag = document.createDocumentFragment();
    let lastPath = "";
    this.matches.forEach((m, i) => {
      if (m.path !== lastPath) {
        lastPath = m.path;
        const head = document.createElement("div");
        head.className = "file";
        const slash = m.path.lastIndexOf("/");
        const name = Object.assign(document.createElement("span"), { className: "name", textContent: m.path.slice(slash + 1) });
        const dir = Object.assign(document.createElement("span"), { className: "dir", textContent: slash > 0 ? m.path.slice(0, slash) : "" });
        head.append(name, dir);
        frag.append(head);
      }
      const row = document.createElement("div");
      row.className = "hit" + (i === this.active ? " active" : "");
      row.dataset.i = String(i);
      const ln = Object.assign(document.createElement("span"), { className: "ln", textContent: String(m.line) });
      const text = document.createElement("span");
      text.className = "text";
      const chars = [...m.text];
      const end = m.text_col + m.len;
      const mark = document.createElement("mark");
      mark.textContent = chars.slice(m.text_col, end).join("");
      text.append(chars.slice(0, m.text_col).join("").trimStart(), mark, chars.slice(end).join(""));
      row.append(ln, text);
      frag.append(row);
    });
    this.results.replaceChildren(frag);
  }

  private move(d: number) {
    if (!this.matches.length) return;
    this.active = Math.max(0, Math.min(this.matches.length - 1, this.active + d));
    this.render();
    this.results.querySelector(".hit.active")?.scrollIntoView({ block: "nearest" });
    this.pick(this.active, false);
  }

  private pick(i: number, commit: boolean) {
    const m = this.matches[i];
    if (!m) return;
    if (commit) {
      this.active = i;
      this.render();
    }
    this.onPick({ path: `${this.root}/${m.path}`, line: m.line, col: m.col, len: m.len }, commit);
  }
}
