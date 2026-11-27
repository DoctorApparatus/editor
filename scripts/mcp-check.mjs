#!/usr/bin/env node
// Checks the running editor's MCP server with the official MCP TypeScript SDK, over stdio
// (`editor --mcp`, as Claude Code connects) and over Streamable HTTP with the token. Creates a
// small extension through MCP and expects it to load; types into a terminal and reads it back.
//
//   node scripts/mcp-check.mjs [path/to/editor]      (default: src-tauri/target/debug/editor)
//
// Uses the same XDG_CONFIG_HOME / XDG_RUNTIME_DIR as the editor it talks to. Prints one line per
// check and exits non-zero if any failed. `just mcp-check` runs it against a running editor.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const bin = process.argv[2] ?? "src-tauri/target/debug/editor";
const config = process.env.XDG_CONFIG_HOME ?? join(process.env.HOME, ".config");
const runtime = process.env.XDG_RUNTIME_DIR ?? join(process.env.HOME, ".cache");
const record = JSON.parse(readFileSync(join(runtime, "editor", "mcp.json"), "utf8"));
const token = readFileSync(join(config, "editor", "mcp-token"), "utf8").trim();

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failed++;
};
const text = (r) => r.content?.map((c) => c.text).join("\n") ?? "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- over stdio, like a coding assistant -----------------------------------------------------
const stdio = new Client({ name: "mcp-check", version: "1.0.0" });
await stdio.connect(new StdioClientTransport({ command: bin, args: ["--mcp"], env: process.env, stderr: "inherit" }));
check("stdio: connected", true, `${stdio.getServerVersion()?.name} ${stdio.getServerVersion()?.version}, instructions ${stdio.getInstructions()?.length ?? 0} chars`);
const { tools } = await stdio.listTools();
check("tools/list", tools.length >= 25, `${tools.length} tools`);
check("tool schemas are objects", tools.every((t) => t.inputSchema?.type === "object"));
const state = await stdio.callTool({ name: "editor_state", arguments: {} });
check("editor_state", !state.isError && state.structuredContent?.terminals?.length >= 1, `${state.structuredContent?.terminals?.length} terminals`);
const guide = await stdio.callTool({ name: "extension_guide", arguments: {} });
check("extension_guide", text(guide).includes("interface EditorApi"), `${text(guide).length} chars`);
const resources = await stdio.listResources();
check("resources/list", resources.resources.length === 2);

// Create an extension through MCP and get its load result back.
const write = await stdio.callTool({
  name: "extension_write_files",
  arguments: {
    name: "hello-mcp",
    files: {
      "extension.toml": 'name = "hello-mcp"\nversion = "0.1.0"\ndescription = "Written by an MCP client"\nentry = "index.js"\n',
      "index.js": `// @ts-check
/** @param {import("../editor-api").EditorApi} editor */
export function activate(editor) {
  editor.status.add({ id: "hello", text: "Hello from MCP", order: 60 });
  editor.panels.add({ id: "main", title: "MCP", order: 40, render(el) { el.append(editor.h("p", null, "This panel was written by an MCP client.")); } });
  editor.panels.add({ id: "files", title: "Files", side: "left", size: 220, render(el) { el.append(editor.h("p", null, "A left panel")); } });
  editor.panels.add({ id: "log", title: "Log", side: "bottom", size: 140, render(el) { el.append(editor.h("pre", null, "a bottom panel, line 2")); } });
  editor.panels.add({ id: "bar", title: "Toolbar", side: "top", size: 40, header: false, render(el) { el.append(editor.h("div.hello-bar", null, editor.h("button.btn", { type: "button" }, "Run"), editor.h("span.muted", null, "a top toolbar without tabs"))); } });
  editor.style(".hello-bar { display: flex; gap: 8px; align-items: center; padding: 6px 10px; }");
}
`,
    },
  },
});
const load = write.structuredContent?.load;
check("extension_write_files → loaded", load?.status === "loaded", JSON.stringify(load));

