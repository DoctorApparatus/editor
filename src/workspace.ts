// The core window. It owns only what everything else stands on: terminal tabs, four docks
// (left, right, top, bottom) and the status bar as empty slots, commands and shortcuts, notifications, colour schemes,
// and the extension loader. Every panel, button and popover you see beyond that comes from an
// extension: the built-in ones (docs, canvas, agent-settings, voice, scheme-picker,
// extensions-manager) or yours, and yours can replace any built-in.
import * as kit from "@apparatus/ui-kit";
import type { Backend } from "./backend.ts";
import { applyChrome } from "./chrome.ts";
import { EXAMPLES, parseSpec, validate, type UiNode } from "./core/genui.ts";
import { addBinding, clearExtraBindings, commandFor, parseShortcut, rebind, bindings, shortcutFor, type BuiltinCommand, type Command } from "./core/keymap.ts";
import { parseScheme, type Scheme } from "./core/scheme.ts";
import type { ConfigView } from "./core/types.ts";
import { createDocks, isSide } from "./docks.ts";
import { h } from "./dom.ts";
import type { EditorApi } from "./extensions/editor-api";
import { disposeExtensions, loadExtensions, type Core, type LoadResult } from "./extensions/host.ts";
import { KIT_TYPES, markdown, renderNode } from "./genui-render.ts";
import { TerminalTabs } from "./terminal/tabs.ts";

const FALLBACK_SCHEME = "background = #16181a\nforeground = #e6e4dc\ncursor-color = #ff8a00\n";

export interface Workspace {
  el: HTMLElement;
  tabs: TerminalTabs;
  extensions: LoadResult[];
  run(command: Command): void;
  notify(message: string, tone?: "info" | "ok" | "error"): void;
  /** The API as a built-in extension sees it (handy from the devtools console). */
  api: Core["api"];
  /** Removes the window-level listeners and ends every terminal. */
  dispose(): void;
}

export interface WorkspaceOptions {
  /** What to do when extension files change (default: reload the page). */
  onExtensionsChanged?: () => void;
}

