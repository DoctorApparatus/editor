<!-- Written by the editor. It updates this file when the extension API changes; edits here are overwritten. -->
# Editor extensions

Everything in the editor except the terminal itself is an extension.
- **Built-ins:** Documents, Canvas, Agent settings, Voice, the scheme picker, the Extensions panel.
- **This folder:** yours. Each subfolder is one extension.
- **Reloads:** saving a file here reloads the editor's UI within a second. Running shells and background programs keep running and reconnect, so you can work from inside the editor's own terminal.

## Working over MCP

Connected to the editor's MCP server (`editor --mcp`)? Then use its tools instead of the shell:
- `extension_guide`: this text and the API.
- `extension_write_files`: writes the files and **returns the load result** (loaded, or failed with the error).
- `extension_eject`, `extensions_list`, `snapshots_list` / `snapshot_restore`.
- `terminal_read`, `canvas_show`.
- `panel_place`: show, hide, resize or move any panel between the docks. `editor_state` lists the docks and their panels.

The rules below apply all the same.

## Change something that exists

```sh
editor --list-extensions          # built-in and yours, with the state of the last load
editor --eject docs               # copy a built-in here; your copy replaces it
editor --reset docs               # delete your copy, the built-in loads again
```
Then edit `<name>/index.js` or `<name>/style.css`. Built-ins are plain JavaScript against the same API, so read them to see how things are done.

## Make an extension

1. `mkdir <name>`. Use lowercase letters, digits and dashes.
2. `<name>/extension.toml`:
   ```toml
   name = "<name>"            # must equal the folder name
   version = "0.1.0"
   description = "One line: what it adds"
   entry = "index.js"
   styles = ["style.css"]     # optional
   enabled = true
   # process = ["node", "server.mjs"]   # optional background program, see below
   ```
3. `<name>/index.js`: **one ES module with no imports** (it is loaded from a blob URL):
   ```js
   // @ts-check
   /** @param {import("../editor-api").EditorApi} editor */
   export function activate(editor) {
     const p = editor.panels.add({ id: "main", title: "Hello", render(el) { el.append(editor.h("p", null, "Hi")); } });
     editor.commands.add({ id: "open", label: "Hello", key: "Ctrl+Alt+H", run: () => p.show() });
   }
   ```
   Panels go into one of four docks around the terminal with `side`: `"left"`, `"right"` (default), `"top"` or `"bottom"`. Examples:
   ```js
   editor.panels.add({ id: "files", title: "Files", side: "left", size: 280, render(el) { /* a tree */ } });
   editor.panels.add({ id: "log", title: "Log", side: "bottom", size: 200, render(el) { /* output */ } });
   // A toolbar: no tab strip while it is the only panel on top.
   editor.panels.add({ id: "bar", title: "Toolbar", side: "top", size: 40, header: false, render(el) { /* buttons */ } });
   ```
   - A dock with no panels takes no space; several panels in one dock become tabs.
   - The user can resize every dock and toggle it: Ctrl+Shift+B left, Ctrl+Shift+D right, Ctrl+Shift+Y top, Ctrl+Shift+J bottom.
   - Where the user (or `editor.dock.move`) put a panel wins over `side`, and is remembered.
   - Anything else on screen: `editor.layer(id)` for popovers, drawers and overlays; `editor.status.add` for the status bar.
   Need libraries? Bundle: `npx esbuild src/index.ts --bundle --format=esm --outfile=index.js`.
4. `<name>/style.css`: use the theme tokens so every colour scheme works.
   - Colours: `--bg --fg --card --muted --line --line-strong --focus --info --late --ok --on-tone`
   - Shape and type: `--radius --font --mono`
   - Shared classes: `.btn .btn.primary .btn.ghost .panel-head .panel-title .field .field-label .drawer .popover .markdown`
   - Prefix your own classes with the extension name.

The full API, with comments: `editor-api.d.ts` in this folder. In short:
- panels, dock: panels in the left, right, top and bottom docks; show, hide, move, resize, layout
- commands: add, bind (rebind any shortcut), run, list
- status: left and right items
- layer: popovers, drawers
- events: "scheme:changed", "canvas:show", "tab:changed", your own
- canvas and genui: generative UI with the kit
- terminal: read, type, new tab, raw xterm
- docs, config: read and set editor.toml tables
- scheme: list, load, preview, set
- extensions: manage
- backend: your background program
- ui (kit), markdown, h, style, storage, notify, onDispose

## Background programs (backend features without Rust)

Set `process = ["node", "server.mjs"]` (any language; a relative program like `./server` starts in the extension's folder).
- **Protocol:** newline-delimited JSON on stdin/stdout, one message per line.
  - The extension calls `editor.backend.request("status", {dir})`; the program receives `{"id":1,"method":"status","params":{"dir":"..."}}` and answers `{"id":1,"result":{...}}` or `{"id":1,"error":{"message":"..."}}`.
  - Lines without `id` are notifications: `editor.backend.notify(...)` one way, `{"method":"changed","params":{...}}` + `editor.backend.on("changed", fn)` the other.
- **Logging:** stdout is only for messages; log to stderr (shown in the Extensions panel).
- **Lifecycle:** the program keeps running across UI reloads and restarts when a file in its folder changes.
- **Environment:** `EDITOR_EXTENSION`, `EDITOR_EXTENSIONS_DIR`, `EDITOR_CONFIG`.

Built-ins can't have a program. Eject one first, or make a new extension.

## Rules

- **UI copy:** plain, functional text. No role-play or joke copy, no warning stripes, no logos.
- **Put data in as text:** `h()` and `textContent`. For markdown use `editor.markdown()`, which sanitizes. Never put raw data into `innerHTML`.
- **Clean up:** stop timers and listeners in `editor.onDispose`, because every save reloads the UI.
- **Shortcuts:** Ctrl+Shift+<key>, Ctrl+Alt+<key>, Ctrl+, / Ctrl+. or Ctrl+F<n>. Plain Ctrl+<letter> belongs to the shell. A clash fails the load; to take over a key on purpose, use `editor.commands.bind`.
- **Typing into the terminal:** `editor.terminal.paste()` runs commands in the user's shell. Only do it for actions the user asked for.

## Check your work

```sh
sleep 2; editor --list-extensions     # or: cat .status.json
```
- Your extension must say `loaded`. `failed` comes with the error (import, activate, or a shortcut clash), and `skipped` means the previous load hung or crashed while loading it.
- `.status.json` also lists what each extension added (`added`).
- The user sees the same in the Extensions panel (Ctrl+Shift+E), including background-program stderr.

## Undo and recovery

- **Snapshots:** this folder is a git repository, and the editor commits a snapshot after every change.
  - Roll back with `git log --oneline` and `git restore --source=<rev> .`, or with Restore in the Extensions panel.
  - Commit your own steps too: `git add -A && git commit -m "..."`.
- **Safe mode:** `editor --safe` loads only the built-ins as shipped (none of yours, no copies). Use it when a change made the UI unusable.
- **Switching built-ins off:** `[extensions] disabled = ["voice"]` in editor.toml.

## Needs the editor's source and a rebuild

The terminal, tabs, the four docks and the status bar slots, Rust commands, and the extension API itself.