// The docks: the new panels landed on their sides, and panel_place moves any panel.
const docks = (await stdio.callTool({ name: "editor_state", arguments: {} })).structuredContent?.docks ?? [];
const sideOf = (id) => docks.find((d) => d.panels.some((p) => p.id === id))?.side;
check("editor_state lists the docks", docks.length === 4 && sideOf("hello-mcp.files") === "left" && sideOf("hello-mcp.log") === "bottom" && sideOf("hello-mcp.bar") === "top", docks.map((d) => `${d.side}:${d.panels.length}${d.open ? "" : " closed"}`).join(" "));
const moved = await stdio.callTool({ name: "panel_place", arguments: { panel: "canvas.main", side: "left" } });
const left = moved.structuredContent?.docks?.find((d) => d.side === "left");
check("panel_place moves a panel", left?.front === "canvas.main", JSON.stringify(left));
const back = await stdio.callTool({ name: "panel_place", arguments: { panel: "canvas.main", side: "right", open: false } });
check("panel_place moves it back and closes", back.structuredContent?.docks?.find((d) => d.side === "right")?.open === false);
await stdio.callTool({ name: "panel_place", arguments: { panel: "docs.main" } });
const badPlace = await stdio.callTool({ name: "panel_place", arguments: { panel: "docs.main", side: "middle" } });
check("panel_place refuses a bad side", badPlace.isError === true, text(badPlace).slice(0, 80));

// A broken one reports its error.
const broken = await stdio.callTool({ name: "extension_write_files", arguments: { name: "broken-mcp", files: { "extension.toml": 'name = "broken-mcp"\n', "index.js": "export function activate() { throw new Error('on purpose'); }\n" } } });
check("broken extension → failed with its error", broken.structuredContent?.load?.status === "failed" && /on purpose/.test(broken.structuredContent?.load?.error ?? ""), broken.structuredContent?.load?.error);
await stdio.callTool({ name: "extension_remove", arguments: { name: "broken-mcp" } });
await sleep(2500);

// Terminal round trip.
await sleep(500);
const sent = await stdio.callTool({ name: "terminal_send", arguments: { text: "echo mcp-was-here-$((6*7))", enter: true } });
check("terminal_send", !sent.isError, text(sent));
await sleep(800);
const read = await stdio.callTool({ name: "terminal_read", arguments: { lines: 20 } });
check("terminal_read sees the output", text(read).includes("mcp-was-here-42"), text(read).split("\n").slice(-3).join(" | "));

const canvas = await stdio.callTool({ name: "canvas_show", arguments: { spec: { type: "card", children: [{ type: "text", text: "Shown by an MCP client", variant: "title" }, { type: "molecules.StatusLine", props: { line: "extension_write_files: hello-mcp loaded" } }, { type: "badge", text: "ok", variant: "ok" }] } } });
check("canvas_show", canvas.structuredContent?.shown === true, text(canvas).slice(0, 80));
const badCanvas = await stdio.callTool({ name: "canvas_show", arguments: { spec: { type: "molecules.Nope" } } });
check("canvas_show refuses an invalid spec", badCanvas.structuredContent?.shown === false);
const cmds = await stdio.callTool({ name: "commands_list", arguments: {} });
check("commands_list has extension commands", JSON.stringify(cmds.structuredContent).includes("docs.toggle"));
const badConfig = await stdio.callTool({ name: "config_set", arguments: { table: "terminal", values: { "font-size": "huge" } } });
check("config_set refuses a bad value", badConfig.isError === true, text(badConfig).slice(0, 80));
const unknown = await stdio.callTool({ name: "nope", arguments: {} }).then(() => null, (e) => e);
check("unknown tool is a protocol error", unknown !== null, unknown?.message);
const snaps = await stdio.callTool({ name: "snapshots_list", arguments: {} });
check("snapshots_list records the change", JSON.stringify(snaps.structuredContent).includes("hello-mcp"));
await stdio.callTool({ name: "notify", arguments: { message: "Hello from the MCP check", tone: "ok" } });
await stdio.close();

// --- over Streamable HTTP with the token -------------------------------------------------------
const http = new Client({ name: "mcp-check-http", version: "1.0.0" });
await http.connect(new StreamableHTTPClientTransport(new URL(record.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
const httpTools = await http.listTools();
check("http: connected with the token", httpTools.tools.length === tools.length);
const exts = await http.callTool({ name: "extensions_list", arguments: {} });
check("http: extensions_list", JSON.stringify(exts.structuredContent).includes("hello-mcp"));
await http.close();

// --- security ----------------------------------------------------------------------------------
const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
const post = (headers) => fetch(record.url, { method: "POST", body, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } }).then((r) => r.status);
check("no token → 401", (await post({})) === 401);
check("wrong token → 401", (await post({ authorization: "Bearer nope" })) === 401);
check("web page origin → 403", (await post({ authorization: `Bearer ${token}`, origin: "http://evil.example" })) === 403);
check("GET → 405 (no server stream)", (await fetch(record.url, { headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" } })).status === 405);

console.log(failed ? `${failed} check(s) failed` : "all MCP checks passed");
process.exit(failed ? 1 : 0);