export async function createWorkspace(backend: Backend, root: HTMLElement, options: WorkspaceOptions = {}): Promise<Workspace> {
  let view: ConfigView = await backend.config();
  const t = view.config.terminal;
  let scheme: Scheme;
  try {
    scheme = parseScheme(t.scheme, await backend.theme(t.scheme));
  } catch {
    scheme = parseScheme("Fallback", FALLBACK_SCHEME);
    view.problems.push(`terminal.scheme "${t.scheme}" not found, using a fallback`);
  }
  applyChrome(t.chrome, scheme);
  const tabs = new TerminalTabs(backend, t, scheme);

  // --- events ------------------------------------------------------------------------------------
  const handlers = new Map<string, Set<(p: unknown) => void>>();
  const events: EditorApi["events"] = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
      return () => handlers.get(event)?.delete(handler);
    },
    emit(event, payload) {
      const set = handlers.get(event);
      for (const h of set ?? []) {
        try {
          h(payload);
        } catch (e) {
          console.error(`handler for ${event} failed`, e);
        }
      }
      return set?.size ?? 0;
    },
  };
  tabs.onChange = () => events.emit("tab:changed");

  // --- docks ------------------------------------------------------------------------------------
  // The grid's columns and rows are theirs to size.
  const app = h("div.app");
  const docks = createDocks(app, () => requestAnimationFrame(() => tabs.fitAll()), () => tabs.current?.focus());

  // --- status bar, layers, notifications ---------------------------------------------------------
  const statusLeft = h("div.status-side.left");
  const statusRight = h("div.status-side.right");
  const problems = h("button.status-item.problems", { type: "button", hidden: true, onclick: () => notify(view.problems.join("\n"), "error") });
  const extProblems = h("button.status-item.problems", { type: "button", hidden: true, onclick: () => run("extensions") });
  const showProblems = () => {
    problems.hidden = !view.problems.length;
    problems.textContent = `${view.problems.length} config ${view.problems.length === 1 ? "problem" : "problems"}`;
    problems.title = view.problems.join("\n");
  };
  showProblems();
  const status = h("footer.statusbar", null, statusLeft, h("div.spacer"), statusRight, extProblems, problems);
  const layers = h("div.layers");
  const toast = h("div.toast", { role: "status", "aria-live": "polite", hidden: true });
  let toastTimer = 0;
  function notify(message: string, tone: "info" | "ok" | "error" = "info") {
    toast.textContent = message;
    toast.dataset.tone = tone;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (toast.hidden = true), tone === "error" ? 8000 : 4000);
  }

  app.append(tabs.el, ...docks.elements, status, layers, toast);
  root.replaceChildren(app);

  // --- schemes and config ------------------------------------------------------------------------
  function applyScheme(s: Scheme) {
    tabs.setScheme(s);
    applyChrome(view.config.terminal.chrome, s);
  }
  const schemeApi: EditorApi["scheme"] = {
    current: () => ({ ...scheme, palette: [...scheme.palette] }),
    list: () => backend.themes(),
    load: async (name) => parseScheme(name, await backend.theme(name)),
    preview: (s) => applyScheme(s ?? scheme),
    async set(name) {
      const s = parseScheme(name, await backend.theme(name));
      scheme = s;
      applyScheme(s);
      view = await backend.configSet("terminal", { scheme: name });
      events.emit("scheme:changed", schemeApi.current());
    },
  };
  const configApi: EditorApi["config"] = {
    get: () => structuredClone(view) as unknown as ReturnType<EditorApi["config"]["get"]>,
    async set(table, values) {
      view = await backend.configSet(table, values);
      showProblems();
      if (table === "terminal") {
        tabs.setSettings(view.config.terminal);
        applyChrome(view.config.terminal.chrome, scheme);
      }
      events.emit("config:changed", { table });
      return structuredClone(view) as unknown as ReturnType<EditorApi["config"]["get"]>;
    },
    envPresent: (name) => backend.envPresent(name),
  };

  // --- commands ----------------------------------------------------------------------------------
  const extensionCommands = new Map<string, { label: string; run: () => void | Promise<void> }>();
  const defaultFont = t["font-size"];
  const builtin: Record<BuiltinCommand, () => void> = {
    copy: () => void tabs.current?.copy(),
    paste: () => void tabs.current?.paste(),
    "new-tab": () => void tabs.add(),
    "close-tab": () => tabs.close(),
    "next-tab": () => tabs.step(1),
    "prev-tab": () => tabs.step(-1),
    "toggle-dock": () => docks.toggle("right"),
    "toggle-left": () => docks.toggle("left"),
    "toggle-top": () => docks.toggle("top"),
    "toggle-bottom": () => docks.toggle("bottom"),
    extensions: () => {
      const id = "extensions-manager.main";
      if (!docks.has(id)) return notify("The extensions manager is off. In a terminal: editor --list-extensions", "error");
      if (docks.isShown(id)) docks.hide(id);
      else docks.show(id);
    },
    "reload-ui": () => location.reload(),
    "focus-terminal": () => tabs.current?.focus(),
    "font-bigger": () => (tabs.fontSize = tabs.fontSize + 1),
    "font-smaller": () => (tabs.fontSize = tabs.fontSize - 1),
    "font-reset": () => (tabs.fontSize = defaultFont),
  };
  function run(command: Command) {
    const fn = (builtin as Record<string, () => void>)[command] ?? extensionCommands.get(command)?.run;
    if (!fn) return notify(`No command "${command}"`, "error");
    Promise.resolve()
      .then(fn)
      .catch((e) => notify(`${command} failed: ${e}`, "error"));
  }

  const listeners = new AbortController();
  window.addEventListener("keydown", (e) => {
    const command = commandFor(e);
    if (!command) return;
    // Inside text fields, copy/paste are the field's own.
    const field = e.target instanceof HTMLElement && e.target.closest("input, textarea, select") && !e.target.closest(".terminal-view");
    if (field && (command === "copy" || command === "paste")) return;
    e.preventDefault();
    e.stopPropagation();
    run(command);
  }, { capture: true, signal: listeners.signal });
  window.addEventListener("resize", () => docks.apply(), { signal: listeners.signal });

  // Shells survive page reloads (extensions changed, dev edits): reconnect to them first.
  docks.apply();
  if ((await tabs.restore().catch(() => 0)) === 0) await tabs.add();

  // --- the core API extensions build on ----------------------------------------------------------
  const canvasActions: ((a: string) => void)[] = [];
  const core: Core = {
    addPanel(owner, p) {
      const id = docks.add(owner, p);
      return {
        id,
        get side() {
          return docks.sideOf(id) ?? "right";
        },
        show: () => docks.show(id),
        hide: () => docks.hide(id),
        toggle: () => (docks.isShown(id) ? docks.hide(id) : docks.show(id)),
        shown: () => docks.isShown(id),
        setTitle: (title) => docks.setTitle(id, title),
        move: (side) => docks.move(id, side),
        remove: () => docks.remove(id),
      };
    },
    addCommand(owner, c) {
      const id = `${owner}.${c.id}`;
      if (extensionCommands.has(id)) throw new Error(`command "${c.id}" is added twice`);
      if (c.key) addBinding(parseShortcut(c.key, id, `${c.label} (${owner})`));
      extensionCommands.set(id, { label: c.label, run: c.run });
    },
    bind(key, commandId) {
      rebind(parseShortcut(key, commandId, extensionCommands.get(commandId)?.label ?? commandId));
    },
    addStatus(owner, item) {
      const el = h("button.status-item", { type: "button", title: item.title ?? `${item.id} (${owner})`, dataset: { extension: owner, order: String(item.order ?? 50) }, onclick: () => item.onClick?.() }, item.text);
      const side = item.side === "left" ? statusLeft : statusRight;
      const after = [...side.children].find((c) => Number((c as HTMLElement).dataset.order) > (item.order ?? 50));
      side.insertBefore(el, after ?? null);
      return {
        el,
        set(text, title) {
          el.textContent = text;
          if (title !== undefined) el.title = title;
        },
        remove: () => el.remove(),
      };
    },
    layer(owner, id) {
      const key = `${owner}.${id}`;
      const existing = layers.querySelector<HTMLElement>(`[data-layer="${CSS.escape(key)}"]`);
      if (existing) return existing;
      const el = h("div.layer", { dataset: { layer: key, extension: owner } });
      layers.append(el);
      return el;
    },
    api: {
      dock: {
        show: (id) => docks.show(id),
        hide: (id) => docks.hide(id),
        toggle: (open, side = "right") => docks.toggle(side, open),
        shown: (side = "right") => docks.shown(side),
        move: (id, side) => docks.move(id, side),
        resize: (side, size) => docks.resize(side, size),
        layout: () => docks.layout(),
      },
      events,
      canvas: {
        show(spec) {
          const parsed = typeof spec === "string" ? parseSpec(spec, KIT_TYPES) : { spec, problems: validate(spec, KIT_TYPES) };
          if (parsed.problems.length || !parsed.spec) return parsed.problems;
          if (events.emit("canvas:show", parsed.spec) === 0) notify("No canvas is loaded (the built-in canvas extension is off).", "error");
          return [];
        },
        onAction: (fn) => void canvasActions.push(fn),
        action: (a) => {
          for (const fn of canvasActions) {
            try {
              fn(a);
            } catch (e) {
              console.error(e);
            }
          }
        },
      },
      genui: {
        validate: (spec) => validate(spec, KIT_TYPES),
        parse: (text) => parseSpec(text, KIT_TYPES),
        render: (spec, onAction) => renderNode(spec as UiNode, onAction),
        examples: EXAMPLES,
      },
      terminal: {
        visibleText: () => tabs.current?.visibleText() ?? "",
        paste: (text) => tabs.current?.term.paste(text),
        newTab: async () => void (await tabs.add()),
        raw: () => tabs.current?.term ?? null,
      },
      config: configApi,
      scheme: schemeApi,
      ui: { atoms: kit.atoms, molecules: kit.molecules },
      clipboard: { read: () => backend.readClipboard(), write: (text) => backend.writeClipboard(text) },
      mcp: {
        info: () => backend.mcpInfo(),
        onActivity: (fn) => events.on("mcp:activity", fn as (p: unknown) => void),
      },
      markdown,
      h,
      notify,
      commands: {
        run,
        list: () => [
          ...Object.keys(builtin).map((id) => ({ id, label: bindings().find((b) => b.command === id)?.label ?? id, key: shortcutFor(id) })),
          ...[...extensionCommands].map(([id, c]) => ({ id, label: c.label, key: shortcutFor(id) })),
        ],
      },
    },
  };

  clearExtraBindings();
  disposeExtensions();
  docks.hold(true);
  const results = await loadExtensions(backend, core).finally(() => docks.hold(false));
  void backend.reportExtensionStatus(results).catch(() => {});
  const failed = results.filter((r) => r.status === "failed" || r.status === "skipped");
  extProblems.hidden = !failed.length;
  extProblems.textContent = `${failed.length} extension ${failed.length === 1 ? "problem" : "problems"}`;
  extProblems.title = failed.map((r) => `${r.name}: ${r.error}`).join("\n");
  if (failed.length) notify(`${failed.map((r) => r.name).join(", ")} failed to load. Details: Extensions panel (${shortcutFor("extensions")}).`, "error");

  // --- the MCP server's side channel ------------------------------------------------------------
  // Tools that need the page (canvas, commands, the visible screen) arrive as requests.
  const uiMethods: Record<string, (p: Record<string, unknown>) => unknown> = {
    "terminal.front": () => tabs.current?.sessionId ?? null,
    "terminal.read": (p) => {
      const view = tabs.byId(Number(p.session));
      if (!view) throw new Error(`no tab shows terminal ${p.session}`);
      return view.readLines(Number(p.lines) || 80);
    },
    "canvas.show": (p) => core.api.canvas.show(p.spec as UiNode),
    notify: (p) => notify(String(p.message), (p.tone as "info" | "ok" | "error") ?? "info"),
    "commands.list": () => core.api.commands.list(),
    "commands.run": (p) => {
      const id = String(p.id);
      if (!core.api.commands.list().some((c) => c.id === id)) throw new Error(`no command "${id}" (see commands_list)`);
      run(id);
      return true;
    },
    "scheme.set": (p) => schemeApi.set(String(p.name)),
    "panels.layout": () => docks.layout(),
    "panels.place": (p) => {
      const id = String(p.panel);
      if (!docks.has(id)) throw new Error(`no panel "${id}" (see editor_state: panels)`);
      if (p.side !== undefined && p.side !== null) {
        if (!isSide(p.side)) throw new Error(`side must be "left", "right", "top" or "bottom"`);
        docks.move(id, p.side);
      }
      if (p.size !== undefined && p.size !== null) docks.resize(docks.sideOf(id)!, Number(p.size));
      if (p.open === false) docks.hide(id);
      else docks.show(id);
      return docks.layout();
    },
  };
  const unlisteners: (() => void)[] = [];
  const listen = async (p: Promise<() => void>) => {
    try {
      unlisteners.push(await p);
    } catch {
      // not available (Storybook without these events)
    }
  };
  await listen(backend.onUiRequest(async (id, method, params) => {
    try {
      const fn = uiMethods[method];
      if (!fn) throw new Error(`unknown page method ${method}`);
      await backend.uiReply(id, true, (await fn(params)) ?? null);
    } catch (e) {
      await backend.uiReply(id, false, e instanceof Error ? e.message : String(e)).catch(() => {});
    }
  }));
  await listen(backend.onSessionsChanged(() => void tabs.sync()));
  await listen(backend.onConfigChanged(async (table) => {
    view = await backend.config();
    showProblems();
    if (table === "terminal") {
      tabs.setSettings(view.config.terminal);
      applyChrome(view.config.terminal.chrome, scheme);
    }
    events.emit("config:changed", { table });
  }));
  await listen(backend.onMcpActivity((a) => events.emit("mcp:activity", a)));

  let unlisten: (() => void) | null = null;
  unlisten = await backend.onExtensionsChanged(options.onExtensionsChanged ?? (() => location.reload())).catch(() => null);
  window.addEventListener("pagehide", () => disposeExtensions(), { signal: listeners.signal });

  const dispose = () => {
    listeners.abort();
    unlisten?.();
    for (const u of unlisteners) u();
    disposeExtensions();
    clearExtraBindings();
    tabs.dispose();
    app.remove();
  };
  return { el: app, tabs, extensions: results, run, notify, api: core.api, dispose };
}
