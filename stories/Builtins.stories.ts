// One story per built-in extension (extensions/<name>), shown in the real workspace.
import { mountWorkspace, wait } from "./support/mount.ts";
import { EXAMPLE_EXTENSIONS } from "./support/example-extensions.ts";
import { fakeMcp } from "./support/fake-backend.ts";

export default {
  title: "Extensions",
  parameters: { docs: { description: { component: "The built-in extensions and the examples, each opened in the workspace (fake backend)." } } },
};

export const Docs = {
  name: "docs: a document open",
  render: () => mountWorkspace({}, async (ws) => {
    ws.run("docs.toggle");
    await wait(150);
    (ws.el.querySelector(".doc-item") as HTMLElement | null)?.click();
  }),
};

export const Canvas = {
  name: "canvas",
  args: { example: "Build result" },
  argTypes: { example: { control: "select", options: ["Build result", "Now playing", "Plan", "Weather"] } },
  render: ({ example }: { example: string }) => mountWorkspace({}, (ws) => {
    ws.api.canvas.show(ws.api.genui.examples[example]);
  }),
};

export const CanvasInvalid = {
  name: "canvas: an invalid spec is refused",
  render: () => mountWorkspace({}, (ws) => {
    const problems = ws.api.canvas.show('{ "type": "stack", "children": [ { "type": "molecules.Nope" } ] }');
    ws.notify(problems.map((p) => `${p.path}: ${p.message}`).join("; "), "error");
  }),
};

export const AgentSettings = {
  name: "agent-settings",
  render: () => mountWorkspace({}, (ws) => ws.run("agent-settings.toggle")),
};

export const Voice = {
  name: "voice: listening",
  render: () => mountWorkspace({}, (ws) => ws.run("voice.toggle")),
};

export const SchemePicker = {
  name: "scheme-picker",
  render: () => mountWorkspace({}, (ws) => ws.run("scheme-picker.open")),
};

export const ExtensionsManager = {
  name: "extensions-manager",
  render: () => mountWorkspace({ extensions: { "quick-commands": EXAMPLE_EXTENSIONS["quick-commands"] } }, (ws) => ws.run("extensions")),
};

export const McpStatus = {
  name: "mcp-status: connect instructions and activity",
  render: () => {
    const t = Math.floor(Date.now() / 1000);
    return mountWorkspace({
      mcpActivity: [
        { time: t - 40, client: "claude-code", tool: "extension_guide", ok: true, ms: 3, summary: "" },
        { time: t - 31, client: "claude-code", tool: "extension_write_files", ok: true, ms: 1220, summary: "word-count: extension.toml, index.js" },
        { time: t - 12, client: "claude-code", tool: "terminal_send", ok: false, ms: 1, summary: "typed \"cargo test\"" },
      ],
    }, async (ws) => {
      ws.run("mcp-status.toggle");
      await wait(300);
      fakeMcp.emit({ time: t, client: "claude-code", tool: "canvas_show", ok: true, ms: 18, summary: "" });
    });
  },
};

export const GitPanel = {
  name: "example: git-panel (background program)",
  render: () => {
    localStorage.setItem("editor.ext.git-panel.dir", JSON.stringify("/home/you/project"));
    return mountWorkspace({ extensions: { "git-panel": EXAMPLE_EXTENSIONS["git-panel"] } }, (ws) => ws.run("git-panel.open"));
  },
};

export const QuickCommands = {
  name: "example: quick-commands",
  render: () => mountWorkspace({ extensions: { "quick-commands": EXAMPLE_EXTENSIONS["quick-commands"] } }, (ws) => ws.run("quick-commands.open")),
};

export const SessionClock = {
  name: "example: session-clock",
  render: () => mountWorkspace({ extensions: { "session-clock": EXAMPLE_EXTENSIONS["session-clock"] } }, async (ws) => {
    await wait(50);
    (ws.el.querySelector('[data-extension="session-clock"]') as HTMLElement | null)?.click();
  }),
};
