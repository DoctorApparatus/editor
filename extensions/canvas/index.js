// @ts-check
// Built-in extension: the Canvas panel. Shows generative-UI specs sent with editor.canvas.show()
// (by any extension, later the agent). Pick an example or paste a spec to try one.
// Ctrl+Shift+U shows or hides it.

/** @param {import("../editor-api").EditorApi} editor */
export function activate(editor) {
  const { h } = editor;
  const names = Object.keys(editor.genui.examples);
  const select = h("select.canvas-examples", { onchange: () => show(editor.genui.examples[select.value]) }, ...names.map((n) => h("option", { value: n }, n)));
  const source = h("textarea.canvas-source", { spellcheck: false, placeholder: "Paste a UI spec (JSON)" });
  const problems = h("div.canvas-problems");
  const log = h("div.canvas-log", { "aria-live": "polite" });
  const stage = h("div.canvas-stage");
  /** @type {import("../editor-api").UiNode | null} */
  let pendingSpec = editor.genui.examples[names[0]] ?? null;

  const panel = editor.panels.add({
    id: "main",
    title: "Canvas",
    order: 20,
    render(el) {
      el.append(
        h("div.panel-head", null, h("span.panel-title", null, "Canvas"), h("span.panel-hint", null, "UI the agent creates appears here"), h("div.spacer"), select),
        stage, log,
        h("details.canvas-spec", null, h("summary", null, "Spec"), source,
          h("div.row", null, h("button.btn", { type: "button", onclick: () => renderText(source.value) }, "Render"), problems)),
      );
      if (pendingSpec) show(pendingSpec);
    },
  });

  editor.commands.add({
    id: "toggle",
    label: "Canvas",
    key: "Ctrl+Shift+U",
    run: () => panel.toggle(),
  });

  // editor.canvas.show() from anywhere lands here (it has already been validated).
  editor.events.on("canvas:show", (spec) => {
    pendingSpec = /** @type {import("../editor-api").UiNode} */ (spec);
    panel.show();
    show(pendingSpec);
  });

  /** @param {import("../editor-api").UiNode} spec */
  function show(spec) {
    source.value = JSON.stringify(spec, null, 2);
    problems.replaceChildren();
    stage.replaceChildren(editor.genui.render(spec, (action) => {
      log.textContent = `Action: ${action}`;
      editor.canvas.action(action);
    }));
    log.textContent = "";
  }

  /** @param {string} text */
  function renderText(text) {
    const r = editor.genui.parse(text);
    problems.replaceChildren(...r.problems.map((p) => h("div", null, `${p.path}: ${p.message}`)));
    if (r.spec) show(r.spec);
  }
}
