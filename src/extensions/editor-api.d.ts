// editor extension API, version 2.
//
// Everything you see in the editor except the terminal itself is an extension written against
// this API: Documents, Canvas, Agent settings, Voice, the scheme picker and the Extensions
// manager are built-in extensions. Copy one into your folder with `editor --eject <name>` (or
// "Edit a copy" in the Extensions panel); your copy replaces the built-in.
//
// An extension is a folder in ~/.config/editor/extensions/<name>/ with:
//   extension.toml   name, version, description, entry = "index.js", styles = ["style.css"],
//                    enabled, process = ["node", "server.mjs"] (optional background program)
//   index.js         ONE ES module, no imports: export function activate(editor: EditorApi) {...}
//   style.css        optional; use the theme tokens (var(--fg), var(--focus), ...)
//
// Saving any file in the folder reloads the editor's UI within a second; shells and background
// programs keep running and reconnect. A failing extension is switched off for that load; the
// result of every load is written to .status.json in the folder. Every change is snapshotted in
// the folder's git repo. `editor --safe` starts with only the built-ins as shipped.
//
// The editor writes this file into the extensions folder as editor-api.d.ts. In index.js:
//   // @ts-check
//   /** @param {import("../editor-api").EditorApi} editor */

export interface EditorApi {
  readonly apiVersion: 2;
  /** This extension's folder name. */
  readonly name: string;
  /** "builtin" (shipped inside the editor) or "user" (your folder). */
  readonly source: "builtin" | "user";

