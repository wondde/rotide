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

/** The bottom terminal panel: one login shell, started in the window's folder. */
export class TerminalPanel {
  private term: Terminal | null = null;
  private fit = new FitAddon();
  private id: number | null = null;
  private starting = false;
  private cwd = "";
  private fontSize = 13;

  constructor(
    private panel: HTMLElement,
    private host: HTMLElement,
  ) {
    new ResizeObserver(() => this.refit()).observe(host);
  }

  get isOpen() {
    return !this.panel.hidden;
  }

  hasFocus() {
    return this.panel.contains(document.activeElement);
  }

  /** Show the panel; start a shell in `cwd` if none is running. */
  async open(cwd: string) {
    this.panel.hidden = false;
    document.body.classList.add("terminal-open");
    const term = this.ensureTerm();
    this.refit();
    if (this.id === null) await this.start(cwd);
    term.focus();
  }

  hide() {
    this.panel.hidden = true;
    document.body.classList.remove("terminal-open");
  }

  /** End the shell and clear the screen (used when the window is put away). */
  kill() {
    if (this.id !== null) void invoke("pty_kill", { id: this.id });
    this.id = null;
    this.term?.reset();
    this.hide();
  }

  clear() {
    this.term?.clear();
  }

  setFontSize(px: number) {
    this.fontSize = px;
    if (this.term) {
      this.term.options.fontSize = px;
      this.refit();
    }
  }

  /** Re-read colors from the page's CSS variables after a theme change. */
  applyTheme() {
    if (!this.term) return;
    const css = getComputedStyle(document.documentElement);
    const v = (name: string) => css.getPropertyValue(name).trim();
    const dark = document.documentElement.dataset.theme === "dark";
    this.term.options.theme = {
      ...ANSI[dark ? "dark" : "light"],
      background: v("--bg-side"),
      foreground: v("--fg"),
      cursor: v("--accent"),
      cursorAccent: v("--bg-side"),
      selectionBackground: v("--selection"),
    };
  }

  private ensureTerm(): Terminal {
    if (this.term) return this.term;
    const term = new Terminal({
      fontFamily: MONO,
      fontSize: this.fontSize,
      lineHeight: 1.2,
      cursorBlink: true,
      allowProposedApi: true,
      macOptionIsMeta: true,
      scrollback: 5000,
    });
    term.loadAddon(this.fit);
    term.open(this.host);
    this.term = term;
    this.applyTheme();

    // ⌘ shortcuts and ⌃` belong to rotide, not the shell.
    term.attachCustomKeyEventHandler((e) => !(e.metaKey || (e.ctrlKey && e.key === "`")));
    term.onData((data) => {
      if (this.id !== null) void invoke("pty_write", { id: this.id, data });
      else if (!this.starting) void this.start(this.cwd); // any key restarts an exited shell
    });
    term.onResize(({ cols, rows }) => {
      if (this.id !== null) void invoke("pty_resize", { id: this.id, cols, rows });
    });
    return term;
  }

  private async start(cwd: string) {
    const term = this.ensureTerm();
    this.cwd = cwd;
    this.starting = true;
    const onData = new Channel<ArrayBuffer | number[]>();
    onData.onmessage = (chunk) => term.write(chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : Uint8Array.from(chunk));
    const onExit = new Channel<null>();
    let id: number | null = null;
    onExit.onmessage = () => {
      if (id !== null) void invoke("pty_kill", { id });
      if (this.id === id) {
        this.id = null;
        term.write("\r\n\x1b[2m[셸이 종료됐어요 · 아무 키나 누르면 다시 시작해요]\x1b[0m\r\n");
      }
    };
    try {
      id = await invoke<number>("pty_spawn", { cwd, cols: term.cols, rows: term.rows, onData, onExit });
      this.id = id;
    } catch (e) {
      term.write(`\r\n\x1b[31m셸을 시작하지 못했어요: ${e}\x1b[0m\r\n`);
    } finally {
      this.starting = false;
    }
  }

  private refit() {
    if (!this.term || this.panel.hidden || !this.host.clientHeight) return;
    try {
      this.fit.fit();
    } catch {
      // xterm throws if measured before its renderer is ready; the next resize fixes it.
    }
  }
}
