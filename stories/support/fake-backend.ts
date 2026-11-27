/*
 * A Backend without Tauri, for Storybook: the built-in schemes (read from src-tauri/themes),
 * sample documents in memory, and a tiny pretend shell so the terminal has something to talk to.
 */
import { action } from "storybook/actions";
import type { Backend, PtyHandle } from "../../src/backend.ts";
import type { Config, ConfigView, DocEntry, Exit, ExtensionInfo, McpActivity, SessionInfo } from "../../src/core/types.ts";

const themeFiles = import.meta.glob("../../src-tauri/themes/*", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
export const THEMES = Object.fromEntries(Object.entries(themeFiles).map(([path, text]) => [decodeURIComponent(path.split("/").pop()!), text]));

export const DEFAULT_CONFIG: Config = {
  terminal: {
    scheme: "Clinical Dark", chrome: "scheme", "font-family": "\"JetBrains Mono\", monospace", "font-size": 14, "line-height": 1.15,
    shell: null, args: [], cwd: null, "cursor-style": "block", "cursor-blink": true, scrollback: 10000,
  },
  agent: {
    name: "Assistant", provider: "openai", model: "llama3.1:8b", "base-url": "http://localhost:11434/v1", "key-env": "",
    "system-prompt": "You are a concise assistant inside a terminal editor.", temperature: 0.4, "max-tokens": 2048, "read-terminal": true, "write-terminal": false,
  },
  docs: { dirs: ["~/Notes"] },
  voice: { enabled: false },
  extensions: { disabled: [] },
  mcp: { enabled: true, port: 7437, "require-token": true, "allow-terminal-input": true },
};

/** Lets a story simulate MCP tool calls arriving. */
export const fakeMcp: { emit: (a: McpActivity) => void } = { emit: () => {} };

const DOCS: Record<string, string> = {
  "Welcome.md": "# Welcome\n\nThis is a **sample** document from the fake backend.\n\n- The terminal is on the left\n- Documents and the canvas are on the right\n\n```sh\njust dev\n```\n\n> Edit with the Edit button; Ctrl+S saves.\n\n| Key | Does |\n|---|---|\n| Ctrl+Shift+K | Colour scheme |\n| Ctrl+, | Agent settings |\n",
  "projects/Roadmap.md": "# Roadmap\n\n1. Voice input\n2. Agent backend\n3. Generative UI from the agent\n",
  "journal/2026-11-27.md": "# 27 November\n\nStarted the editor.\n",
};

const PROMPT = "\x1b[38;5;208m~/demo\x1b[0m $ ";
const COMMANDS: Record<string, () => string> = {
  help: () => "commands: help, colors, ls, clear, echo TEXT\r\n",
  ls: () => "\x1b[1;34mnotes\x1b[0m  \x1b[1;34msrc\x1b[0m  Cargo.toml  README.md  justfile\r\n",
  colors: () =>
    [0, 1].map((b) => [...Array(8).keys()].map((i) => `\x1b[${b ? 100 + i : 40 + i}m   \x1b[0m`).join("")).join("\r\n") +
    "\r\n\x1b[1mbold\x1b[0m \x1b[3mitalic\x1b[0m \x1b[4munderline\x1b[0m \x1b[31mred\x1b[0m \x1b[32mgreen\x1b[0m \x1b[33myellow\x1b[0m \x1b[34mblue\x1b[0m \x1b[35mmagenta\x1b[0m \x1b[36mcyan\x1b[0m\r\n",
};

export interface FakeOptions {
  config?: Partial<Config>;
  problems?: string[];
  docs?: Record<string, string>;
  /** Lines the pretend shell prints first. */
  banner?: string;
  /** Your extensions by folder name: their extension.toml fields and files. */
  extensions?: Record<string, FakeExtension>;
  /** Built-in extensions (default: none; stories pass BUILTIN_EXTENSIONS). */
  builtins?: Record<string, FakeExtension>;
  safe?: boolean;
  /** Tool calls already in the MCP log. */
  mcpActivity?: McpActivity[];
}

export interface FakeExtension {
  description?: string;
  enabled?: boolean;
  entry?: string;
  styles?: string[];
  process?: string[];
  files: Record<string, string>;
  /** Problems the Rust side would report (bad manifest, missing files). */
  problems?: string[];
  /** A fake background program: answers requests (throw to reply with an error). */
  respond?: (method: string, params: unknown) => unknown;
}

export function createFakeBackend(opts: FakeOptions = {}): Backend {
  let config: Config = { ...DEFAULT_CONFIG, ...opts.config, terminal: { ...DEFAULT_CONFIG.terminal, ...opts.config?.terminal } };
  const docs = new Map(Object.entries(opts.docs ?? DOCS));
  const modified = new Map([...docs.keys()].map((k, i) => [k, 1764000000 - i * 3600]));
  const view = (): ConfigView => ({ config, path: "~/.config/editor/editor.toml", exists: true, problems: opts.problems ?? [], providers: ["openai", "anthropic"], cursorStyles: ["block", "bar", "underline"] });
  const extensions: Record<string, FakeExtension> = Object.fromEntries(Object.entries(opts.extensions ?? {}).map(([k, v]) => [k, { ...v, files: { ...v.files } }]));
  const builtins: Record<string, FakeExtension> = opts.builtins ?? {};
  const programs = new Map<string, (line: string) => void>();
  const mcpListeners = new Set<(a: McpActivity) => void>();
  fakeMcp.emit = (a) => mcpListeners.forEach((l) => l(a));
  let nextId = 0;
  interface FakeShell { info: SessionInfo; history: string; line: string; out: ((t: string) => void) | null; exit: ((e: Exit) => void) | null }
  const shells = new Map<number, FakeShell>();

  return {
    config: async () => view(),
    configSet: async (table, values) => {
      action("config set")(table, values);
      if (table === "agent" && values.model === "") throw new Error("config: agent.model is empty");
      const current = (config as unknown as Record<string, Record<string, unknown>>)[table];
      if (!current) throw new Error(`config: no table [${table}]`);
      config = { ...config, [table]: { ...current, ...values } };
      return view();
    },
    envPresent: async (name) => name === "ANTHROPIC_API_KEY",
    themes: async () => Object.keys(THEMES).sort().map((name) => ({ name, source: "built-in" as const })),
    theme: async (name) => {
      if (!(name in THEMES)) throw new Error(`no colour scheme named "${name}"`);
      return THEMES[name];
    },
    docRoots: async () => [{ index: 0, label: "~/Notes", path: "/home/you/Notes", exists: true }],
    docs: async () => [...docs.keys()].map((path): DocEntry => ({ root: 0, path, modified: modified.get(path)!, bytes: docs.get(path)!.length })),
    readDoc: async (_root, path) => docs.get(path) ?? Promise.reject(new Error(`${path} not found`)),
    writeDoc: async (_root, path, text) => {
      action("write doc")(path, text.length);
      docs.set(path, text);
    },
    async spawn({ cols, rows }) {
      const id = ++nextId;
      const info: SessionInfo = { id, program: "/bin/fake-sh", cwd: "/home/you/demo", cols, rows };
      shells.set(id, { info, history: (opts.banner ?? "Storybook: a pretend shell (try help, colors, ls)\r\n") + PROMPT, line: "", out: null, exit: null });
      return info;
    },
    sessions: async () => [...shells.values()].map((s) => s.info),
    async attach(id, onData, onExit) {
      const sh = shells.get(id);
      if (!sh) throw new Error(`terminal ${id} is not running`);
      const enc = new TextEncoder();
      sh.out = (text: string) => {
        sh.history += text;
        onData(enc.encode(text));
      };
      sh.exit = onExit;
      const replay = sh.history;
      setTimeout(() => onData(enc.encode(replay)), 0);
      const out = (text: string) => sh.out?.(text);
      const handle: PtyHandle = {
        id, program: sh.info.program, cwd: sh.info.cwd,
        write(data) {
          for (const ch of data) {
            if (ch === "\r") {
              const [cmd, ...rest] = sh.line.trim().split(" ");
              out("\r\n");
              sh.line = "";
              if (cmd === "exit") {
                shells.delete(id);
                return sh.exit?.({ id, code: 0, signal: null });
              }
              if (cmd === "clear") out("\x1b[2J\x1b[H");
              else if (cmd === "echo") out(rest.join(" ") + "\r\n");
              else if (cmd) out(COMMANDS[cmd]?.() ?? `fake-sh: ${cmd}: command not found\r\n`);
              out(PROMPT);
            } else if (ch === "\x7f") {
              if (sh.line) { sh.line = sh.line.slice(0, -1); out("\b \b"); }
            } else if (ch >= " ") {
              sh.line += ch;
              out(ch);
            }
          }
        },
        resize: (cols, rows) => action("pty resize")(cols, rows),
        kill: () => {
          action("pty kill")(id);
          shells.delete(id);
        },
      };
      return handle;
    },
    extensionsState: async () => ({ dir: "/home/you/.config/editor/extensions", safe: !!opts.safe, git: true }),
    extensions: async () => {
      const info = (name: string, e: FakeExtension, source: "builtin" | "user"): ExtensionInfo => {
        const enabled = e.enabled !== false;
        const problems = [...(e.problems ?? [])];
        let load = enabled;
        let shadowed = false;
        if (source === "user" && opts.safe && enabled) problems.push("safe mode: your extensions are off (started with --safe)");
        if (source === "builtin" && name in extensions && !opts.safe) shadowed = true;
        if (source === "builtin" && !opts.safe && config.extensions.disabled.includes(name)) problems.push("switched off in editor.toml ([extensions] disabled)");
        load = load && problems.length === 0 && !shadowed;
        return {
          name, source, dir: source === "user" ? `/home/you/.config/editor/extensions/${name}` : null,
          manifest: { name, version: "1.0.0", description: e.description ?? "", entry: e.entry ?? "index.js", styles: e.styles ?? [], enabled, process: e.process ?? [] },
          load, problems, builtin: name in builtins, shadowed,
        };
      };
      return [
        ...Object.entries(builtins).map(([n, e]) => info(n, e, "builtin")),
        ...Object.entries(extensions).map(([n, e]) => info(n, e, "user")),
      ].sort((a, b) => a.name.localeCompare(b.name) || (a.source === "user" ? 1 : -1));
    },
    readExtensionFile: async (name, source, path) => {
      const text = (source === "builtin" ? builtins : extensions)[name]?.files[path];
      if (text === undefined) throw new Error(`${name}: ${path} is not a file in the extension's folder`);
      return text;
    },
    ejectExtension: async (name) => {
      action("eject")(name);
      if (!builtins[name]) throw new Error(`no built-in extension "${name}"`);
      if (extensions[name]) throw new Error(`${name} already exists`);
      extensions[name] = structuredClone(builtins[name]);
      return `/home/you/.config/editor/extensions/${name}`;
    },
    resetExtension: async (name) => {
      action("reset")(name);
      delete extensions[name];
    },
    processStart: async (name) => {
      action("process start")(name);
      return true;
    },
    processAttach: async (name, onLine) => {
      programs.set(name, onLine);
    },
    processSend: async (name, line) => {
      const ext = extensions[name];
      const onLine = programs.get(name);
      if (!ext?.respond || !onLine) return;
      const msg = JSON.parse(line) as { id?: number; method: string; params: unknown };
      if (msg.id === undefined) return;
      try {
        const result = ext.respond(msg.method, msg.params);
        setTimeout(() => onLine(JSON.stringify({ id: msg.id, result })), 30);
      } catch (e) {
        setTimeout(() => onLine(JSON.stringify({ id: msg.id, error: { message: String(e) } })), 30);
      }
    },
    processInfo: async (name) => (extensions[name]?.process?.length ? { running: true, pid: 4242, exit: null, stderr: [`${name}: fake background program (Storybook)`] } : null),
    processRetain: async (names) => action("process retain")(names),
    setExtensionEnabled: async (name, enabled) => {
      action("set extension enabled")(name, enabled);
      if (extensions[name]) extensions[name].enabled = enabled;
      else if (builtins[name]) {
        const d = config.extensions.disabled.filter((n) => n !== name);
        config = { ...config, extensions: { disabled: enabled ? d : [...d, name] } };
      }
    },
    extensionHistory: async () => [
      { rev: "c0ffee1234567", time: 1764248000, message: "Changed quick-commands" },
      { rev: "beef12345678a", time: 1764247000, message: "Added quick-commands" },
      { rev: "abc1234567890", time: 1764246000, message: "Editor started" },
    ],
    restoreSnapshot: async (rev) => action("restore snapshot")(rev),
    reportExtensionStatus: async (results) => action("extension status")(results),
    onExtensionsChanged: async () => () => {},
    mcpInfo: async () => ({
      enabled: true, url: "http://127.0.0.1:7437/mcp", tokenFile: "/home/you/.config/editor/mcp-token", requireToken: true,
      allowTerminalInput: config.mcp?.["allow-terminal-input"] ?? true, stdioCommand: "editor --mcp", error: null,
      activity: opts.mcpActivity ?? [],
    }),
    onMcpActivity: async (handler) => {
      mcpListeners.add(handler);
      return () => mcpListeners.delete(handler);
    },
    onUiRequest: async () => () => {},
    uiReply: async () => {},
    onSessionsChanged: async () => () => {},
    onConfigChanged: async () => () => {},
    readClipboard: async () => "pasted from the fake clipboard",
    writeClipboard: async (text) => action("copy")(text),
  };
}
