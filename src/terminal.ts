import { Channel, invoke } from "@tauri-apps/api/core";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

const MONO = '"SF Mono", ui-monospace, Menlo, "D2Coding", monospace';

/** ANSI palettes tuned to sit on rotide's own background colors. */
const ANSI = {
  dark: {
    black: "#3a3733", red: "#f07a5a", green: "#a5d38a", yellow: "#e5b544",
    blue: "#7fb4f5", magenta: "#d49bea", cyan: "#6fd0d8", white: "#e6e2da",
    brightBlack: "#75706a", brightRed: "#ff9a7d", brightGreen: "#c2e8a9", brightYellow: "#f5cf74",
    brightBlue: "#a5cbff", brightMagenta: "#e6bdf5", brightCyan: "#9be4ea", brightWhite: "#ffffff",
  },
  light: {
    black: "#2b2a28", red: "#c4320a", green: "#2f7d32", yellow: "#a86a00",
    blue: "#1d5fb8", magenta: "#a626a4", cyan: "#0e7490", white: "#d8d3cb",
    brightBlack: "#86827a", brightRed: "#e0501f", brightGreen: "#3f9e44", brightYellow: "#c88a04",
    brightBlue: "#3b7ddd", brightMagenta: "#c046be", brightCyan: "#1592ab", brightWhite: "#ffffff",
  },
} satisfies Record<string, ITheme>;

/** One shell: its xterm view, its pty id, and the element it renders into. */
class Session {
  term: Terminal;
  fit = new FitAddon();
  id: number | null = null;
  title = "";
  el = document.createElement("div");

  constructor(
    readonly n: number,
    fontSize: number,
    private onExit: (s: Session) => void,
    private onTitle: () => void,
  ) {
    this.el.className = "session";
    this.term = new Terminal({
      fontFamily: MONO,
      fontSize,
      lineHeight: 1.2,
      cursorBlink: true,
      allowProposedApi: true,
      macOptionIsMeta: true,
      scrollback: 5000,
    });
    this.term.loadAddon(this.fit);
    // ⌘ shortcuts and ⌃` / ⌃Tab belong to rotide's menu, not the shell.
    this.term.attachCustomKeyEventHandler(
      (e) => !(e.metaKey || (e.ctrlKey && (e.key === "`" || e.key === "Tab"))),
    );
    this.term.onData((data) => {
      if (this.id !== null) void invoke("pty_write", { id: this.id, data });
    });
    this.term.onResize(({ cols, rows }) => {
      if (this.id !== null) void invoke("pty_resize", { id: this.id, cols, rows });
    });
    this.term.onTitleChange((t) => {
      this.title = t;
      this.onTitle();
    });
  }

  /** Attach to the page (xterm needs a visible element to measure) and start the shell. */
  async start(host: HTMLElement, cwd: string) {
    host.append(this.el);
    this.term.open(this.el);
    this.refit();
    const onData = new Channel<ArrayBuffer | number[]>();
    onData.onmessage = (chunk) =>
      this.term.write(chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : Uint8Array.from(chunk));
    const onExit = new Channel<null>();
    onExit.onmessage = () => this.onExit(this);
    try {
      this.id = await invoke<number>("pty_spawn", {
        cwd,
        cols: this.term.cols,
        rows: this.term.rows,
        onData,
        onExit,
      });
    } catch (e) {
      this.term.write(`\r\n\x1b[31m셸을 시작하지 못했어요: ${e}\x1b[0m\r\n`);
    }
  }

  dispose() {
    if (this.id !== null) void invoke("pty_kill", { id: this.id });
    this.id = null;
    this.term.dispose();
    this.el.remove();
  }

  refit() {
    if (!this.el.isConnected || !this.el.clientHeight) return;
    try {
      this.fit.fit();
    } catch {
      // xterm throws if measured before its renderer is ready; the next resize fixes it.
    }
  }
}

/** The bottom terminal panel: a row of shell tabs over the active shell. */
export class TerminalPanel {
  private sessions: Session[] = [];
  private active = -1;
  private counter = 0;
  private fontSize = 13;

  constructor(
    private panel: HTMLElement,
    private host: HTMLElement,
    private tabBar: HTMLElement,
    /** Folder new shells start in (the window's root). */
    private cwd: () => string,
  ) {
    new ResizeObserver(() => this.current()?.refit()).observe(host);
  }

