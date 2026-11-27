// One terminal: xterm.js on a pseudo-terminal from the backend. WebGL rendering when the GPU
// allows it, the DOM renderer otherwise. Wrapped so the rendering engine can be swapped later
// (e.g. ghostty-web, which mimics this API) without touching the rest of the app.
import { Terminal, type ITerminalOptions } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import type { Backend, PtyHandle } from "../backend.ts";
import { commandFor } from "../core/keymap.ts";
import { type Scheme, xtermTheme } from "../core/scheme.ts";
import type { Exit, SessionInfo, TerminalConfig } from "../core/types.ts";

export interface TerminalEvents {
  onTitle?(title: string): void;
  onExit?(exit: Exit): void;
  onStart?(handle: PtyHandle): void;
}

function options(t: TerminalConfig, scheme: Scheme): ITerminalOptions {
  return {
    fontFamily: t["font-family"],
    fontSize: Math.min(72, Math.max(6, t["font-size"])),
    lineHeight: Math.min(2, Math.max(1, t["line-height"])),
    cursorStyle: t["cursor-style"],
    cursorBlink: t["cursor-blink"],
    scrollback: Math.min(200_000, t.scrollback),
    theme: xtermTheme(scheme),
    allowProposedApi: true,
    macOptionIsMeta: true,
    drawBoldTextInBrightColors: false,
  };
}

export class TerminalView {
  readonly el: HTMLElement;
  readonly term: Terminal;
  private readonly fitAddon = new FitAddon();
  private handle: PtyHandle | null = null;
  private resizeObserver: ResizeObserver;
  private exited = false;
  renderer: "webgl" | "dom" = "dom";
  title = "";

  private readonly backend: Backend;
  private settings: TerminalConfig;
  private scheme: Scheme;
  private readonly events: TerminalEvents;

  constructor(backend: Backend, settings: TerminalConfig, scheme: Scheme, events: TerminalEvents = {}) {
    this.backend = backend;
    this.settings = settings;
    this.scheme = scheme;
    this.events = events;
    this.el = document.createElement("div");
    this.el.className = "terminal-view";
    // The padding and the space under the last row show this, so it follows the scheme too.
    this.el.style.background = scheme.background;
    this.term = new Terminal(options(settings, scheme));
    this.term.loadAddon(this.fitAddon);
    this.term.loadAddon(new WebLinksAddon());
    const unicode = new Unicode11Addon();
    this.term.loadAddon(unicode);
    this.term.unicode.activeVersion = "11";
    // App shortcuts go to the app, not to the shell.
    this.term.attachCustomKeyEventHandler((e) => commandFor(e) === null);
    this.term.onTitleChange((t) => {
      this.title = t;
      this.events.onTitle?.(t);
    });
    this.term.onData((data) => {
      if (this.exited) {
        if (data === "\r") void this.restart();
        return;
      }
      this.handle?.write(data);
    });
    this.term.onResize(({ cols, rows }) => this.handle?.resize(cols, rows));
    this.resizeObserver = new ResizeObserver(() => this.fit());
  }

