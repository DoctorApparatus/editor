// @ts-check
// Example extension: a "Commands" side panel with one button per command. A click types the
// command into the terminal in front and presses Enter. The list is editable and kept in the
// extension's storage. Ctrl+Alt+Q opens the panel.

const DEFAULTS = ["git status", "git log --oneline -10", "just check", "ls -la"];

/** @param {import("../editor-api").EditorApi} editor */
export function activate(editor) {
  const { h } = editor;
  /** @type {string[]} */
  let commands = editor.storage.get("commands") ?? DEFAULTS;

  const panel = editor.panels.add({
    id: "main",
    title: "Commands",
    render(el) {
      const list = h("div.qc-list");
      const input = h("input.qc-input", { type: "text", placeholder: "Add a command and press Enter", spellcheck: false });
      input.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || !input.value.trim()) return;
        commands = [...commands, input.value.trim()];
        input.value = "";
        save();
      });
      const save = () => {
        editor.storage.set("commands", commands);
        draw();
      };
      const draw = () =>
        list.replaceChildren(
          ...commands.map((cmd, i) =>
            h("div.qc-row", null,
              h("button.qc-run", { type: "button", title: `Type "${cmd}" into the terminal`, onclick: () => editor.terminal.paste(`${cmd}\r`) }, cmd),
              h("button.qc-remove", { type: "button", title: "Remove", onclick: () => { commands = commands.filter((_, j) => j !== i); save(); } }, "×"))),
        );
      draw();
      el.append(h("div.panel-head", null, h("span.panel-hint", null, "Click to run in the terminal")), h("div.qc-body", null, list, input));
    },
  });

  editor.commands.add({ id: "open", label: "Show quick commands", key: "Ctrl+Alt+Q", run: () => panel.show() });
}
