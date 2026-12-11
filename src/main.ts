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
    pinActive(); // an edited tab is never replaced by browsing
    updateStatus();
  }
});
const tree = new Tree(
  $("tree"),
  $("sidebar"),
  (p) => void openFile(p),
  (p) => void openFile(p, { pin: true }),
);
const palette = new Palette(
  $("palette"),
  $<HTMLInputElement>("palette-input"),
  (p) => void openFile(p, { pin: true }).then(() => tree.reveal(p)),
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
  if (hit.path !== state.file || commit) await openFile(hit.path, { pin: commit });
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

const terminal = new TerminalPanel($("terminal"), $("terminal-host"), $("terminal-tabs"), () => tree.root);

/** ⌃`: open the terminal, focus it if it's open elsewhere, or hide it if it has focus. */
function toggleTerminal() {
  if (!terminal.isOpen || !terminal.hasFocus()) void terminal.open(tree.root);
  else {
    terminal.hide();
    focusContent();
  }
}

// ---------- file tabs ----------

interface Snapshot {
  editor: ReturnType<typeof editor.snapshot> | null;
  mdScroll: number;
  mode: Mode;
  isText: boolean;
  editing: boolean;
  dirty: boolean;
  mtime: number;
  conflictWarned: boolean;
}
interface Tab {
  path: string;
  /** Preview tabs (not pinned) get replaced by the next file you browse to. */
  pinned: boolean;
  /** Saved view state while the tab is in the background. */
  snap: Snapshot | null;
}

const tabs: Tab[] = [];
let activeTab = -1;

function pinActive() {
  const t = tabs[activeTab];
  if (t && !t.pinned) {
    t.pinned = true;
    renderTabs();
  }
}

/** Park the visible file's state in its tab before showing another one. */
function snapshotActive() {
  const t = tabs[activeTab];
  if (!t || t.path !== state.file) return;
  t.snap = {
    editor: state.isText ? editor.snapshot() : null,
    mdScroll: $("markdown").scrollTop,
    mode: state.mode,
    isText: state.isText,
    editing: state.editing,
    dirty: state.dirty,
    mtime: state.mtime,
    conflictWarned: state.conflictWarned,
  };
}

/** Show `path`: switch to its tab, reuse the preview tab, or add a new tab. */
async function openFile(path: string, opts: { pin?: boolean } = {}) {
  const existing = tabs.findIndex((t) => t.path === path);
  if (existing >= 0) {
    if (opts.pin) tabs[existing].pinned = true;
    if (existing !== activeTab || path !== state.file) await activateTab(existing);
    else renderTabs();
    return;
  }
  snapshotActive();
  const tab: Tab = { path, pinned: !!opts.pin, snap: null };
  const preview = tabs.findIndex((t) => !t.pinned);
  if (!opts.pin && preview >= 0) {
    tabs[preview] = tab;
    activeTab = preview;
  } else {
    activeTab += 1;
    tabs.splice(activeTab, 0, tab);
  }
  renderTabs();
  await loadFile(path);
}

async function activateTab(i: number) {
  const t = tabs[i];
  if (!t) return;
  snapshotActive();
  activeTab = i;
  renderTabs();
  const snap = t.snap;
  t.snap = null;
  if (!snap || (snap.mode !== "code" && snap.mode !== "markdown")) {
    await loadFile(t.path);
  } else {
    state.file = t.path;
    Object.assign(state, {
      isText: snap.isText,
      editing: snap.editing,
      dirty: snap.dirty,
      mtime: snap.mtime,
      conflictWarned: snap.conflictWarned,
    });
    if (snap.editor) editor.restore(snap.editor);
    if (snap.mode === "markdown") {
      await renderMarkdown($("markdown"), editor.text(), dirname(t.path));
      setMode("markdown");
      $("markdown").scrollTop = snap.mdScroll;
    } else setMode("code");
    updateStatus();
    void refreshGit();
    void checkDisk(); // catch changes made while the tab was in the background
  }
  if (tree.root && t.path.startsWith(tree.root + "/")) void tree.reveal(t.path);
}

/** Close tab `i`, asking about unsaved edits first. Returns false if that failed. */
async function closeTab(i: number): Promise<boolean> {
  const t = tabs[i];
  if (!t) return true;
  const dirty = i === activeTab ? state.dirty : !!t.snap?.dirty;
  if (dirty) {
    if (i !== activeTab) await activateTab(i);
    if (!(await confirmLeave())) return false;
    i = activeTab;
  }
  tabs.splice(i, 1);
  if (i < activeTab) activeTab--;
  else if (i === activeTab) {
    activeTab = -1;
    if (tabs.length) await activateTab(Math.min(i, tabs.length - 1));
    else showFolderHome();
  }
  renderTabs();
  return true;
}

/** Close every tab, asking about each unsaved one first. Returns false if a save failed. */
async function closeAllTabs(): Promise<boolean> {
  for (let i = 0; i < tabs.length; i++) {
    const dirty = i === activeTab ? state.dirty : !!tabs[i].snap?.dirty;
    if (!dirty) continue;
    await activateTab(i);
    if (!(await confirmLeave())) return false;
  }
  if (!tabs.length) return true;
  tabs.length = 0;
  activeTab = -1;
  showFolderHome();
  return true;
}

function cycleTab(d: number) {
  if (tabs.length > 1) void activateTab((activeTab + d + tabs.length) % tabs.length);
}

function renderTabs() {
  const bar = $("tabs");
  app.classList.toggle("has-tabs", tabs.length > 0);
  // Same file name twice? Show the parent folder to tell them apart.
  const counts = new Map<string, number>();
  for (const t of tabs) counts.set(basename(t.path), (counts.get(basename(t.path)) ?? 0) + 1);
  bar.replaceChildren(
    ...tabs.map((t, i) => {
      const el = document.createElement("div");
      const dirty = i === activeTab ? state.dirty && state.file === t.path : !!t.snap?.dirty;
      el.className = "tab" + (i === activeTab ? " active" : "") + (t.pinned ? "" : " preview") + (dirty ? " dirty" : "");
      el.title = t.path;
      const name = Object.assign(document.createElement("span"), { className: "name", textContent: basename(t.path) });
      el.append(name);
      if ((counts.get(basename(t.path)) ?? 0) > 1) {
        el.append(Object.assign(document.createElement("span"), { className: "hint", textContent: basename(dirname(t.path)) }));
      }
      const close = Object.assign(document.createElement("span"), { className: "close", textContent: "×" });
      close.onclick = (e) => {
        e.stopPropagation();
        void closeTab(i);
      };
      el.append(close);
      el.onmousedown = (e) => {
        if (e.button === 1) {
          e.preventDefault();
          void closeTab(i);
        }
      };
      el.onclick = () => void activateTab(i);
      el.ondblclick = () => ((t.pinned = true), renderTabs());
      return el;
    }),
  );
  bar.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/** No tab open: show the folder's landing message. */
function showFolderHome() {
  Object.assign(state, { file: "", isText: false, editing: false, dirty: false, mtime: 0 });
  showMessage(basename(tree.root) || "rotide", "왼쪽에서 파일을 고르거나 ⌘P로 찾아보세요.");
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
  renderTabs();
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
  if (resolved.root !== tree.root) {
    // A different folder replaces this window's tabs.
    if (!(await closeAllTabs())) return;
    state.git = {};
    await tree.setRoot(resolved.root);
  }
  void api.markUsed();
  app.classList.remove("no-root");
  rememberRecent(resolved.file ?? resolved.root);
  if (resolved.file) {
    await openFile(resolved.file, { pin: true });
    await tree.reveal(resolved.file);
  } else {
    // A folder: show its README if it has one, like GitHub does.
    const entries = await api.listDir(resolved.root).catch(() => []);
    const readme = entries.find((e) => !e.is_dir && /^readme(\.(md|markdown|txt))?$/i.test(e.name));
    if (readme) {
      await openFile(readme.path);
      tree.selected = readme.path;
      await tree.reveal(readme.path);
    } else if (!tabs.length) {
      showFolderHome();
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

/** Read `path` from disk and show it in the view (the tab bookkeeping is done by the caller). */
async function loadFile(path: string) {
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
  tabs.length = 0;
  activeTab = -1;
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

/** Run a menu command. Shortcuts are menu accelerators, so this is also the keyboard path. */
async function runCommand(id: string) {
  const inTerminal = terminal.hasFocus();
  switch (id) {
    case "open":
    case "open-folder": {
      const picked = await openDialog({ directory: id === "open-folder", multiple: false });
      if (typeof picked === "string") await openTarget(picked);
      break;
    }
    case "quick-open":
      palette.open(tree.root);
      break;
    case "save":
      if (state.dirty) await saveFile();
      break;
    case "close": // ⌘W: the terminal tab if it has focus, else the file tab, else the window
      if (inTerminal) terminal.closeActive();
      else if (tabs.length) await closeTab(activeTab);
      else await dismissWindow();
      break;
    case "close-window":
      await dismissWindow();
      break;
    case "next-tab":
      if (inTerminal) terminal.cycle(1);
      else cycleTab(1);
      break;
    case "prev-tab":
      if (inTerminal) terminal.cycle(-1);
      else cycleTab(-1);
      break;
    case "new-terminal":
      void terminal.newSession(tree.root);
      break;
    case "edit":
      await setEditing(!state.editing);
      break;
    case "find":
      if (inTerminal || !state.isText) break;
      if (state.mode === "markdown") setMode("code");
      editor.find();
      break;
    case "find-folder":
      openSearch();
      break;
    case "sidebar":
      app.classList.toggle("sidebar-hidden");
      break;
    case "terminal":
      toggleTerminal();
      break;
    case "terminal-clear":
      terminal.clear();
      break;
    case "wrap":
      toast(editor.toggleWrap() ? "줄 바꿈 켬" : "줄 바꿈 끔");
      break;
    case "theme":
      cycleTheme();
      break;
    case "font-up":
      setFontSize(fontSize() + 1);
      break;
    case "font-down":
      setFontSize(fontSize() - 1);
      break;
    case "font-reset":
      setFontSize(13);
      break;
    default:
      if (id.startsWith("tab-")) {
        const n = Number(id.slice(4));
        // ⌘9 is always the last tab, like browsers.
        void activateTab(n === 9 ? tabs.length - 1 : n - 1);
      }
      break;
    case "reload":
      state.mtime = 0;
      void checkDisk();
      void tree.refresh();
      break;
  }
}

// Esc is the one shortcut that isn't in the menu: it backs out one step, then closes the window.
window.addEventListener("keydown", async (e) => {
  if (e.key !== "Escape" || e.defaultPrevented || palette.isOpen) return;
  if (terminal.hasFocus()) return; // vim and friends need Esc
  e.preventDefault();
  if (state.editing) await setEditing(false);
  else if (state.mode === "code" && isMarkdown(state.file)) await showMarkdown(editor.text());
  else if (search.isOpen) search.close();
  else await dismissWindow();
});

/** Put the window away after settling every unsaved tab. */
async function dismissWindow() {
  if (await closeAllTabs()) await api.dismiss();
}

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
  await self.listen<string>("menu", (e) => void runCommand(e.payload));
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
