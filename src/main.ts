import { convertFileSrc } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { ask, open as openDialog } from "@tauri-apps/plugin-dialog";
import { openPath, openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { createEditor } from "./editor";
import { api, basename, dirname, formatSize, type GitState } from "./fs";
import { isMarkdown, languageFor, mediaKind } from "./lang";
import { renderMarkdown } from "./markdown";
import { Palette } from "./palette";
import { SearchPanel, type Hit } from "./search";
import { TerminalPanel } from "./terminal";
import { Tree } from "./tree";

type Mode = "welcome" | "code" | "markdown" | "media" | "message";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const app = $("app");
const win = getCurrentWindow();

const state = {
  file: "",
  mode: "welcome" as Mode,
  /** The file is text and can be edited. */
  isText: false,
  editing: false,
  dirty: false,
  mtime: 0,
  /** Disk changed while there were unsaved edits; warned once. */
  conflictWarned: false,
  /** Git status of every changed file under the root. */
  git: {} as Record<string, GitState>,
};

const GIT_LABEL: Record<GitState, string> = {
  modified: "수정됨",
  added: "추가됨",
  untracked: "새 파일",
  deleted: "삭제됨",
  renamed: "이름 바뀜",
  conflict: "충돌",
};

const editor = createEditor($("editor"), () => {
  if (!state.dirty) {
    state.dirty = true;
    updateStatus();
  }
});
const tree = new Tree($("tree"), $("sidebar"), (p) => void openFile(p));
const palette = new Palette(
  $("palette"),
  $<HTMLInputElement>("palette-input"),
  (p) => void openFile(p).then(() => tree.reveal(p)),
  () => focusContent(),
);

const searchEl = $("search");
const search = new SearchPanel(
  searchEl,
  searchEl.querySelector("input")!,
  (hit, commit) => void goToHit(hit, commit),
  () => {
    app.classList.remove("searching");
    $("sidebar").focus();
  },
);

/** Show a search result: open the file, switch markdown to source, select the match. */
async function goToHit(hit: Hit, commit: boolean) {
  if (hit.path !== state.file) await openFile(hit.path);
  if (hit.path !== state.file) return; // opening was cancelled or failed
  if (!state.isText) return;
  if (state.mode === "markdown") setMode("code");
  editor.goto(hit.line, hit.col, hit.len);
  void tree.reveal(hit.path);
  if (commit) editor.view.focus();
}

function openSearch() {
  if (!tree.root) return;
  app.classList.remove("sidebar-hidden");
  app.classList.add("searching");
  // Seed the query with the current selection, like most editors.
  const sel = state.mode === "code" ? editor.view.state.sliceDoc(editor.view.state.selection.main.from, editor.view.state.selection.main.to) : "";
  search.open(tree.root, sel.includes("\n") ? "" : sel);
}

const terminal = new TerminalPanel($("terminal"), $("terminal-host"));

/** ⌃`: open the terminal, focus it if it's open elsewhere, or hide it if it has focus. */
function toggleTerminal() {
  if (!terminal.isOpen || !terminal.hasFocus()) void terminal.open(tree.root);
  else {
    terminal.hide();
    focusContent();
  }
}

// ---------- view switching ----------

function setMode(mode: Mode) {
  state.mode = mode;
  app.dataset.mode = mode;
}

function focusContent() {
  if (state.mode === "code") editor.view.focus();
  else if (state.mode === "markdown") $("markdown").focus();
  else $("sidebar").focus();
}

function updateStatus() {
  const rel = state.file && tree.root && state.file.startsWith(tree.root + "/") ? state.file.slice(tree.root.length + 1) : state.file ? basename(state.file) : "";
  const crumbs = $("crumbs");
  crumbs.replaceChildren();
  if (tree.root) {
    const root = document.createElement("b");
    root.textContent = basename(tree.root) || "/";
    root.dataset.tauriDragRegion = "";
    crumbs.append(root);
  }
  if (rel) {
    const parts = rel.split("/");
    parts.forEach((part, i) => {
      const sep = document.createElement("span");
      sep.className = "sep";
      sep.textContent = "/";
      const span = document.createElement("span");
      span.textContent = part;
      if (i === parts.length - 1) span.className = "leaf";
      sep.dataset.tauriDragRegion = "";
      span.dataset.tauriDragRegion = "";
      crumbs.append(sep, span);
    });
  }
  $("dirty").style.visibility = state.dirty ? "visible" : "hidden";
  const lang = !state.isText ? "" : isMarkdown(state.file) ? "Markdown" : languageFor(state.file)?.name ?? "Plain Text";
  $("lang").textContent = state.mode === "code" ? `${lang} · ${editor.view.state.doc.lines}줄` : lang;
  const git = state.git[state.file];
  const chip = $("git");
  chip.textContent = git ? GIT_LABEL[git] : "";
  chip.className = git ? `git-${git}` : "";
  const toggle = $("mode-toggle");
  toggle.hidden = !state.isText;
  toggle.textContent = state.editing ? "완료" : "편집";
  toggle.classList.toggle("on", state.editing);
  app.classList.toggle("editing", state.editing);
  void win.setTitle(state.file ? basename(state.file) : tree.root ? basename(tree.root) : "rotide");
}

let toastTimer = 0;
function toast(text: string) {
  const t = $("toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove("show"), 1800);
}

// ---------- opening things ----------

/** Open a file or folder path coming from outside (CLI, Finder, drop, dialog, recent). */
async function openTarget(path: string) {
  let resolved;
  try {
    resolved = await api.resolve(path);
  } catch (e) {
    toast(String(e));
    return;
  }
  if (!(await confirmLeave())) return;
  void api.markUsed();
  app.classList.remove("no-root");
  rememberRecent(resolved.file ?? resolved.root);
  if (resolved.root !== tree.root) {
    state.git = {};
    await tree.setRoot(resolved.root);
  }
  if (resolved.file) {
    await openFile(resolved.file, true);
    await tree.reveal(resolved.file);
  } else {
    // A folder: show its README if it has one, like GitHub does.
    const entries = await api.listDir(resolved.root).catch(() => []);
    const readme = entries.find((e) => !e.is_dir && /^readme(\.(md|markdown|txt))?$/i.test(e.name));
    if (readme) {
      await openFile(readme.path, true);
      tree.selected = readme.path;
      await tree.reveal(readme.path);
    } else {
      showMessage(`${basename(resolved.root)}`, "왼쪽에서 파일을 고르거나 ⌘P로 찾아보세요.");
    }
    $("sidebar").focus();
    void refreshGit();
  }
}

/** Ask what to do with unsaved edits. Returns false only if leaving should be cancelled. */
async function confirmLeave(): Promise<boolean> {
  if (!state.dirty) return true;
  const save = await ask(`${basename(state.file)}에 저장하지 않은 변경 사항이 있어요.`, {
    title: "rotide",
    kind: "warning",
    okLabel: "저장",
    cancelLabel: "버리기",
  });
  if (save) return saveFile();
  state.dirty = false;
  return true;
}

async function openFile(path: string, skipConfirm = false) {
  if (path === state.file && !skipConfirm) return;
  if (!skipConfirm && !(await confirmLeave())) {
    tree.selected = state.file;
    await tree.reveal(state.file);
    return;
  }
  state.file = path;
  state.dirty = false;
  state.editing = false;
  state.conflictWarned = false;
  state.isText = false;
  editor.setEditable(false);

  const media = mediaKind(path);
  if (media) {
    showMedia(path, media);
    state.mtime = await api.mtime(path).catch(() => 0);
    updateStatus();
    return;
  }

  let data;
  try {
    data = await api.readFile(path);
  } catch (e) {
    if (state.file === path) showMessage("열 수 없어요", String(e));
    return;
  }
  if (state.file !== path) return; // user already moved on
  state.mtime = data.mtime;

  if (data.kind === "text") {
    state.isText = true;
    const md = isMarkdown(path);
    await editor.load(path, data.text, { wrap: md || /\.(txt|log)$/i.test(path) || !languageFor(path) });
    if (md) {
      await showMarkdown(data.text);
    } else {
      setMode("code");
    }
    void refreshGit();
  } else if (data.kind === "binary") {
    showMessage("미리 볼 수 없는 파일이에요", `바이너리 파일 · ${formatSize(data.size)}`, true);
  } else {
    showMessage("파일이 너무 커요", `${formatSize(data.size)} · 50 MB 이하의 텍스트만 열어요`, true);
  }
  updateStatus();
}

async function showMarkdown(text: string) {
  const article = $("markdown");
  const top = state.mode === "markdown" ? article.scrollTop : 0;
  await renderMarkdown(article, text, dirname(state.file));
  setMode("markdown");
  article.scrollTop = top;
}

function showMedia(path: string, kind: NonNullable<ReturnType<typeof mediaKind>>) {
  const box = $("media");
  const src = convertFileSrc(path);
  const el =
    kind === "image"
      ? Object.assign(document.createElement("img"), { src })
      : kind === "pdf"
        ? Object.assign(document.createElement("iframe"), { src })
        : Object.assign(document.createElement(kind), { src, controls: true });
  box.replaceChildren(el);
  setMode("media");
}

function showMessage(title: string, detail: string, withActions = false) {
  const box = $("message");
  box.replaceChildren();
  const h = document.createElement("h2");
  h.textContent = title;
  const p = document.createElement("p");
  p.textContent = detail;
  box.append(h, p);
  if (withActions && state.file) {
    const file = state.file;
    const actions = document.createElement("div");
    actions.className = "actions";
    const openBtn = Object.assign(document.createElement("button"), { textContent: "기본 앱으로 열기" });
    openBtn.onclick = () => void openPath(file);
    const reveal = Object.assign(document.createElement("button"), { textContent: "Finder에서 보기" });
    reveal.onclick = () => void revealItemInDir(file);
    actions.append(openBtn, reveal);
    box.append(actions);
  }
  setMode("message");
  updateStatus();
}

function showWelcome() {
  Object.assign(state, { file: "", isText: false, editing: false, dirty: false, mtime: 0 });
  tree.clear();
  app.classList.add("no-root");
  void editor.load("", "", { wrap: false });
  renderRecent();
  setMode("welcome");
  updateStatus();
  terminal.kill();
}

// ---------- editing ----------

async function saveFile(): Promise<boolean> {
  if (!state.isText || !state.file) return false;
  try {
    state.mtime = await api.writeFile(state.file, editor.text());
    state.dirty = false;
    state.conflictWarned = false;
    updateStatus();
    void refreshGit();
    toast("저장했어요");
    return true;
  } catch (e) {
    toast(`저장 실패: ${e}`);
    return false;
  }
}

async function setEditing(on: boolean) {
  if (!state.isText || on === state.editing) return;
  if (!on && state.dirty) {
    const save = await ask("변경 사항을 저장할까요?", { title: "rotide", okLabel: "저장", cancelLabel: "버리기" });
    if (save) {
      if (!(await saveFile())) return;
    } else {
      const data = await api.readFile(state.file);
      if (data.kind === "text") editor.reload(data.text);
      state.dirty = false;
    }
  }
  state.editing = on;
  editor.setEditable(on);
  if (isMarkdown(state.file)) {
    if (on) setMode("code");
    else await showMarkdown(editor.text());
  }
  updateStatus();
  focusContent();
}

/** Re-read the file if something else (an agent, git, another editor) changed it. */
async function checkDisk() {
  const file = state.file;
  if (!file || document.hidden) return;
  const mtime = await api.mtime(file).catch(() => 0);
  if (!mtime || mtime === state.mtime || file !== state.file) return;
  if (state.dirty) {
    if (!state.conflictWarned) toast("다른 곳에서 이 파일이 바뀌었어요 (저장하면 덮어써요)");
    state.conflictWarned = true;
    return;
  }
  state.mtime = mtime;
  if (!state.isText) {
    const kind = mediaKind(file);
    if (kind) showMedia(file, kind);
    return;
  }
  const data = await api.readFile(file).catch(() => null);
  if (data?.kind !== "text" || file !== state.file || state.dirty) return;
  editor.reload(data.text);
  if (state.mode === "markdown") await showMarkdown(data.text);
  updateStatus();
  void refreshGit();
}

// ---------- git ----------

let gitBusy = false;
/** Refresh tree colors and the current file's changed-line markers. */
async function refreshGit() {
  const root = tree.root;
  if (!root || gitBusy || document.hidden) return;
  gitBusy = true;
  try {
    const status = await api.gitStatus(root);
    if (root !== tree.root) return;
    state.git = status.files;
    tree.setGit(status.files);
    const file = state.file;
    if (state.isText && file) {
      const git = status.files[file];
      const lines = editor.view.state.doc.lines;
      const hunks =
        git === "untracked" || git === "added"
          ? [{ start: 1, end: lines, kind: "added" as const }]
          : git
            ? await api.gitDiff(file)
            : [];
      if (file === state.file && !state.dirty) editor.setGitHunks(hunks);
    }
    updateStatus();
  } finally {
    gitBusy = false;
  }
}

// ---------- recent ----------

const RECENT_KEY = "rotide.recent";
const recent = (): string[] => JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");

function rememberRecent(path: string) {
  localStorage.setItem(RECENT_KEY, JSON.stringify([path, ...recent().filter((p) => p !== path)].slice(0, 8)));
}

function renderRecent() {
  const ul = $("recent");
  ul.replaceChildren(
    ...recent().map((p) => {
      const li = document.createElement("li");
      const name = Object.assign(document.createElement("span"), { textContent: basename(p), className: "name" });
      const dir = Object.assign(document.createElement("span"), {
        textContent: dirname(p).replace(/^\/Users\/[^/]+/, "~"),
        className: "dir",
      });
      li.append(name, dir);
      li.onclick = () => void openTarget(p);
      return li;
    }),
  );
}

// ---------- preferences ----------

type Theme = "system" | "dark" | "light";
const THEME_KEY = "rotide.theme";
const THEMES: Theme[] = ["system", "dark", "light"];
const THEME_LABEL: Record<Theme, [string, string]> = {
  system: ["◐", "시스템 설정 따라가기"],
  dark: ["☾", "다크"],
  light: ["☀", "라이트"],
};
const systemDark = matchMedia("(prefers-color-scheme: dark)");
const theme = (): Theme => (localStorage.getItem(THEME_KEY) as Theme) ?? "system";

function applyTheme() {
  const t = theme();
  const dark = t === "dark" || (t === "system" && systemDark.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  // Native chrome (traffic lights, dialogs) follows too; null hands it back to the system.
  void win.setTheme(t === "system" ? null : t).catch(() => {});
  const [icon, label] = THEME_LABEL[t];
  const btn = $("theme-toggle");
  btn.textContent = icon;
  btn.title = `테마: ${label} (⇧⌘L)`;
  terminal.applyTheme();
}

function cycleTheme() {
  const next = THEMES[(THEMES.indexOf(theme()) + 1) % THEMES.length];
  localStorage.setItem(THEME_KEY, next);
  applyTheme();
  toast(`테마: ${THEME_LABEL[next][1]}`);
}

const FONT_KEY = "rotide.fontSize";
function setFontSize(px: number) {
  px = Math.max(10, Math.min(24, px));
  document.documentElement.style.setProperty("--font-size", `${px}px`);
  localStorage.setItem(FONT_KEY, String(px));
  editor.view.requestMeasure();
  terminal.setFontSize(px);
}
const fontSize = () => Number(localStorage.getItem(FONT_KEY) ?? 13);

const SIDEBAR_KEY = "rotide.sidebar";
function setSidebarWidth(px: number) {
  px = Math.max(140, Math.min(600, px));
  document.documentElement.style.setProperty("--sidebar", `${px}px`);
  localStorage.setItem(SIDEBAR_KEY, String(px));
}

// ---------- input ----------

window.addEventListener("keydown", async (e) => {
  if (e.defaultPrevented || palette.isOpen) return;
  // ⌘ only: ⌃ combos stay free for the shell (⌃C, ⌃R, …) and the editor.
  const cmd = e.metaKey;
  const k = e.key.toLowerCase();

  if (e.ctrlKey && e.key === "`") {
    e.preventDefault();
    toggleTerminal();
    return;
  }
  if (terminal.hasFocus()) {
    // Everything but ⌘ shortcuts belongs to the shell; ⌘K clears like Terminal.app.
    if (!cmd) return;
    if (k === "k") {
      e.preventDefault();
      terminal.clear();
      return;
    }
    if (k === "f" && !e.shiftKey) return;
  }

  if (e.key === "Escape") {
    e.preventDefault();
    if (state.editing) await setEditing(false);
    else if (state.mode === "code" && isMarkdown(state.file)) await showMarkdown(editor.text());
    else if (search.isOpen) search.close();
    else if (await confirmLeave()) await api.dismiss();
    return;
  }
  if (!cmd) {
    if (e.altKey && e.code === "KeyZ") {
      e.preventDefault();
      toast(editor.toggleWrap() ? "줄 바꿈 켬" : "줄 바꿈 끔");
    }
    return;
  }

  const handled = () => e.preventDefault();
  if (k === "l" && e.shiftKey) (handled(), cycleTheme());
  else if (k === "p" && !e.shiftKey) (handled(), palette.open(tree.root));
  else if (k === "o") {
    handled();
    const picked = await openDialog({ directory: e.shiftKey, multiple: false });
    if (typeof picked === "string") await openTarget(picked);
  } else if (k === "e") (handled(), void setEditing(!state.editing));
  else if (k === "s") {
    handled();
    if (state.dirty) await saveFile();
  } else if (k === "f" && e.shiftKey) {
    handled();
    openSearch();
  } else if (k === "f" && state.isText) {
    handled();
    if (state.mode === "markdown") setMode("code");
    editor.find();
  } else if (k === "b") (handled(), app.classList.toggle("sidebar-hidden"));
  else if (k === "=" || k === "+") (handled(), setFontSize(fontSize() + 1));
  else if (k === "-") (handled(), setFontSize(fontSize() - 1));
  else if (k === "0") (handled(), setFontSize(13));
  else if (k === "r") (handled(), (state.mtime = 0), void checkDisk(), void tree.refresh());
  else if (k === "w") (handled(), (await confirmLeave()) && (await api.dismiss()));
});

// Links in rendered markdown: local files open in rotide, web links in the browser.
$("markdown").addEventListener("click", (e) => {
  const a = (e.target as HTMLElement).closest("a");
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute("href") ?? "";
  if (a.dataset.external) void openUrl(a.dataset.external);
  else if (a.dataset.local) {
    const target = a.dataset.local;
    if (target.startsWith(tree.root + "/")) void openFile(target).then(() => tree.reveal(target));
    else void openTarget(target);
  } else if (href.startsWith("#")) {
    document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView({ behavior: "smooth" });
  }
});

$("mode-toggle").addEventListener("click", () => void setEditing(!state.editing));
$("theme-toggle").addEventListener("click", cycleTheme);
$("terminal-toggle").addEventListener("click", () => {
  if (terminal.isOpen) {
    terminal.hide();
    focusContent();
  } else void terminal.open(tree.root);
});
systemDark.addEventListener("change", applyTheme);
// Other windows share localStorage; keep them in sync when the theme changes there.
window.addEventListener("storage", (e) => e.key === THEME_KEY && applyTheme());

// Terminal panel resizing (drag its top edge).
const TERM_KEY = "rotide.terminalHeight";
function setTerminalHeight(px: number) {
  px = Math.max(80, Math.min(window.innerHeight - 120, px));
  document.documentElement.style.setProperty("--term-h", `${px}px`);
  localStorage.setItem(TERM_KEY, String(px));
}
setTerminalHeight(Number(localStorage.getItem(TERM_KEY) ?? 240));
$("terminal-resizer").addEventListener("mousedown", (e) => {
  e.preventDefault();
  const move = (ev: MouseEvent) => setTerminalHeight(window.innerHeight - ev.clientY);
  const up = () => {
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up);
    app.classList.remove("resizing-v");
  };
  app.classList.add("resizing-v");
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up);
});

// Sidebar resizing.
$("resizer").addEventListener("mousedown", (e) => {
  e.preventDefault();
  const move = (ev: MouseEvent) => setSidebarWidth(ev.clientX);
  const up = () => {
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up);
    app.classList.remove("resizing");
  };
  app.classList.add("resizing");
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up);
});

// ---------- startup ----------

async function init() {
  applyTheme();
  setFontSize(fontSize());
  setSidebarWidth(Number(localStorage.getItem(SIDEBAR_KEY) ?? 240));
  $("markdown").tabIndex = -1;

  // Listen before asking for the initial path so an open request can't slip between the two.
  // The event is only a nudge: whoever takes the pending path first opens it, so it opens once.
  const takePending = async () => {
    const path = await api.takeInitialPath();
    if (path) await openTarget(path);
  };
  const self = getCurrentWebviewWindow();
  await self.listen("open-path", () => void takePending());
  await self.listen("reset", () => showWelcome());
  await getCurrentWebview().onDragDropEvent((e) => {
    app.classList.toggle("dragging", e.payload.type === "enter" || e.payload.type === "over");
    if (e.payload.type === "drop" && e.payload.paths[0]) void openTarget(e.payload.paths[0]);
  });
  await win.onFocusChanged(({ payload: focused }) => {
    if (focused) {
      void tree.refresh().then(refreshGit);
      void checkDisk();
    }
  });
  setInterval(() => void checkDisk(), 1000);
  setInterval(() => void refreshGit(), 3000);

  showWelcome();
  await takePending();
}

void init();