  /**
   * Opens the terminal in its element (which must be in the document) and starts a shell, or
   * re-attaches to `existing` (a shell that kept running through a page reload).
   */
  async start(existing?: SessionInfo): Promise<void> {
    this.term.open(this.el);
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        webgl.dispose();
        this.renderer = "dom";
      });
      this.term.loadAddon(webgl);
      this.renderer = "webgl";
    } catch {
      this.renderer = "dom";
    }
    this.resizeObserver.observe(this.el);
    this.fit();
    await this.spawn(existing);
  }

  /** The session this terminal shows, if any. */
  get sessionId(): number | null {
    return this.handle?.id ?? null;
  }

  private async spawn(existing?: SessionInfo) {
    this.exited = false;
    try {
      const info = existing ?? (await this.backend.spawn({ cols: this.term.cols, rows: this.term.rows }));
      this.handle = await this.backend.attach(info.id, (bytes) => this.term.write(bytes), (exit) => this.ended(exit));
      if (existing) this.redraw();
      this.title ||= this.handle.program.split("/").pop() ?? "shell";
      this.events.onTitle?.(this.title);
      this.events.onStart?.(this.handle);
    } catch (e) {
      this.term.write(`\x1b[31mCould not start the shell: ${String(e)}\x1b[0m\r\n`);
      this.exited = true;
    }
  }

  /**
   * After re-attaching: the replayed output may start mid-screen, so make full-screen programs
   * (vim, htop) draw themselves again. The kernel only signals a size *change*, so nudge it.
   */
  private redraw() {
    const { cols, rows } = this.term;
    this.handle?.resize(cols, Math.max(1, rows - 1));
    setTimeout(() => this.handle?.resize(cols, rows), 60);
  }

  private ended(exit: Exit) {
    this.handle = null;
    this.exited = true;
    const how = exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`;
    this.term.write(`\r\n\x1b[2m[process exited with ${how}. Enter starts a new shell]\x1b[0m\r\n`);
    this.events.onExit?.(exit);
  }

  private async restart() {
    this.term.reset();
    await this.spawn();
  }

  get running() {
    return !this.exited && this.handle !== null;
  }

  fit() {
    if (!this.el.isConnected || this.el.clientWidth === 0) return;
    try {
      this.fitAddon.fit();
    } catch {
      // not laid out yet
    }
  }

  focus() {
    this.term.focus();
  }

  setScheme(scheme: Scheme) {
    this.scheme = scheme;
    this.term.options.theme = xtermTheme(scheme);
    this.el.style.background = scheme.background;
    // Repaint everything with the new colours on the next frame. WebKitGTK otherwise keeps
    // showing the previous theme while the terminal isn't focused (seen with the scheme picker).
    requestAnimationFrame(() => {
      this.term.clearTextureAtlas();
      this.term.refresh(0, this.term.rows - 1);
    });
  }

  setSettings(settings: TerminalConfig) {
    this.settings = settings;
    const o = options(settings, this.scheme);
    for (const key of ["fontFamily", "fontSize", "lineHeight", "cursorStyle", "cursorBlink", "scrollback"] as const) {
      (this.term.options as Record<string, unknown>)[key] = o[key];
    }
    this.fit();
  }

  get fontSize() {
    return this.term.options.fontSize ?? 14;
  }

  set fontSize(size: number) {
    this.term.options.fontSize = Math.min(72, Math.max(6, size));
    this.fit();
  }

  async copy() {
    const text = this.term.getSelection();
    if (text) await this.backend.writeClipboard(text);
  }

  async paste() {
    const text = await this.backend.readClipboard();
    if (text) this.term.paste(text);
  }

  /** The last `n` lines (scrollback and screen) as plain text, trailing blank lines dropped. */
  readLines(n: number): string {
    const b = this.term.buffer.active;
    // Count back from the last line with text (or the cursor line): the rows under it are blank.
    let end = b.baseY + b.cursorY + 1;
    for (let y = b.length - 1; y >= end; y--) {
      if (b.getLine(y)?.translateToString(true)) {
        end = y + 1;
        break;
      }
    }
    const lines: string[] = [];
    for (let y = Math.max(0, end - n); y < end; y++) lines.push(b.getLine(y)?.translateToString(true) ?? "");
    return lines.join("\n").replace(/\s+$/, "");
  }

  /** What is on screen, as plain text (for the agent later). */
  visibleText(): string {
    const b = this.term.buffer.active;
    const lines: string[] = [];
    for (let y = b.viewportY; y < b.viewportY + this.term.rows; y++) lines.push(b.getLine(y)?.translateToString(true) ?? "");
    return lines.join("\n").replace(/\n+$/, "");
  }

  dispose() {
    this.resizeObserver.disconnect();
    this.handle?.kill();
    this.term.dispose();
    this.el.remove();
  }
}
