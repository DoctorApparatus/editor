# editor

A terminal-first editor built with Tauri. The main piece is a GPU terminal on a real
pseudo-terminal, with Ghostty colour schemes. Around it:

- **Documents**: markdown files from your notes folders, rendered or edited.
- **Canvas**: generative UI. JSON specs rendered with the shared UI kit (`../ui-kit`), so the
  agent can show results as UI instead of text.
- **Voice bar**: placeholder for speech input.
- **Agent settings**: provider, model, endpoint, key variable, prompt and terminal permissions,
  saved to the config. The agent itself is not connected yet.
- **Extensions**: everything except the terminal is an extension, and you or an agent can
  change any of it while the editor runs: `~/.config/editor/extensions/`, saving reloads the UI,
  and the shells keep running.

## Run it

```sh
just deps            # system packages (WebKitGTK 4.1)
just install         # npm install; needs ../ui-kit next to this folder
just dev             # the app with hot reload
just install-config  # optional: ~/.config/editor/editor.toml from config/editor.toml
```

`editor [DIR]` starts new terminals in DIR. `just install-bin` builds a release binary into
`~/.local/bin`; `just install-desktop` does that and adds the icon and an "Editor" entry to your
app menu (with a Safe Mode action). `just uninstall-desktop` removes the entry.

## Keys

| Keys | Does |
|---|---|
| Ctrl+Shift+T / Ctrl+Shift+W | New tab / close tab |
| Ctrl+PageDown / Ctrl+PageUp | Next / previous tab |
| Ctrl+Shift+C / Ctrl+Shift+V | Copy / paste |
| Ctrl+Shift+K | Colour scheme (arrows preview, Enter keeps, Esc reverts) |
| Ctrl+Shift+B / D / Y / J | Show or hide the left / right / top / bottom dock |
| Ctrl+Shift+M / Ctrl+Shift+U | Documents / Canvas |
| Ctrl+, | Agent settings |
| Ctrl+Shift+E | Extensions |
| Ctrl+Shift+R | Reload the UI (shells keep running) |
| Ctrl+Shift+Space | Voice input (placeholder) |
| Ctrl+= / Ctrl+- / Ctrl+0 | Font size |

Everything else goes to the shell. Shortcuts live in `src/core/keymap.ts`.

## MCP server: coding assistants drive the editor

The editor starts an MCP server with itself (`[mcp] enabled = true`, the default), so Claude
Code, opencode, Codex, Cursor or any other MCP client can work with it:

```sh
claude mcp add editor -- editor --mcp          # Claude Code (stdio bridge)
```

Other clients: `{"mcpServers": {"editor": {"command": "editor", "args": ["--mcp"]}}}`.

- **The stdio bridge** (`editor --mcp`) finds the running editor's port and token by itself. Add `--launch` and it starts the editor if it isn't running.
- **Over HTTP:** `http://127.0.0.1:7437/mcp` (Streamable HTTP, protocol 2025-11-25) with the header `Authorization: Bearer <token>`. The token is in `~/.config/editor/mcp-token`, created once with mode 0600.
- **Security:** only 127.0.0.1. Requests from web pages (a foreign `Origin` or `Host`) are refused.
- **Tools (29):**
  - Terminals: list, read the screen, type, open, close.
  - Extensions: the guide and API, list, read, write files (it returns the load result, so an agent knows at once whether its change works), remove, eject, reset, on/off, background-program logs.
  - Snapshots: list, restore.
  - Window: canvas, notifications, commands, place panels in the docks.
  - Settings and files: config read/set, colour schemes, documents.
- **Visibility:** the **MCP** status item (Ctrl+Alt+M) shows how to connect and logs every tool call live, with a switch for whether agents may type into your terminals (`[mcp] allow-terminal-input`).
- **Check it:** `just mcp-check` runs the official MCP SDK against the running editor over stdio and HTTP.

## Everything is an extension

The core is small: the terminal (tabs, sessions), four docks around it (left, right, top, bottom)
and the status bar as empty slots,
commands and shortcuts, colour schemes, notifications, and the extension loader. Everything else
is an extension written against the public API ([`src/extensions/editor-api.d.ts`](src/extensions/editor-api.d.ts)):

| Built-in extension | What it adds |
|---|---|
| `docs` | Documents panel (Ctrl+Shift+M) |
| `canvas` | Canvas panel for generative UI (Ctrl+Shift+U) |
| `agent-settings` | Agent settings drawer (Ctrl+,) and status item |
| `voice` | Voice bar (placeholder, Ctrl+Shift+Space) |
| `scheme-picker` | Scheme picker (Ctrl+Shift+K) and status item |
| `extensions-manager` | Extensions panel (Ctrl+Shift+E) |
| `mcp-status` | MCP status item, connect instructions and live tool-call log (Ctrl+Alt+M) |

The built-ins live in [`extensions/`](extensions/) and are compiled into the binary. Your
extensions live in `~/.config/editor/extensions/<name>/` (`extension.toml` + one `index.js`
exporting `activate(editor)`, optional `style.css`).

