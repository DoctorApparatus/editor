// @ts-check
// Built-in extension: the colour scheme picker (Ctrl+Shift+K, or click the scheme name in the
// status bar). Arrows preview live, Enter keeps the scheme (saved in editor.toml), Escape goes back.

/** @param {import("../editor-api").EditorApi} editor */
export function activate(editor) {
  const { h } = editor;
  /** @type {{ name: string; source: string }[]} */
  let entries = [];
  /** @type {typeof entries} */
  let shown = [];
  let index = 0;
  /** @type {Map<string, import("../editor-api").Scheme>} */
  const cache = new Map();

  const input = h("input.picker-filter", { type: "text", placeholder: "Filter schemes", spellcheck: false, oninput: () => render(0), onkeydown: (/** @type {KeyboardEvent} */ e) => key(e) });
  const list = h("div.picker-list", { role: "listbox" });
  const swatches = h("div.picker-swatches");
  const popover = h("div.popover.scheme-picker", { hidden: true, role: "dialog", "aria-label": "Colour scheme" }, input, swatches, list);
  editor.layer("popover").append(popover);

  const status = editor.status.add({ id: "scheme", text: editor.scheme.current().name, title: "Colour scheme (Ctrl+Shift+K)", order: 80, onClick: () => toggle() });
  editor.events.on("scheme:changed", (s) => status.set(/** @type {import("../editor-api").Scheme} */ (s).name));
  editor.commands.add({ id: "open", label: "Colour scheme", key: "Ctrl+Shift+K", run: () => toggle() });

  const outside = (/** @type {PointerEvent} */ e) => {
    if (!popover.hidden && !popover.contains(/** @type {Node} */ (e.target)) && e.target !== status.el) hide(true);
  };
  window.addEventListener("pointerdown", outside);
  editor.onDispose(() => window.removeEventListener("pointerdown", outside));

  async function toggle() {
    if (!popover.hidden) return hide(true);
    const current = editor.scheme.current();
    cache.set(current.name, current);
    entries = await editor.scheme.list();
    popover.hidden = false;
    input.value = "";
    render(Math.max(0, entries.findIndex((e) => e.name === current.name)));
    input.focus();
  }

  /** @param {boolean} revert */
  function hide(revert) {
    if (popover.hidden) return;
    popover.hidden = true;
    if (revert) editor.scheme.preview(null);
  }

  /** @param {string} name */
  async function load(name) {
    const hit = cache.get(name);
    if (hit) return hit;
    const s = await editor.scheme.load(name);
    cache.set(name, s);
    return s;
  }

  /** @param {number} start */
  function render(start) {
    const q = input.value.trim().toLowerCase();
    shown = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries;
    list.replaceChildren(
      ...shown.map((e, i) =>
        h("div.picker-item", { role: "option", onmousemove: () => i !== index && void highlight(i), onclick: () => void choose() },
          h("span.picker-name", null, e.name),
          e.source !== "built-in" ? h("span.picker-source", null, e.source) : null)),
    );
    if (!shown.length) list.append(h("div.picker-empty", null, "No scheme matches"));
    void highlight(Math.min(start, shown.length - 1));
  }

  /** @param {number} i */
  async function highlight(i) {
    if (i < 0) return;
    index = i;
    list.querySelectorAll(".picker-item").forEach((el, j) => el.classList.toggle("active", j === i));
    list.children[i]?.scrollIntoView({ block: "nearest" });
    const entry = shown[i];
    if (!entry) return;
    try {
      const s = await load(entry.name);
      if (shown[index] !== entry) return; // moved on meanwhile
      swatches.replaceChildren(...s.palette.map((c) => h("span", { style: `background:${c}` })));
      swatches.style.background = s.background;
      editor.scheme.preview(s);
    } catch (e) {
      swatches.replaceChildren(h("span.picker-error", null, String(e)));
    }
  }

  async function choose() {
    const entry = shown[index];
    if (!entry) return;
    hide(false);
    await editor.scheme.set(entry.name);
    editor.commands.run("focus-terminal");
  }

  /** @param {KeyboardEvent} e */
  function key(e) {
    /** @type {Record<string, number>} */
    const moves = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 };
    if (e.key in moves) {
      e.preventDefault();
      if (shown.length) void highlight(Math.max(0, Math.min(shown.length - 1, index + moves[e.key])));
    } else if (e.key === "Enter") {
      e.preventDefault();
      void choose();
    } else if (e.key === "Escape") {
      e.preventDefault();
      hide(true);
    }
  }
}
