// @ts-check
// Example extension with a background program (server.mjs, Node): a "Git" side panel with the
// branch, changed files and recent commits of a folder. The program polls git every 2 s and sends
// "changed" messages; the panel asks for the status directly when it opens. Ctrl+Alt+G opens it.

/** @typedef {{ dir: string; repo: boolean; branch?: string; error?: string; changes?: { code: string; path: string }[]; commits?: { hash: string; subject: string; when: string }[] }} Status */

/** @param {import("../editor-api").EditorApi} editor */
export function activate(editor) {
  const { h } = editor;
  /** @type {string} */
  let dir = editor.storage.get("dir") ?? "";
  const input = h("input.git-dir", { type: "text", value: dir, placeholder: "/path/to/a/repository", spellcheck: false });
  const body = h("div.git-body");

  input.addEventListener("change", () => {
    dir = input.value.trim();
    editor.storage.set("dir", dir);
    void watch();
  });

  const panel = editor.panels.add({
    id: "main",
    title: "Git",
    order: 30,
    render(el) {
      el.append(h("div.panel-head", null, input), body);
      void watch();
    },
    onShow: () => {
      if (!dir) input.focus();
    },
  });
  editor.commands.add({ id: "open", label: "Git panel", key: "Ctrl+Alt+G", run: () => panel.show() });
  editor.backend.on("changed", (s) => draw(/** @type {Status} */ (s)));

  async function watch() {
    if (!dir) return void body.replaceChildren(h("p.muted", null, "Enter a folder above."));
    await editor.backend.request("watch", { dir });
    draw(await editor.backend.request("status", { dir }));
  }

  /** @param {Status} s */
  function draw(s) {
    if (s.dir !== dir) return;
    if (!s.repo) return void body.replaceChildren(h("div.ext-error", null, s.error ?? "not a git repository"));
    body.replaceChildren(
      h("div.git-branch", null, s.branch ?? ""),
      h("div.git-section", null, `Changes (${s.changes?.length ?? 0})`),
      ...(s.changes?.length ? s.changes.map((c) => h("div.git-change", null, h("code.git-code", null, c.code), h("span", null, c.path))) : [h("p.muted", null, "Clean")]),
      h("div.git-section", null, "Recent commits"),
      ...(s.commits ?? []).map((c) => h("div.git-commit", null, h("code.git-code", null, c.hash), h("span.git-subject", null, c.subject), h("span.muted", null, c.when))),
    );
  }
}
