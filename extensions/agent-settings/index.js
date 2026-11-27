// @ts-check
// Built-in extension: the agent settings drawer (Ctrl+,) and the "Agent: <name>" status item.
// Saves the [agent] table of editor.toml. The agent itself isn't connected yet.

const PROVIDER_LABELS = { openai: "OpenAI-compatible", anthropic: "Anthropic" };
const PRESETS = [
  { label: "Ollama (local)", agent: { provider: "openai", "base-url": "http://localhost:11434/v1", model: "llama3.1:8b", "key-env": "" } },
  { label: "OpenAI", agent: { provider: "openai", "base-url": "https://api.openai.com/v1", model: "gpt-5", "key-env": "OPENAI_API_KEY" } },
  { label: "Anthropic", agent: { provider: "anthropic", "base-url": "", model: "claude-sonnet-5-5", "key-env": "ANTHROPIC_API_KEY" } },
];

/** @param {import("../editor-api").EditorApi} editor */
export function activate(editor) {
  const { h } = editor;
  const layer = editor.layer("drawer");
  const form = h("form.agent-form", { onsubmit: (/** @type {Event} */ e) => { e.preventDefault(); void save(); }, oninput: () => void update() });
  const message = h("div.agent-message", { "aria-live": "polite" });
  const keyState = h("span.key-state");
  const drawer = h("aside.drawer.agent-drawer", { hidden: true, role: "dialog", "aria-label": "Agent settings", onkeydown: (/** @type {KeyboardEvent} */ e) => e.key === "Escape" && hide() },
    h("div.drawer-head", null, h("span.panel-title", null, "Agent"), h("div.spacer"), h("button.btn.ghost", { type: "button", onclick: () => hide(), title: "Close (Esc)" }, "Close")),
    form);
  layer.append(drawer);

  const agent = () => /** @type {Record<string, any>} */ (editor.config.get().config.agent);
  const status = editor.status.add({ id: "agent", text: `Agent: ${agent().name}`, title: "Agent settings (Ctrl+,)", order: 90, onClick: () => toggle() });
  editor.commands.add({ id: "toggle", label: "Agent settings", key: "Ctrl+,", run: () => toggle() });

  function toggle() {
    if (drawer.hidden) show();
    else hide();
  }
  function show() {
    build(agent());
    drawer.hidden = false;
    /** @type {HTMLElement | null} */ (form.querySelector("input,select"))?.focus();
  }
  function hide() {
    drawer.hidden = true;
  }

  /**
   * @param {string} name
   * @param {string} label
   * @param {HTMLElement} control
   * @param {string} [hint]
   */
  function field(name, label, control, hint) {
    control.setAttribute("name", name);
    control.id = `agent-${name}`;
    return h("label.field", { htmlFor: control.id, dataset: { field: name } }, h("span.field-label", null, label), control, hint ? h("span.field-hint", null, hint) : null);
  }

  /** @param {Record<string, any>} a */
  function build(a) {
    const providers = editor.config.get().providers;
    /** @param {string} name @param {string} [placeholder] */
    const text = (name, placeholder = "") => h("input", { type: "text", value: String(a[name] ?? ""), placeholder, spellcheck: false, autocomplete: "off" });
    /** @param {string} name */
    const check = (name) => h("input", { type: "checkbox", checked: Boolean(a[name]) });
    form.replaceChildren(
      h("div.presets", null, h("span.field-label", null, "Start from"), ...PRESETS.map((p) => h("button.btn.ghost", { type: "button", onclick: () => build({ ...read(), ...p.agent }) }, p.label))),
      field("name", "Name", text("name")),
      field("provider", "Provider", h("select", null, ...providers.map((p) => h("option", { value: p, selected: p === a.provider }, /** @type {Record<string,string>} */ (PROVIDER_LABELS)[p] ?? p)))),
      field("model", "Model", text("model", "e.g. llama3.1:8b")),
      field("base-url", "Endpoint", text("base-url", "https://…/v1"), "OpenAI-compatible servers: the URL ending in /v1. Empty: the provider's default."),
      field("key-env", "API key variable", text("key-env", "ANTHROPIC_API_KEY"), "Name of an environment variable. The key itself is never stored."),
      keyState,
      field("system-prompt", "System prompt", h("textarea", { rows: 5, value: a["system-prompt"] ?? "" })),
      h("div.field-row", null,
        field("temperature", "Temperature", h("input", { type: "number", min: 0, max: 2, step: 0.1, value: String(a.temperature) })),
        field("max-tokens", "Max tokens", h("input", { type: "number", min: 1, max: 200000, step: 1, value: String(a["max-tokens"]) }))),
      h("fieldset.permissions", null, h("legend", null, "Terminal access"),
        field("read-terminal", "Read what's on screen", check("read-terminal")),
        field("write-terminal", "Type commands (asks first)", check("write-terminal"))),
      message,
      h("div.drawer-actions", null,
        h("button.btn", { type: "button", disabled: true, title: "Comes with the agent backend" }, "Test connection"),
        h("div.spacer"),
        h("button.btn.primary", { type: "submit" }, "Save")),
      h("div.field-hint", null, `Saved to ${editor.config.get().path} under [agent].`),
    );
    void update();
  }

  function read() {
    const f = new FormData(form);
    /** @param {string} k */
    const s = (k) => String(f.get(k) ?? "");
    return {
      name: s("name").trim(),
      provider: s("provider"),
      model: s("model").trim(),
      "base-url": s("base-url").trim(),
      "key-env": s("key-env").trim(),
      "system-prompt": s("system-prompt"),
      temperature: Number(s("temperature")),
      "max-tokens": Math.round(Number(s("max-tokens"))),
      "read-terminal": f.has("read-terminal"),
      "write-terminal": f.has("write-terminal"),
    };
  }

  async function update() {
    const a = read();
    const baseUrl = /** @type {HTMLElement | null} */ (form.querySelector('[data-field="base-url"]'));
    if (baseUrl) baseUrl.hidden = a.provider === "anthropic";
    const name = a["key-env"];
    if (!name) {
      keyState.textContent = a.provider === "anthropic" ? "Anthropic needs an API key variable." : "No key: fine for local servers.";
      keyState.dataset.state = a.provider === "anthropic" ? "missing" : "none";
      return;
    }
    const present = await editor.config.envPresent(name).catch(() => false);
    if (read()["key-env"] !== name) return;
    keyState.textContent = present ? `${name} is set in the editor's environment.` : `${name} is not set in the editor's environment.`;
    keyState.dataset.state = present ? "ok" : "missing";
  }

  async function save() {
    try {
      const view = await editor.config.set("agent", read());
      message.textContent = "Saved.";
      message.dataset.state = "ok";
      status.set(`Agent: ${/** @type {Record<string, any>} */ (view.config.agent).name}`);
    } catch (e) {
      message.textContent = String(e);
      message.dataset.state = "error";
    }
  }
}
