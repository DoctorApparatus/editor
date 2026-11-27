// Loads extensions into the page and gives each one its EditorApi (editor-api.d.ts).
//
// Built-in extensions (shipped inside the editor) and yours load the same way: one ES module
// without imports, read as text over IPC and imported from a blob URL (WebKitGTK won't load
// module scripts from a custom scheme). Failures are isolated: a throwing import or activate()
// marks that extension failed and the rest load normally. A marker in sessionStorage catches an
// extension that hung or crashed the page while loading: on the next load it is skipped once.
import type { Backend } from "../backend.ts";
import type { ExtensionInfo } from "../core/types.ts";
import type { EditorApi, LoadResult, PanelHandle, PanelOptions, StatusHandle, StatusOptions, CommandOptions } from "./editor-api";

export type { LoadResult };

const LOADING_KEY = "editor.loadingExtension";
const ACTIVATE_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 10000;

/** What the workspace provides; extensions reach it through their EditorApi. */
export interface Core {
  addPanel(owner: string, panel: PanelOptions): PanelHandle;
  addCommand(owner: string, command: CommandOptions): void;
  bind(key: string, commandId: string): void;
  addStatus(owner: string, item: StatusOptions): StatusHandle;
  layer(owner: string, id: string): HTMLElement;
  api: Pick<EditorApi, "dock" | "events" | "canvas" | "genui" | "terminal" | "config" | "scheme" | "ui" | "markdown" | "h" | "notify" | "mcp" | "clipboard"> & {
    commands: Pick<EditorApi["commands"], "run" | "list">;
  };
}

const disposers: (() => void)[] = [];

/** Runs every extension's onDispose handler (before a reload). */
export function disposeExtensions() {
  for (const d of disposers.splice(0)) {
    try {
      d();
    } catch (e) {
      console.error("extension dispose failed", e);
    }
  }
}

function storageFor(name: string): EditorApi["storage"] {
  const key = (k: string) => `editor.ext.${name}.${k}`;
  return {
    get<T>(k: string): T | null {
      try {
        const raw = localStorage.getItem(key(k));
        return raw === null ? null : (JSON.parse(raw) as T);
      } catch {
        return null;
      }
    },
    set(k: string, value: unknown) {
      try {
        if (value === null || value === undefined) localStorage.removeItem(key(k));
        else localStorage.setItem(key(k), JSON.stringify(value));
      } catch {
        // storage may be unavailable or full
      }
    },
  };
}

function addStyle(name: string, css: string, source: string) {
  const node = document.createElement("style");
  node.dataset.extension = name;
  node.dataset.source = source;
  node.textContent = css;
  document.head.append(node);
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer = 0;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms);
    }),
  ]);
}

/** The JSON-lines client for an extension's background program (see src-tauri/src/process.rs). */
export function processClient(send: (line: string) => void): { api: EditorApi["backend"]; receive(line: string): void } {
  let nextId = 0;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: number }>();
  const handlers = new Map<string, Set<(p: unknown) => void>>();
  return {
    receive(line) {
      let msg: { id?: number; result?: unknown; error?: { message?: string } | string; method?: string; params?: unknown };
      try {
        msg = JSON.parse(line);
      } catch {
        console.warn("background program sent a line that isn't JSON:", line);
        return;
      }
      if (typeof msg.id === "number" && pending.has(msg.id) && !msg.method) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error !== undefined) p.reject(new Error(typeof msg.error === "string" ? msg.error : (msg.error.message ?? "error")));
        else p.resolve(msg.result);
      } else if (typeof msg.method === "string") {
        for (const h of handlers.get(msg.method) ?? []) {
          try {
            h(msg.params);
          } catch (e) {
            console.error(e);
          }
        }
      }
    },
    api: {
      request<T>(method: string, params?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
        const id = ++nextId;
        return new Promise<T>((resolve, reject) => {
          const timer = window.setTimeout(() => {
            pending.delete(id);
            reject(new Error(`${method}: no reply within ${timeoutMs / 1000} s`));
          }, timeoutMs);
          pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
          send(JSON.stringify({ id, method, params: params ?? null }));
        });
      },
      notify(method, params) {
        send(JSON.stringify({ method, params: params ?? null }));
      },
      on(method, handler) {
        if (!handlers.has(method)) handlers.set(method, new Set());
        handlers.get(method)!.add(handler);
        return () => handlers.get(method)?.delete(handler);
      },
    },
  };
}

const noBackend: EditorApi["backend"] = {
  request: () => Promise.reject(new Error("this extension has no background program (process in extension.toml)")),
  notify: () => {
    throw new Error("this extension has no background program (process in extension.toml)");
  },
  on: () => {
    throw new Error("this extension has no background program (process in extension.toml)");
  },
};

