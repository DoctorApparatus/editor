// @ts-check
// Built-in extension: the MCP status item. Shows whether the editor's MCP server runs; click for
// how to connect a coding assistant (stdio bridge or HTTP), a switch for typing into terminals,
// and a live log of every tool call clients make. The item flashes when a call arrives.

/** @param {import("../editor-api").EditorApi} editor */
export function activate(editor) {
  const { h } = editor;
  /** @type {import("../editor-api").McpActivity[]} */
  let log = [];
  /** @type {Awaited<ReturnType<typeof editor.mcp.info>> | null} */
  let info = null;

  const status = editor.status.add({ id: "mcp", text: "MCP", title: "MCP server for coding assistants (click for details)", order: 70, onClick: () => toggle() });
  const body = h("div.mcp-body");
  const popover = h("div.popover.mcp-popover", { hidden: true, role: "dialog", "aria-label": "MCP server" },
    h("div.mcp-head", null, h("span.panel-title", null, "MCP server"), h("div.spacer"), h("button.btn.ghost", { type: "button", onclick: () => toggle(false) }, "Close")),
    body);
  editor.layer("popover").append(popover);
  editor.commands.add({ id: "toggle", label: "MCP server", key: "Ctrl+Alt+M", run: () => toggle() });

  const outside = (/** @type {PointerEvent} */ e) => {
    if (!popover.hidden && !popover.contains(/** @type {Node} */ (e.target)) && !status.el.contains(/** @type {Node} */ (e.target))) toggle(false);
  };
  window.addEventListener("pointerdown", outside);
  editor.onDispose(() => window.removeEventListener("pointerdown", outside));

  void refresh();
  editor.mcp.onActivity((a) => {
    log.push(a);
    if (log.length > 100) log.shift();
    status.el.classList.remove("mcp-flash");
    void status.el.offsetWidth; // restart the animation
    status.el.classList.add("mcp-flash");
    if (!popover.hidden) render();
  });

  async function refresh() {
    info = await editor.mcp.info();
    log = [...info.activity];
    const port = info.url ? new URL(info.url).port : "";
    status.set(info.enabled ? (info.url ? `MCP :${port}` : "MCP failed") : "MCP off", info.url ? `MCP server on ${info.url} (click for details)` : (info.error ?? "MCP server is off ([mcp] enabled in editor.toml)"));
    status.el.dataset.state = info.url ? "on" : info.enabled ? "error" : "off";
    if (!popover.hidden) render();
  }

  /** @param {boolean} [open] */
  function toggle(open = !!popover.hidden) {
    popover.hidden = !open;
    if (open) void refresh().then(render);
  }

  /** @param {string} label @param {string} text */
  function copyRow(label, text) {
    return h("div.mcp-row", null,
      h("span.field-label", null, label),
      h("div.mcp-copy", null, h("code", null, text),
        h("button.btn.ghost", { type: "button", onclick: () => void editor.clipboard.write(text).then(() => editor.notify("Copied", "ok")) }, "Copy")));
  }

  function render() {
    if (!info) return;
    if (!info.enabled || !info.url) {
      body.replaceChildren(
        h("p", null, info.enabled ? `The server didn't start: ${info.error ?? "unknown error"}` : "The MCP server is off."),
        h("p.muted", null, "Turn it on with [mcp] enabled = true in editor.toml, then restart the editor."),
      );
      return;
    }
    const json = JSON.stringify({ mcpServers: { editor: { command: "editor", args: ["--mcp"] } } });
    const terminalInput = h("input", {
      type: "checkbox", checked: info.allowTerminalInput,
      onchange: async (/** @type {Event} */ e) => {
        const on = /** @type {HTMLInputElement} */ (e.target).checked;
        try {
          await editor.config.set("mcp", { "allow-terminal-input": on });
          editor.notify(on ? "Agents may type into terminals" : "Agents can no longer type into terminals", "ok");
        } catch (err) {
          editor.notify(String(err), "error");
        }
      },
    });
    body.replaceChildren(
      h("p.mcp-intro", null, "Coding assistants connect here to drive the editor: terminals, extensions, the canvas, commands, settings."),
      copyRow("Claude Code", "claude mcp add editor -- editor --mcp"),
      copyRow("Other clients (stdio)", json),
      copyRow("HTTP", info.url),
      h("div.field-hint", null, info.requireToken ? `HTTP clients send "Authorization: Bearer <token>", token in ${info.tokenFile}. The stdio bridge does that for you.` : "No token required (require-token = false)."),
      h("label.mcp-switch", null, terminalInput, h("span", null, "Agents may type into terminals")),
      h("div.field-label", null, `Activity (${log.length})`),
      h("div.mcp-log", null,
        ...(log.length
          ? [...log].reverse().slice(0, 50).map((a) => h(`div.mcp-call${a.ok ? "" : ".failed"}`, null,
            h("span.mcp-time", null, new Date(a.time * 1000).toLocaleTimeString()),
            h("span.mcp-client", null, a.client),
            h("code.mcp-tool", null, a.tool),
            h("span.mcp-summary", { title: a.summary }, a.summary),
            h("span.mcp-ms", null, `${a.ms} ms`)))
          : [h("p.muted", null, "No calls yet.")])),
    );
  }
}
