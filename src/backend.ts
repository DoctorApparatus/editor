// Everything the UI needs from outside the page. The app uses the Tauri implementation
// (backend-tauri.ts); Storybook uses a fake (stories/support/fake-backend.ts).
import type {
  ConfigView, DocEntry, DocRoot, Exit, ExtensionInfo, ExtensionSource, ExtensionsState, McpActivity, McpInfo, ProcessInfo, SessionInfo, Snapshot, ThemeEntry,
} from "./core/types.ts";

export interface PtyHandle {
  readonly id: number;
  readonly program: string;
  readonly cwd: string;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface Backend {
  config(): Promise<ConfigView>;
  /** Sets keys of one config table; null removes a key. Rejects invalid values with the reason. */
  configSet(table: string, values: Record<string, unknown>): Promise<ConfigView>;
  envPresent(name: string): Promise<boolean>;
  themes(): Promise<ThemeEntry[]>;
  theme(name: string): Promise<string>;
  docRoots(): Promise<DocRoot[]>;
  docs(): Promise<DocEntry[]>;
  readDoc(root: number, path: string): Promise<string>;
  writeDoc(root: number, path: string, text: string): Promise<void>;
  /** Starts the shell in a new pseudo-terminal of the given size (attach to see it). */
  spawn(size: { cols: number; rows: number }): Promise<SessionInfo>;
  /**
   * Connects to a running shell: onData first gets its recent output, then live output. Rejects
   * when the session has ended. After a page reload, attaching again takes the shell over.
   */
  attach(id: number, onData: (bytes: Uint8Array) => void, onExit: (exit: Exit) => void): Promise<PtyHandle>;
  /** Shells that are still running (oldest first), e.g. from before a reload. */
  sessions(): Promise<SessionInfo[]>;
  extensionsState(): Promise<ExtensionsState>;
  extensions(): Promise<ExtensionInfo[]>;
  /** A text file of an extension (its entry script, stylesheets), built-in or from your folder. */
  readExtensionFile(name: string, source: ExtensionSource, path: string): Promise<string>;
  setExtensionEnabled(name: string, enabled: boolean): Promise<void>;
  ejectExtension(name: string): Promise<string>;
  resetExtension(name: string): Promise<void>;
  extensionHistory(): Promise<Snapshot[]>;
  restoreSnapshot(rev: string): Promise<void>;
  /** Saves this load's results to <extensions>/.status.json (agents read it from the terminal). */
  reportExtensionStatus(results: unknown[]): Promise<void>;
  /** Files in the extensions folder changed (the app reloads the UI). Returns an unsubscribe. */
  onExtensionsChanged(handler: (names: string[]) => void): Promise<() => void>;
  /** Starts or keeps an extension's background program; true when it (re)started. */
  processStart(name: string): Promise<boolean>;
  /** Receives the program's output lines (buffered ones first). */
  processAttach(name: string, onLine: (line: string) => void): Promise<void>;
  processSend(name: string, line: string): Promise<void>;
  processInfo(name: string): Promise<ProcessInfo | null>;
  /** Stops the programs of extensions not named here. */
  processRetain(names: string[]): Promise<void>;
  /** The MCP server: address, settings, recent tool calls. */
  mcpInfo(): Promise<McpInfo>;
  /** Every tool call an MCP client makes. */
  onMcpActivity(handler: (a: McpActivity) => void): Promise<() => void>;
  /** Requests from the MCP server that only the page can answer (canvas, commands, the screen). */
  onUiRequest(handler: (id: number, method: string, params: Record<string, unknown>) => void): Promise<() => void>;
  uiReply(id: number, ok: boolean, value: unknown): Promise<void>;
  /** A terminal was started outside the page (an MCP client): open a tab for it. */
  onSessionsChanged(handler: () => void): Promise<() => void>;
  /** editor.toml was changed outside the page (an MCP client). */
  onConfigChanged(handler: (table: string) => void): Promise<() => void>;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
}
