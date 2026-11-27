// Shapes the Rust side sends (see src-tauri/src/config.rs, docs.rs, themes.rs, pty.rs).

export type CursorStyle = "block" | "bar" | "underline";
export type Provider = "openai" | "anthropic";

export interface TerminalConfig {
  scheme: string;
  /** "scheme" (window follows the terminal colours) or a UI kit palette id. */
  chrome: string;
  "font-family": string;
  "font-size": number;
  "line-height": number;
  shell: string | null;
  args: string[];
  cwd: string | null;
  "cursor-style": CursorStyle;
  "cursor-blink": boolean;
  scrollback: number;
}

export interface AgentConfig {
  name: string;
  provider: Provider;
  model: string;
  "base-url": string;
  "key-env": string;
  "system-prompt": string;
  temperature: number;
  "max-tokens": number;
  "read-terminal": boolean;
  "write-terminal": boolean;
}

export interface Config {
  terminal: TerminalConfig;
  agent: AgentConfig;
  docs: { dirs: string[] };
  voice: { enabled: boolean };
  extensions: { disabled: string[] };
  mcp: { enabled: boolean; port: number; "require-token": boolean; "allow-terminal-input": boolean };
}

export interface ConfigView {
  config: Config;
  path: string;
  exists: boolean;
  problems: string[];
  providers: Provider[];
  cursorStyles: CursorStyle[];
}

export interface ThemeEntry {
  name: string;
  source: "built-in" | "ghostty" | "user";
}

export interface DocRoot {
  index: number;
  label: string;
  path: string;
  exists: boolean;
}

export interface DocEntry {
  root: number;
  path: string;
  modified: number;
  bytes: number;
}

/** A running shell, owned by the Rust side: it outlives page reloads. */
export interface SessionInfo {
  id: number;
  program: string;
  cwd: string;
  cols: number;
  rows: number;
}

export interface ExtensionManifest {
  name: string;
  version: string;
  description: string;
  entry: string;
  styles: string[];
  enabled: boolean;
  process: string[];
}

export type ExtensionSource = "builtin" | "user";

export interface ExtensionInfo {
  name: string;
  source: ExtensionSource;
  /** Your extensions' folder; null for built-ins. */
  dir: string | null;
  manifest: ExtensionManifest | null;
  /** Enabled, no problems, not switched off by safe mode or a copy. */
  load: boolean;
  problems: string[];
  /** A built-in with this name exists. */
  builtin: boolean;
  /** A built-in replaced by your copy. */
  shadowed: boolean;
}

export interface ProcessInfo {
  running: boolean;
  pid: number | null;
  exit: string | null;
  stderr: string[];
}

export interface ExtensionsState {
  dir: string;
  safe: boolean;
  /** The folder is a git repo (snapshots and restore work). */
  git: boolean;
}

export interface Snapshot {
  rev: string;
  /** Unix seconds. */
  time: number;
  message: string;
}

export interface McpActivity {
  time: number;
  client: string;
  tool: string;
  ok: boolean;
  ms: number;
  summary: string;
}

export interface McpInfo {
  enabled: boolean;
  url: string | null;
  tokenFile: string;
  requireToken: boolean;
  allowTerminalInput: boolean;
  stdioCommand: string;
  activity: McpActivity[];
  error: string | null;
}

export interface Exit {
  id: number;
  code: number;
  signal: string | null;
}
