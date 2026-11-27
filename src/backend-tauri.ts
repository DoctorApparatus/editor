import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { Backend, PtyHandle } from "./backend.ts";
import type { Exit, McpActivity, SessionInfo } from "./core/types.ts";

export const tauriBackend: Backend = {
  config: () => invoke("get_config"),
  configSet: (table, values) => invoke("config_set", { table, values }),
  envPresent: (name) => invoke("env_present", { name }),
  themes: () => invoke("list_themes"),
  theme: (name) => invoke("read_theme", { name }),
  docRoots: () => invoke("docs_roots"),
  docs: () => invoke("list_docs"),
  readDoc: (root, path) => invoke("read_doc", { root, path }),
  writeDoc: (root, path, text) => invoke("write_doc", { root, path, text }),
  spawn: ({ cols, rows }) => invoke("pty_spawn", { cols, rows }),
  sessions: () => invoke("pty_list"),
  async attach(id, onData, onExit) {
    // Output arrives as raw bytes (an ArrayBuffer per chunk), not JSON.
    const output = new Channel<ArrayBuffer>();
    output.onmessage = (buf) => onData(new Uint8Array(buf));
    const exit = new Channel<Exit>();
    exit.onmessage = onExit;
    const s = await invoke<SessionInfo>("pty_attach", { id, output, exit });
    const quiet = (p: Promise<unknown>) => p.catch(() => {}); // the session may have just ended
    const handle: PtyHandle = {
      ...s,
      write: (data) => void quiet(invoke("pty_write", { id: s.id, data })),
      resize: (c, r) => void quiet(invoke("pty_resize", { id: s.id, cols: c, rows: r })),
      kill: () => void quiet(invoke("pty_kill", { id: s.id })),
    };
    return handle;
  },
  extensionsState: () => invoke("extensions_state"),
  extensions: () => invoke("list_extensions"),
  readExtensionFile: (name, source, path) => invoke("read_extension_file", { name, source, path }),
  setExtensionEnabled: (name, enabled) => invoke("set_extension_enabled", { name, enabled }),
  ejectExtension: (name) => invoke("eject_extension", { name }),
  resetExtension: (name) => invoke("reset_extension", { name }),
  extensionHistory: () => invoke("extension_history"),
  restoreSnapshot: (rev) => invoke("restore_extension_snapshot", { rev }),
  reportExtensionStatus: (results) => invoke("report_extension_status", { results }),
  onExtensionsChanged: (handler) => listen<string[]>("extensions-changed", (e) => handler(e.payload)),
  processStart: (name) => invoke("ext_process_start", { name }),
  async processAttach(name, onLine) {
    const output = new Channel<string>();
    output.onmessage = onLine;
    await invoke("ext_process_attach", { name, output });
  },
  processSend: (name, line) => invoke("ext_process_send", { name, line }),
  processInfo: (name) => invoke("ext_process_info", { name }),
  processRetain: (names) => invoke("ext_process_retain", { names }),
  mcpInfo: () => invoke("mcp_info"),
  onMcpActivity: (handler) => listen<McpActivity>("mcp-activity", (e) => handler(e.payload)),
  onUiRequest: (handler) => listen<{ id: number; method: string; params: Record<string, unknown> }>("mcp-ui", (e) => handler(e.payload.id, e.payload.method, e.payload.params ?? {})),
  uiReply: (id, ok, value) => invoke("mcp_ui_reply", { id, ok, value: value ?? null }),
  onSessionsChanged: (handler) => listen("sessions-changed", () => handler()),
  onConfigChanged: (handler) => listen<string>("config-changed", (e) => handler(e.payload)),
  readClipboard: () => readText(),
  writeClipboard: (text) => writeText(text),
};