- **Change a built-in:** `editor --eject docs` (or "Edit a copy" in the Extensions panel) copies it into your folder, and your copy replaces it. `editor --reset docs` goes back.
- **Switch one off:** `[extensions] disabled = ["voice"]` in `editor.toml`.
- **No rebuild:** saving any file in the folder reloads the UI within a second.
  - Shells are owned by the Rust side and reconnect, with the last 1 MiB of output each.
  - Full-screen programs get a resize so they redraw.
- **Backend features without Rust:** `process = ["node", "server.mjs"]` in `extension.toml` starts a background program in any language.
  - It talks newline-delimited JSON on stdin/stdout (`editor.backend.request/notify/on`).
  - It survives UI reloads and restarts when its files change.
  - Its stderr shows in the Extensions panel.
- **Failures are contained:**
  - A failing extension is switched off for that load; the error shows in the Extensions panel and the status bar.
  - An extension that hung or crashed the previous load is skipped once.
  - After every load the result is written to `.status.json` in the folder; `editor --list-extensions` prints it.
- **Undo:** the folder is a git repository with a snapshot after every change. Restore any snapshot from the Extensions panel.
- **Safe mode:** `editor --safe` (`just safe`) loads only the built-ins as shipped.
- **For agents:** the editor writes `AGENTS.md` (+ `CLAUDE.md`) and `editor-api.d.ts` into the folder, so an agent started there knows the rules.
- **Examples:** in [`examples/extensions/`](examples/extensions/), installed with `just install-examples`.
  - `quick-commands`: a panel of command buttons.
  - `session-clock`: a status clock with a canvas card.
  - `git-panel`: branch, changes and commits, read by a Node background program.

Still needs this repo and a rebuild: the terminal, tabs, the slots, Rust commands, and the API itself.

## Colour schemes

Schemes use Ghostty's theme format:

```
background = #16181a
foreground = #e6e4dc
cursor-color = #ff8a00
selection-background = #3a3328
palette = 0=#1c1d1f
...
palette = 15=#f3f2ed
```

Built in: Clinical, Clinical Dark, Classic, Test Chamber, Test Chamber Night, Night Red,
Cream (matching the UI kit palettes). The editor also finds every Ghostty theme on the machine:
`/usr/share/ghostty/themes`, `~/.config/ghostty/themes`, and its own `~/.config/editor/themes`
(later folders win on equal names). With `chrome = "scheme"` the window takes its colours from
the scheme too.

## Generative UI

The canvas renders specs like this (`src/core/genui.ts`):

```json
{ "type": "card", "children": [
  { "type": "text", "text": "Build finished", "variant": "title" },
  { "type": "molecules.StatusLine", "props": { "line": "3 warnings" } },
  { "type": "button", "label": "Open log", "action": "open-log" } ] }
```

Built-in types: `stack row card grid text markdown code button divider spacer badge progress kv`.
Any `atoms.X` / `molecules.X` from the UI kit works with its props. Specs are checked first
(unknown types, depth 12, 500 nodes). Buttons only report their `action`. From the devtools
console: `editor.canvas.show({...})`.

## Layout

| Path | What |
|---|---|
| `src-tauri/src/pty.rs` | Terminal sessions (portable-pty), owned by the process so they survive UI reloads; output streams as raw bytes over a Tauri channel; replay buffer for re-attaching |
| `src-tauri/src/extensions.rs` | Built-in (embedded) and user extensions: manifest checks, confined file reads, eject/reset, enable/disable, watcher, git snapshots and restore, `--safe` |
| `src-tauri/src/process.rs` | Extension background programs: start/reuse/restart, JSON-lines relay, stderr tail |
| `src-tauri/src/mcp.rs` | MCP server (Streamable HTTP, token, Origin/Host checks, 29 tools, page bridge, activity log) |
| `src-tauri/src/mcp_stdio.rs` | `editor --mcp`: stdio ↔ HTTP bridge for MCP clients |
| `extensions/` | The built-in extensions (plain JS against the public API) |
| `src/extensions/` | The extension API types (`editor-api.d.ts`) and the loader |
| `src-tauri/src/config.rs` | `editor.toml`, validation, saving `[agent]` and the scheme with toml_edit (comments survive) |
| `src-tauri/src/themes.rs` | Finds and reads scheme files; built-ins in `src-tauri/themes/` |
| `src-tauri/src/docs.rs` | Markdown listing, reading and writing, confined to `[docs] dirs` |
| `src/terminal/` | `TerminalView` (xterm.js, WebGL with DOM fallback) and tabs |
| `src/core/` | Pure, tested: scheme parsing and colours, generative UI specs, keymap |
| `src/workspace.ts` | The core: slots, commands, schemes, config, the API extensions get |
| `stories/` | Storybook with a fake backend (pretend shell, sample docs) |

## Checks

`just check` runs the TypeScript and Rust tests, tsc, rustfmt and clippy. `just smoke` runs the
app in a headless Sway, types into the terminal, opens the panels and saves screenshots to
`./smoke/`.

## Not yet

- The agent: streaming clients for OpenAI-compatible servers and Anthropic in Rust (keys from
  the environment), chat, terminal context, generative UI from replies
- Voice input (speech-to-text)
- Splits, search in the scrollback, settings UI for the terminal options
- The terminal engine is xterm.js behind `TerminalView`; ghostty-web (libghostty in WebAssembly,
  same API) could replace it later