  /**
   * Panels in the four docks around the terminal: "left", "right" (default), "top" or "bottom".
   * Each dock shows its panels as tabs; a dock with no panels takes no space. Use them for
   * sidebars, toolbars (top, header: false), consoles and logs (bottom), anything.
   */
  readonly panels: {
    add(panel: PanelOptions): PanelHandle;
  };
  /** The docks. Panel ids are "<extension>.<id>" (e.g. "docs.main"); any extension's panel works. */
  readonly dock: {
    /** Brings a panel to the front of its dock and opens the dock. */
    show(panelId: string): void;
    /** Closes the panel's dock if that panel is in front. */
    hide(panelId: string): void;
    /** Opens or closes a dock (default "right"); without `open` it toggles. */
    toggle(open?: boolean, side?: Side): void;
    /** The panel in front of a dock (default "right"), or null when it is closed or empty. */
    shown(side?: Side): string | null;
    /** Moves a panel to another dock and shows it there. Remembered across restarts. */
    move(panelId: string, side: Side): void;
    /** Sets a dock's size in pixels (width for left/right, height for top/bottom). Remembered. */
    resize(side: Side, size: number): void;
    /** Every dock: open or not, size, panel in front, its panels in tab order. */
    layout(): DockLayout[];
  };
  /** Commands and shortcuts. */
  readonly commands: {
    /**
     * Adds "<extension>.<id>". Shortcuts: Ctrl+Shift+<key>, Ctrl+Alt+<key>, Ctrl+, / Ctrl+. or
     * Ctrl+F1..F12. Plain Ctrl+<letter> belongs to the shell. A clash fails the load.
     */
    add(command: CommandOptions): void;
    /** Points a shortcut at any command, replacing what it did before (rebinding is allowed). */
    bind(key: string, commandId: string): void;
    /** Runs a command: built-in ("new-tab", "close-tab", "next-tab", "prev-tab", "copy", "paste", "toggle-dock" (right), "toggle-left", "toggle-top", "toggle-bottom", "focus-terminal", "font-bigger", "font-smaller", "font-reset", "reload-ui", "extensions") or "<extension>.<id>". */
    run(id: string): void;
    list(): { id: string; label: string; key: string }[];
  };
  /** Items in the status bar: "left" (after the voice bar) or "right" (default). Lower order first. */
  readonly status: {
    add(item: StatusOptions): StatusHandle;
  };
  /** A layer above the window for popovers, drawers and dialogs. Removed on reload. */
  layer(id: string): HTMLElement;
  /** Events between extensions and the core. Built-in events: "scheme:changed" (Scheme), "canvas:show" (UiNode), "tab:changed" (). */
  readonly events: {
    on(event: string, handler: (payload: unknown) => void): () => void;
    /** Returns how many handlers got it. */
    emit(event: string, payload?: unknown): number;
  };
  /** The generative-UI canvas: shown by whichever extension handles "canvas:show" (built-in: canvas). */
  readonly canvas: {
    /** Validates the spec, then shows it. Returns the problems (nothing is shown if there are any). */
    show(spec: UiNode | string): { path: string; message: string }[];
    onAction(handler: (action: string) => void): void;
    /** Called by the extension that renders the canvas when a button is pressed. */
    action(action: string): void;
  };
  /** Generative-UI building blocks (for the extension that renders specs, or your own panels). */
  readonly genui: {
    validate(spec: unknown): { path: string; message: string }[];
    parse(text: string): { spec: UiNode | null; problems: { path: string; message: string }[] };
    render(spec: UiNode, onAction: (action: string) => void): HTMLElement;
    readonly examples: Readonly<Record<string, UiNode>>;
  };
  /** The terminal in front. */
  readonly terminal: {
    visibleText(): string;
    /** Types text into the shell, like pasting. Include "\r" to press Enter. */
    paste(text: string): void;
    newTab(): Promise<void>;
    /** The xterm.js Terminal in front (full access; its API may change between xterm versions). */
    raw(): unknown;
  };
  /** Markdown documents from [docs] dirs in editor.toml. */
  readonly docs: {
    roots(): Promise<{ index: number; label: string; path: string; exists: boolean }[]>;
    list(): Promise<{ root: number; path: string; modified: number; bytes: number }[]>;
    read(root: number, path: string): Promise<string>;
    write(root: number, path: string, text: string): Promise<void>;
  };
  /** editor.toml. */
  readonly config: {
    get(): ConfigView;
    /** Sets keys of one table ("agent", "terminal", "docs", "voice", "extensions"); null removes a key. Rejects invalid values with the reason. */
    set(table: string, values: Record<string, unknown>): Promise<ConfigView>;
    /** Whether an environment variable is set (never its value). */
    envPresent(name: string): Promise<boolean>;
  };
  /** Colour schemes (Ghostty format). */
  readonly scheme: {
    current(): Scheme;
    list(): Promise<{ name: string; source: "built-in" | "ghostty" | "user" }[]>;
    load(name: string): Promise<Scheme>;
    /** Shows a scheme without saving it; null goes back to the current one. */
    preview(scheme: Scheme | null): void;
    /** Switches and saves it in editor.toml. */
    set(name: string): Promise<void>;
  };
  /** Extension management (what the built-in Extensions panel uses). */
  readonly extensions: {
    state(): Promise<{ dir: string; safe: boolean; git: boolean }>;
    list(): Promise<ExtensionInfo[]>;
    /** This load's results. */
    results(): readonly LoadResult[];
    setEnabled(name: string, enabled: boolean): Promise<void>;
    /** Copies a built-in into your folder; returns the folder. */
    eject(name: string): Promise<string>;
    /** Deletes your copy of a built-in. */
    reset(name: string): Promise<void>;
    history(): Promise<{ rev: string; time: number; message: string }[]>;
    restore(rev: string): Promise<void>;
    process(name: string): Promise<{ running: boolean; pid: number | null; exit: string | null; stderr: string[] } | null>;
    reload(): void;
  };
  readonly clipboard: {
    read(): Promise<string>;
    write(text: string): Promise<void>;
  };
  /** The editor's MCP server (coding assistants and agents connect to it). */
  readonly mcp: {
    info(): Promise<{ enabled: boolean; url: string | null; tokenFile: string; requireToken: boolean; allowTerminalInput: boolean; stdioCommand: string; activity: McpActivity[]; error: string | null }>;
    /** Every tool call a client makes. */
    onActivity(handler: (a: McpActivity) => void): () => void;
  };
  /** This extension's background program (process in extension.toml). Throws if it has none. */
  readonly backend: {
    /** Sends {"id","method","params"} and resolves with the reply's result (rejects with its error). */
    request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
    /** Sends {"method","params"} without waiting for a reply. */
    notify(method: string, params?: unknown): void;
    /** Messages the program sends on its own: {"method","params"}. */
    on(method: string, handler: (params: unknown) => void): () => void;
  };
  /** The shared UI kit (same components as the dock and the desktop shell). */
  readonly ui: UiKit;
  /** Markdown to sanitized HTML (safe for innerHTML). */
  markdown(text: string): string;
  /** document.createElement with classes, attributes, listeners and children: h("div.card", { onclick }, "text"). */
  h<K extends keyof HTMLElementTagNameMap>(spec: K | `${K}.${string}`, attrs?: Record<string, unknown> | null, ...children: (Node | string | null | undefined | false)[]): HTMLElementTagNameMap[K];
  /** Adds CSS (in addition to the styles listed in extension.toml). */
  style(css: string): void;
  /** JSON values kept across reloads and restarts, private to this extension. */
  readonly storage: {
    get<T = unknown>(key: string): T | null;
    set(key: string, value: unknown): void;
  };
  notify(message: string, tone?: "info" | "ok" | "error"): void;
  /** Called when the UI unloads (before a reload): stop timers, close sockets. */
  onDispose(handler: () => void): void;
}