  get isOpen() {
    return !this.panel.hidden;
  }

  hasFocus() {
    return this.panel.contains(document.activeElement);
  }

  /** Show the panel, starting a first shell if there is none. */
  async open(cwd: string) {
    this.show();
    if (!this.sessions.length) await this.newSession(cwd);
    else this.focus();
  }

  async newSession(cwd: string) {
    this.show();
    const s = new Session(
      ++this.counter,
      this.fontSize,
      (done) => this.remove(done),
      () => this.render(),
    );
    this.sessions.push(s);
    this.active = this.sessions.length - 1;
    this.applyThemeTo(s);
    // Make it the visible one before starting: xterm measures its element on open.
    this.sessions.forEach((x, j) => x.el.classList.toggle("active", j === this.active));
    this.render();
    await s.start(this.host, cwd);
    this.select(this.active);
  }

  hide() {
    this.panel.hidden = true;
    document.body.classList.remove("terminal-open");
  }

  /** ⌘W in the terminal: end the active shell. */
  closeActive() {
    const s = this.current();
    if (s) this.remove(s);
  }

  cycle(d: number) {
    if (this.sessions.length > 1) this.select((this.active + d + this.sessions.length) % this.sessions.length);
  }

  /** End every shell and hide (used when the window is put away). */
  kill() {
    for (const s of this.sessions) s.dispose();
    this.sessions = [];
    this.active = -1;
    this.render();
    this.hide();
  }

  clear() {
    this.current()?.term.clear();
  }

  setFontSize(px: number) {
    this.fontSize = px;
    for (const s of this.sessions) {
      s.term.options.fontSize = px;
      s.refit();
    }
  }

  /** Re-read colors from the page's CSS variables after a theme change. */
  applyTheme() {
    for (const s of this.sessions) this.applyThemeTo(s);
  }

  private applyThemeTo(s: Session) {
    const css = getComputedStyle(document.documentElement);
    const v = (name: string) => css.getPropertyValue(name).trim();
    const dark = document.documentElement.dataset.theme === "dark";
    s.term.options.theme = {
      ...ANSI[dark ? "dark" : "light"],
      background: v("--bg-side"),
      foreground: v("--fg"),
      cursor: v("--accent"),
      cursorAccent: v("--bg-side"),
      selectionBackground: v("--selection"),
    };
  }

  private current(): Session | undefined {
    return this.sessions[this.active];
  }

  private show() {
    this.panel.hidden = false;
    document.body.classList.add("terminal-open");
  }

  private focus() {
    const s = this.current();
    if (!s) return;
    s.refit();
    s.term.focus();
  }

  private select(i: number) {
    this.active = i;
    this.sessions.forEach((s, j) => s.el.classList.toggle("active", j === i));
    this.render();
    // The newly visible shell may have missed resizes while hidden.
    requestAnimationFrame(() => this.focus());
  }

  private remove(s: Session) {
    const i = this.sessions.indexOf(s);
    if (i < 0) return;
    s.dispose();
    this.sessions.splice(i, 1);
    if (!this.sessions.length) {
      this.active = -1;
      this.render();
      this.hide();
      return;
    }
    this.select(Math.min(i, this.sessions.length - 1));
  }

  private render() {
    this.tabBar.replaceChildren(
      ...this.sessions.map((s, i) => {
        const tab = document.createElement("div");
        tab.className = "ttab" + (i === this.active ? " active" : "");
        // Shell titles often look like "user@host: ~/dir"; keep the useful tail.
        const title = s.title.replace(/^[^:]*:\s*/, "") || `셸 ${s.n}`;
        const name = Object.assign(document.createElement("span"), { className: "name", textContent: title });
        const close = Object.assign(document.createElement("span"), { className: "close", textContent: "×" });
        close.onclick = (e) => {
          e.stopPropagation();
          this.remove(s);
        };
        tab.title = s.title || `셸 ${s.n}`;
        tab.onclick = () => this.select(i);
        tab.append(name, close);
        return tab;
      }),
      Object.assign(document.createElement("button"), {
        className: "tnew",
        textContent: "+",
        title: "새 터미널 (⌃⇧`)",
        onclick: () => void this.newSession(this.cwd()),
      }),
    );
  }
}
