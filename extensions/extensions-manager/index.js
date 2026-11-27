// @ts-check
// Built-in extension: the Extensions panel (Ctrl+Shift+E). Lists built-in and your extensions,
// whether they loaded and why not; switches them on or off; "Edit a copy" ejects a built-in into
// your folder, "Use built-in" deletes your copy; shows background-program output and the folder's
// snapshots with Restore.

const LABEL = { loaded: "Loaded", failed: "Failed", skipped: "Skipped", off: "Off" };

/** @param {import("../editor-api").EditorApi} editor */
export function activate(editor) {
  const { h } = editor;
  const body = h("div.ext-body");

  const panel = editor.panels.add({
    id: "main",
    title: "Extensions",
    order: 90,
    render(el) {
      el.append(
        h("div.panel-head", null, h("span.panel-title", null, "Extensions"), h("div.spacer"),
          h("button.btn.ghost", { type: "button", title: "Reload the UI (shells keep running)", onclick: () => editor.extensions.reload() }, "Reload")),
        body,
      );
    },
    onShow: () => void refresh(),
  });
  void panel;

  async function refresh() {
    const [state, list, history] = await Promise.all([
      editor.extensions.state(),
      editor.extensions.list(),
      editor.extensions.history().catch(() => []),
    ]);
    const results = editor.extensions.results();
    const processes = new Map();
    for (const e of list) if (e.manifest?.process.length && e.source === "user") processes.set(e.name, await editor.extensions.process(e.name));

    /** @param {import("../editor-api").ExtensionInfo} info */
    const item = (info) => {
      const r = results.find((x) => x.name === info.name && x.source === info.source);
      const status = r?.status ?? (info.load ? "loaded" : "off");
      const enabled = info.source === "builtin" ? !info.problems.some((p) => p.startsWith("switched off")) && (info.manifest?.enabled ?? false) : (info.manifest?.enabled ?? false);
      const toggle = h("input", {
        type: "checkbox", checked: enabled, disabled: !info.manifest || info.shadowed || state.safe,
        title: info.source === "builtin" ? "On or off (saved in editor.toml under [extensions] disabled)" : "On or off (saved in its extension.toml)",
        onchange: async (/** @type {Event} */ e) => {
          try {
            await editor.extensions.setEnabled(info.name, /** @type {HTMLInputElement} */ (e.target).checked);
            // Built-ins are switched in editor.toml, which isn't watched: reload to apply.
            if (info.source === "builtin") editor.extensions.reload();
          } catch (err) {
            editor.notify(String(err), "error");
          }
        },
      });
      const tag = info.source === "builtin" ? (info.shadowed ? "built-in, replaced by your copy" : "built-in") : info.builtin ? "your copy" : "yours";
      const actions = [];
      if (info.source === "builtin" && !info.shadowed && !state.safe) {
        actions.push(h("button.btn.ghost", { type: "button", title: "Copy it into your extensions folder to change it", onclick: () => void eject(info.name) }, "Edit a copy"));
      }
      if (info.source === "user" && info.builtin) {
        actions.push(h("button.btn.ghost", { type: "button", title: "Delete your copy; the built-in loads again (the copy stays in the snapshots)", onclick: () => void reset(info.name) }, "Use built-in"));
      }
      const proc = processes.get(info.name);
      const error = r?.error ?? (info.problems.length && !info.shadowed ? info.problems.join("; ") : "");
      return h("div.ext-item", { dataset: { status: info.shadowed ? "replaced" : status } },
        h("div.ext-row", null, toggle,
          h("span.ext-name", null, info.name),
          info.manifest ? h("span.ext-version", null, info.manifest.version) : null,
          h("span.ext-tag", null, tag),
          h("div.spacer"),
          info.shadowed ? null : h(`span.ext-status.status-${status}`, null, /** @type {Record<string,string>} */ (LABEL)[status] ?? status)),
        info.manifest?.description ? h("div.ext-desc", null, info.manifest.description) : null,
        r?.added.length ? h("div.ext-added", null, `Adds ${r.added.join(", ")}`) : null,
        error ? h("div.ext-error", null, error) : null,
        proc ? h("details.ext-process", null,
          h("summary", null, proc.running ? `Background program running (pid ${proc.pid})` : `Background program stopped: ${proc.exit ?? "not running"}`),
          h("pre.ext-stderr", null, proc.stderr.length ? proc.stderr.join("\n") : "(no output on stderr)")) : null,
        actions.length ? h("div.ext-actions", null, ...actions) : null);
    };

    const yours = list.filter((e) => e.source === "user");
    const builtins = list.filter((e) => e.source === "builtin");
    body.replaceChildren(
      ...(state.safe ? [h("div.ext-banner", null, "Safe mode: only the built-in extensions as shipped are loaded. Restart without --safe to load yours.")] : []),
      h("div.ext-folder", null, h("code", null, state.dir), h("button.btn.ghost", { type: "button", onclick: () => openTerminal(state.dir) }, "Open in terminal")),
      h("div.ext-section", null, "Yours"),
      ...(yours.length ? yours.map(item) : [h("div.ext-empty", null,
        h("p", null, "None yet."),
        h("p.muted", null, "Ask an agent in the terminal to write one (it finds the instructions in AGENTS.md in this folder), or press \u201cEdit a copy\u201d on a built-in."))]),
      h("div.ext-section", null, "Built-in"),
      ...builtins.map(item),
      state.git
        ? h("details.ext-history", null, h("summary", null, `Snapshots (${history.length})`),
          ...history.map((s, i) => h("div.ext-snap", null,
            h("span.ext-snap-time", null, new Date(s.time * 1000).toLocaleString()),
            h("span.ext-snap-msg", null, s.message),
            i === 0 ? h("span.ext-snap-now", null, "current") : h("button.btn.ghost", { type: "button", onclick: () => void restore(s) }, "Restore"))))
        : h("div.ext-note", null, "Install git to get automatic snapshots and undo."),
    );
  }

  /** @param {string} dir */
  function openTerminal(dir) {
    void editor.terminal.newTab().then(() => editor.terminal.paste(`cd '${dir.replace(/'/g, "'\\''")}'\r`));
  }

  /** @param {string} name */
  async function eject(name) {
    try {
      const dir = await editor.extensions.eject(name);
      editor.notify(`Copied to ${dir}. Your copy loads now; edit it there.`, "ok");
    } catch (e) {
      editor.notify(String(e), "error");
    }
  }

  /** @param {string} name */
  async function reset(name) {
    if (!confirm(`Delete your copy of ${name} and use the built-in again? The copy stays in the snapshots.`)) return;
    try {
      await editor.extensions.reset(name);
    } catch (e) {
      editor.notify(String(e), "error");
    }
  }

  /** @param {{ rev: string; time: number; message: string }} s */
  async function restore(s) {
    if (!confirm(`Put the extensions folder back to "${s.message}" (${new Date(s.time * 1000).toLocaleString()})? The current state stays in the snapshots.`)) return;
    try {
      await editor.extensions.restore(s.rev);
    } catch (e) {
      editor.notify(String(e), "error");
    }
  }
}