export interface McpActivity {
  /** Unix seconds. */
  time: number;
  client: string;
  tool: string;
  ok: boolean;
  ms: number;
  summary: string;
}

export type Side = "left" | "right" | "top" | "bottom";

export interface PanelOptions {
  /** Unique within the extension; the panel id is "<extension>.<id>". */
  id: string;
  title: string;
  /** Which dock (default "right"). A panel the user moved stays where they put it. */
  side?: Side;
  /** The dock's size in pixels when the user hasn't sized it: width for left/right, height for top/bottom. */
  size?: number;
  /** Tab position within its dock, lower first (built-ins: docs 10, canvas 20, extensions 90; default 50). */
  order?: number;
  /** false: no tab strip while this is the only panel in its dock (toolbars, status strips). Default true. */
  header?: boolean;
  /** Builds the panel into `el` (called once, when the panel is first shown). */
  render(el: HTMLElement): void;
  /** Each time the panel comes into view. */
  onShow?(): void;
  /** Each time it leaves view (another tab in front, or its dock closed). */
  onHide?(): void;
}

export interface PanelHandle {
  readonly id: string;
  /** The dock it is in now. */
  readonly side: Side;
  show(): void;
  hide(): void;
  /** Shows it, or closes its dock if it is already in front. */
  toggle(): void;
  shown(): boolean;
  setTitle(title: string): void;
  move(side: Side): void;
  remove(): void;
}

export interface DockLayout {
  side: Side;
  open: boolean;
  size: number;
  front: string | null;
  panels: { id: string; title: string; extension: string }[];
}

export interface CommandOptions {
  id: string;
  label: string;
  key?: string;
  run(): void | Promise<void>;
}

export interface StatusOptions {
  id: string;
  text: string;
  title?: string;
  side?: "left" | "right";
  order?: number;
  onClick?(): void;
}

export interface StatusHandle {
  readonly el: HTMLElement;
  set(text: string, title?: string): void;
  remove(): void;
}

export interface Scheme {
  name: string;
  background: string;
  foreground: string;
  cursor: string;
  cursorText: string;
  selectionBackground: string;
  selectionForeground: string | null;
  palette: string[];
}

export interface UiNode {
  type: string;
  props?: Record<string, unknown>;
  children?: UiNode[];
  text?: string;
  variant?: string;
  label?: string;
  action?: string;
  gap?: number;
}

export interface ConfigView {
  config: Record<string, Record<string, unknown>>;
  path: string;
  exists: boolean;
  problems: string[];
  providers: string[];
  cursorStyles: string[];
}

export interface ExtensionInfo {
  name: string;
  source: "builtin" | "user";
  dir: string | null;
  manifest: { name: string; version: string; description: string; entry: string; styles: string[]; enabled: boolean; process: string[] } | null;
  load: boolean;
  problems: string[];
  /** A built-in with this name exists (for a user entry: it's a changed copy). */
  builtin: boolean;
  /** A built-in replaced by your copy. */
  shadowed: boolean;
}

export interface LoadResult {
  name: string;
  source: "builtin" | "user";
  status: "loaded" | "failed" | "skipped" | "off";
  error?: string;
  added: string[];
}

export interface UiComponent {
  (props?: Record<string, unknown>): { el: HTMLElement; set(props: Record<string, unknown>): unknown };
  readonly defaults: Record<string, unknown>;
}

export interface UiKit {
  readonly atoms: Readonly<Record<string, UiComponent>>;
  readonly molecules: Readonly<Record<string, UiComponent>>;
}
