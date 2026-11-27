// Terminal tabs: a strip of tab buttons over a stack of TerminalViews, one visible at a time.
import type { Backend } from "../backend.ts";
import type { Scheme } from "../core/scheme.ts";
import type { SessionInfo, TerminalConfig } from "../core/types.ts";
import { TerminalView } from "./terminal-view.ts";

interface Tab {
  view: TerminalView;
  button: HTMLButtonElement;
}

const ACTIVE_KEY = "editor.activeSession";

export class TerminalTabs {
  readonly el: HTMLElement;
  private readonly strip: HTMLElement;
  private readonly stack: HTMLElement;
  private tabs: Tab[] = [];
  private active = -1;
  onChange?: () => void;

  private readonly backend: Backend;
  private settings: TerminalConfig;
  private scheme: Scheme;

  constructor(backend: Backend, settings: TerminalConfig, scheme: Scheme) {
    this.backend = backend;
    this.settings = settings;
    this.scheme = scheme;
    this.el = document.createElement("section");
    this.el.className = "terminal-area";
    this.strip = document.createElement("div");
    this.strip.className = "tab-strip";
    this.strip.setAttribute("role", "tablist");
    const add = document.createElement("button");
    add.className = "tab-add";
    add.type = "button";
    add.title = "New tab (Ctrl+Shift+T)";
    add.textContent = "+";
    add.addEventListener("click", () => void this.add());
    this.strip.append(add);
    this.stack = document.createElement("div");
    this.stack.className = "terminal-stack";
    this.el.append(this.strip, this.stack);
  }

  get current(): TerminalView | null {
    return this.tabs[this.active]?.view ?? null;
  }

  get count() {
    return this.tabs.length;
  }

  /** Opens a tab for every shell still running (after a page reload); returns how many. */
  async restore(): Promise<number> {
    const running = await this.backend.sessions();
    for (const s of running) await this.add(s);
    let wanted = NaN;
    try {
      wanted = Number(sessionStorage.getItem(ACTIVE_KEY));
    } catch {
      // storage may be unavailable
    }
    const index = this.tabs.findIndex((t) => t.view.sessionId === wanted);
    if (index >= 0) this.select(index);
    return running.length;
  }

  /** The tab showing a session. */
  byId(id: number): TerminalView | null {
    return this.tabs.find((t) => t.view.sessionId === id)?.view ?? null;
  }

  /** Opens tabs for running sessions that have none (started by an MCP client). */
  async sync(): Promise<void> {
    for (const s of await this.backend.sessions()) {
      if (!this.byId(s.id)) await this.add(s);
    }
  }

  async add(existing?: SessionInfo): Promise<TerminalView> {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tab";
    button.setAttribute("role", "tab");
    const label = document.createElement("span");
    label.className = "tab-label";
    label.textContent = "shell";
    const close = document.createElement("span");
    close.className = "tab-close";
    close.textContent = "×";
    close.title = "Close tab (Ctrl+Shift+W)";
    button.append(label, close);
    const view = new TerminalView(this.backend, this.settings, this.scheme, {
      onTitle: (t) => {
        label.textContent = t;
        button.title = t;
      },
    });
    const tab: Tab = { view, button };
    button.addEventListener("click", (e) => {
      if (e.target === close) this.close(this.tabs.indexOf(tab));
      else this.select(this.tabs.indexOf(tab));
    });
    button.addEventListener("auxclick", (e) => e.button === 1 && this.close(this.tabs.indexOf(tab)));
    this.strip.insertBefore(button, this.strip.lastElementChild);
    this.stack.append(view.el);
    this.tabs.push(tab);
    this.select(this.tabs.length - 1);
    await view.start(existing);
    view.focus();
    this.remember();
    return view;
  }

  select(index: number) {
    if (index < 0 || index >= this.tabs.length) return;
    this.active = index;
    this.tabs.forEach((t, i) => {
      const on = i === index;
      t.button.classList.toggle("active", on);
      t.button.setAttribute("aria-selected", String(on));
      t.view.el.hidden = !on;
    });
    this.el.classList.toggle("single", this.tabs.length < 2);
    requestAnimationFrame(() => {
      this.current?.fit();
      this.current?.focus();
    });
    this.remember();
    this.onChange?.();
  }

  /** Which shell is in front, so a reload comes back to it. */
  private remember() {
    try {
      const id = this.current?.sessionId;
      if (id != null) sessionStorage.setItem(ACTIVE_KEY, String(id));
    } catch {
      // storage may be unavailable
    }
  }

  step(by: number) {
    if (this.tabs.length) this.select((this.active + by + this.tabs.length) % this.tabs.length);
  }

  /** Closes a tab; closing the last one opens a fresh shell, so there's always a terminal. */
  close(index = this.active) {
    const tab = this.tabs[index];
    if (!tab) return;
    tab.view.dispose();
    tab.button.remove();
    this.tabs.splice(index, 1);
    if (!this.tabs.length) {
      void this.add();
      return;
    }
    this.select(Math.min(index, this.tabs.length - 1));
  }

  setScheme(scheme: Scheme) {
    this.scheme = scheme;
    for (const t of this.tabs) t.view.setScheme(scheme);
  }

  setSettings(settings: TerminalConfig) {
    this.settings = settings;
    for (const t of this.tabs) t.view.setSettings(settings);
  }

  dispose() {
    for (const t of this.tabs) t.view.dispose();
    this.tabs = [];
  }

  fitAll() {
    this.current?.fit();
  }

  set fontSize(size: number) {
    for (const t of this.tabs) t.view.fontSize = size;
  }

  get fontSize() {
    return this.current?.fontSize ?? this.settings["font-size"];
  }
}