async function loadOne(backend: Backend, core: Core, info: ExtensionInfo, skipped: string | null, results: LoadResult[]): Promise<LoadResult> {
  const result: LoadResult = { name: info.name, source: info.source, status: "off", added: [] };
  if (!info.load || !info.manifest) {
    const wanted = info.manifest?.enabled !== false && !info.shadowed;
    const quiet = info.problems.every((p) => p.startsWith("safe mode") || p.startsWith("switched off"));
    if (info.problems.length && wanted && !quiet) {
      result.status = "failed";
      result.error = info.problems.join("; ");
    } else if (info.problems.length) {
      result.error = info.problems.join("; ");
    }
    return result;
  }
  const key = `${info.source}:${info.name}`;
  if (skipped === key) {
    return { ...result, status: "skipped", error: "The editor reloaded while this extension was loading (it may hang or crash). Skipped once; save it again to retry." };
  }
  const m = info.manifest;
  const name = info.name;
  try {
    sessionStorage.setItem(LOADING_KEY, key);
  } catch {
    // ignore
  }
  try {
    for (const file of m.styles) addStyle(name, await backend.readExtensionFile(name, info.source, file), file);
    let backendApi = noBackend;
    if (m.process.length && info.source === "user") {
      const client = processClient((line) => void backend.processSend(name, line).catch((e) => console.error(`${name}:`, e)));
      await backend.processStart(name);
      await backend.processAttach(name, client.receive);
      backendApi = client.api;
      result.added.push(`background program (${m.process.join(" ")})`);
    }
    const code = await backend.readExtensionFile(name, info.source, m.entry);
    const url = URL.createObjectURL(new Blob([`${code}\n//# sourceURL=extension://${name}/${m.entry}`], { type: "text/javascript" }));
    let mod: { activate?: (api: EditorApi) => unknown };
    try {
      mod = await import(/* @vite-ignore */ url);
    } finally {
      URL.revokeObjectURL(url);
    }
    if (typeof mod.activate !== "function") throw new Error(`${m.entry} does not export activate(editor)`);
    const api: EditorApi = {
      ...core.api,
      apiVersion: 2,
      name,
      source: info.source,
      panels: {
        add: (p) => {
          result.added.push(`panel "${p.title}"`);
          return core.addPanel(name, p);
        },
      },
      commands: {
        add: (c) => {
          core.addCommand(name, c);
          result.added.push(`command "${c.label}"${c.key ? ` (${c.key})` : ""}`);
        },
        bind: (k, id) => {
          core.bind(k, id);
          result.added.push(`shortcut ${k} → ${id}`);
        },
        run: core.api.commands.run,
        list: core.api.commands.list,
      },
      status: {
        add: (s) => {
          result.added.push(`status item "${s.id}"`);
          return core.addStatus(name, s);
        },
      },
      layer: (id) => core.layer(name, id),
      docs: {
        roots: () => backend.docRoots(),
        list: () => backend.docs(),
        read: (r, p) => backend.readDoc(r, p),
        write: (r, p, text) => backend.writeDoc(r, p, text),
      },
      extensions: {
        state: () => backend.extensionsState(),
        list: () => backend.extensions() as ReturnType<EditorApi["extensions"]["list"]>,
        results: () => results,
        setEnabled: (n, on) => backend.setExtensionEnabled(n, on),
        eject: (n) => backend.ejectExtension(n),
        reset: (n) => backend.resetExtension(n),
        history: () => backend.extensionHistory(),
        restore: (rev) => backend.restoreSnapshot(rev),
        process: (n) => backend.processInfo(n),
        reload: () => location.reload(),
      },
      backend: backendApi,
      style: (css) => addStyle(name, css, "editor.style()"),
      storage: storageFor(name),
      onDispose: (fn) => void disposers.push(fn),
    };
    await withTimeout(Promise.resolve(mod.activate(Object.freeze(api))), ACTIVATE_TIMEOUT_MS, "activate()");
    result.status = "loaded";
  } catch (e) {
    result.status = "failed";
    result.error = e instanceof Error ? e.message : String(e);
    // Drop its styles so a half-loaded extension doesn't restyle the editor.
    document.querySelectorAll(`style[data-extension="${CSS.escape(name)}"]`).forEach((n) => n.remove());
    console.error(`extension ${name} failed`, e);
  } finally {
    try {
      sessionStorage.removeItem(LOADING_KEY);
    } catch {
      // ignore
    }
  }
  return result;
}

/** Loads every extension (built-ins and yours, by name); never throws. */
export async function loadExtensions(backend: Backend, core: Core): Promise<LoadResult[]> {
  let skipped: string | null = null;
  try {
    skipped = sessionStorage.getItem(LOADING_KEY);
    sessionStorage.removeItem(LOADING_KEY);
  } catch {
    // ignore
  }
  let list: ExtensionInfo[];
  try {
    list = await backend.extensions();
  } catch (e) {
    console.error("listing extensions failed", e);
    return [];
  }
  const results: LoadResult[] = [];
  for (const info of list) results.push(await loadOne(backend, core, info, skipped, results));
  // Background programs of extensions that didn't load this time are stopped.
  const running = results.filter((r) => r.status === "loaded" && r.source === "user").map((r) => r.name);
  void backend.processRetain(running).catch(() => {});
  return results;
}
