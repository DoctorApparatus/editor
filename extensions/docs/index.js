// @ts-check
// Built-in extension: the Documents panel. Markdown files from the folders in [docs] dirs
// (editor.toml), rendered or edited as text; Ctrl+S saves. Ctrl+Shift+M shows or hides it.
// Change it: `editor --eject docs`, then edit ~/.config/editor/extensions/docs/.

/** @param {import("../editor-api").EditorApi} editor */
export function activate(editor) {
  const { h } = editor;
  /** @type {{ index: number; label: string; path: string; exists: boolean }[]} */
  let roots = [];
  /** @type {{ root: number; path: string; modified: number; bytes: number }[]} */
  let entries = [];
  /** @type {{ entry: (typeof entries)[number]; text: string; editing: boolean; dirty: boolean } | null} */
  let open = null;

  const filter = h("input.docs-filter", { type: "search", placeholder: "Find a document", oninput: () => renderList() });
  const list = h("div.docs-list");
  const head = h("div.doc-head");
  const view = h("div.doc-view");

  const panel = editor.panels.add({
    id: "main",
    title: "Documents",
    order: 10,
    render(el) {
      el.append(
        h("div.panel-head", null, h("span.panel-title", null, "Documents"), h("div.spacer"), h("button.btn.ghost", { type: "button", title: "Reload the list", onclick: () => void refresh() }, "Reload")),
        h("div.docs-body", null, h("div.docs-side", null, filter, list), h("div.doc", null, head, view)),
      );
    },
    onShow: () => void refresh(),
  });

  editor.commands.add({
    id: "toggle",
    label: "Documents",
    key: "Ctrl+Shift+M",
    run: () => panel.toggle(),
  });

  async function refresh() {
    [roots, entries] = await Promise.all([editor.docs.roots(), editor.docs.list()]);
    renderList();
    if (!open) renderEmpty();
  }

  function renderList() {
    const q = filter.value.trim().toLowerCase();
    const missing = roots.filter((r) => !r.exists);
    const items = entries.filter((e) => !q || e.path.toLowerCase().includes(q));
    const multi = roots.length > 1;
    list.replaceChildren(
      ...items.map((e) =>
        h("button.doc-item", { type: "button", title: e.path, onclick: () => void openDoc(e), dataset: { active: String(open?.entry.path === e.path && open?.entry.root === e.root) } },
          h("span.doc-name", null, (e.path.split("/").pop() ?? e.path).replace(/\.(md|markdown)$/i, "")),
          h("span.doc-path", null, [multi ? roots[e.root]?.label : "", e.path.includes("/") ? e.path.slice(0, e.path.lastIndexOf("/")) : ""].filter(Boolean).join(" / ")))),
      ...(items.length ? [] : [h("div.docs-empty", null, entries.length ? "Nothing matches" : "No markdown files yet")]),
      ...missing.map((r) => h("div.docs-missing", null, `${r.label} doesn't exist`)),
    );
  }

  function renderEmpty() {
    head.replaceChildren();
    const labels = roots.map((r) => r.label).join(", ") || "none";
    view.replaceChildren(h("div.doc-placeholder", null,
      h("p", null, "Pick a document above."),
      h("p.muted", null, `Folders: ${labels}. Change them under [docs] dirs in editor.toml.`)));
  }

  /** @param {(typeof entries)[number]} entry */
  async function openDoc(entry) {
    if (open?.dirty && !confirm("Discard unsaved changes?")) return;
    const text = await editor.docs.read(entry.root, entry.path);
    open = { entry, text, editing: false, dirty: false };
    renderList();
    renderDoc();
  }

  function renderDoc() {
    const o = open;
    if (!o) return renderEmpty();
    const save = h("button.btn.primary", { type: "button", disabled: !o.dirty, onclick: () => void saveDoc() }, "Save");
    head.replaceChildren(
      h("span.doc-title", null, o.entry.path),
      h("div.spacer"),
      h("button.btn", { type: "button", onclick: () => { o.editing = !o.editing; renderDoc(); } }, o.editing ? "Preview" : "Edit"),
      ...(o.editing ? [save] : []),
    );
    if (o.editing) {
      const area = h("textarea.doc-editor", {
        spellcheck: true,
        value: o.text,
        oninput: () => { o.text = area.value; o.dirty = true; save.disabled = false; },
        onkeydown: (/** @type {KeyboardEvent} */ e) => { if (e.ctrlKey && e.key === "s") { e.preventDefault(); void saveDoc(); } },
      });
      view.replaceChildren(area);
      area.focus();
    } else {
      const article = h("article.markdown");
      article.innerHTML = editor.markdown(o.text); // sanitized
      view.replaceChildren(article);
    }
  }

  async function saveDoc() {
    const o = open;
    if (!o) return;
    await editor.docs.write(o.entry.root, o.entry.path, o.text);
    o.dirty = false;
    editor.notify(`Saved ${o.entry.path}`, "ok");
    renderDoc();
  }
}
