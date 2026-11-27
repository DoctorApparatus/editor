#!/usr/bin/env bash
# Headless smoke test: runs the editor inside a Sway without a screen, types into the terminal,
# opens the scheme picker, the agent settings and the canvas, and takes screenshots into ./smoke/.
# Uses a private runtime dir, D-Bus session, config and docs folder: never your desktop or files.
# Needs: sway, grim, wtype, a debug build (`just build-debug`) and the vite dev server (the
# `just smoke` recipe starts it).
set -euo pipefail

out=${1:-smoke}
bin=$PWD/src-tauri/target/debug/editor
repo=$PWD

for cmd in sway grim wtype; do
  command -v "$cmd" >/dev/null || { echo "smoke: '$cmd' not found (install sway, grim, wtype)" >&2; exit 1; }
done
[[ -x $bin ]] || { echo "smoke: $bin missing, run 'just build-debug'" >&2; exit 1; }
mkdir -p "$out"
out=$(cd "$out" && pwd)

export XDG_RUNTIME_DIR=$(mktemp -d)
# window layout and webview storage go to the sandbox too
export XDG_DATA_HOME="$XDG_RUNTIME_DIR/data" XDG_CACHE_HOME="$XDG_RUNTIME_DIR/cache"
chmod 700 "$XDG_RUNTIME_DIR"
sandbox=$(mktemp -d)
mkdir -p "$sandbox/notes/projects" "$sandbox/config/editor"
# config, themes and extensions (~/.config/editor/extensions) come from the sandbox too
export XDG_CONFIG_HOME="$sandbox/config"
cat >"$sandbox/notes/Welcome.md" <<'MD'
# Welcome

This folder is a **sample** for the smoke test.

- Terminal on the left
- Documents and canvas on the right

```sh
just smoke
```

> Edit this file with the Edit button, save with Ctrl+S.
MD
cat >"$sandbox/colors.sh" <<'SH'
for i in 0 1 2 3 4 5 6 7; do printf '\e[4%sm   \e[0m' "$i"; done; echo
for i in 0 1 2 3 4 5 6 7; do printf '\e[10%sm   \e[0m' "$i"; done; echo
printf '\e[1mbold\e[0m \e[3mitalic\e[0m \e[4munderline\e[0m \e[31mred\e[0m \e[32mgreen\e[0m \e[33myellow\e[0m \e[34mblue\e[0m \e[35mmagenta\e[0m \e[36mcyan\e[0m\n'
echo "TERM=$TERM TERM_PROGRAM=$TERM_PROGRAM COLORTERM=$COLORTERM size=$(tput cols)x$(tput lines)"
ls -la --color=always
SH
printf '# Roadmap\n\n1. Voice input\n2. Agent backend\n' >"$sandbox/notes/projects/Roadmap.md"
# the notes folder is a git repo with one change, for the git-panel example
export GIT_AUTHOR_NAME=smoke GIT_AUTHOR_EMAIL=smoke@localhost GIT_COMMITTER_NAME=smoke GIT_COMMITTER_EMAIL=smoke@localhost
git -C "$sandbox/notes" init -q && git -C "$sandbox/notes" add -A && git -C "$sandbox/notes" commit -qm "Notes for the smoke test"
echo "- one more line" >>"$sandbox/notes/Welcome.md"
cat >"$sandbox/config/editor/editor.toml" <<TOML
[terminal]
scheme = "Clinical Dark"
shell = "/bin/bash"
args = ["--norc", "--noprofile"]
cwd = "$sandbox"

[docs]
dirs = ["$sandbox/notes"]
TOML

export WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_LIBINPUT_NO_DEVICES=1
export WEBKIT_DISABLE_DMABUF_RENDERER=1 GDK_BACKEND=wayland
export PS1='\w \$ '
cfg=$(mktemp)
printf 'output HEADLESS-1 resolution 1280x800\ndefault_border none\nexec %s --config %s\n' "$bin" "$sandbox/config/editor/editor.toml" >"$cfg"
unset WAYLAND_DISPLAY SWAYSOCK DISPLAY
sway -c "$cfg" >"$out/sway.log" 2>&1 &
sway_pid=$!
trap 'kill $sway_pid $(jobs -p) 2>/dev/null || true; rm -rf "$sandbox"' EXIT

WAYLAND_DISPLAY=
for _ in $(seq 50); do
  kill -0 "$sway_pid" 2>/dev/null || { echo "smoke: sway exited; log:" >&2; cat "$out/sway.log" >&2; exit 1; }
  socket=$(find "$XDG_RUNTIME_DIR" -maxdepth 1 -name 'wayland-*' ! -name '*.lock' -print -quit)
  [[ -n $socket ]] && WAYLAND_DISPLAY=$(basename "$socket") && break
  sleep 0.2
done
[[ -n $WAYLAND_DISPLAY ]] || { echo "smoke: no Wayland socket" >&2; exit 1; }
export WAYLAND_DISPLAY
sleep 7

# wtype drops the first key of each call: lead with a harmless one after a short pause.
type_keys() { wtype -s 400 -k Shift_L "$@"; }

type_keys -d 40 'bash colors.sh' -k Return
sleep 1.5
grim "$out/1-terminal.png"

type_keys -M ctrl -M shift k -m shift -m ctrl -s 600 -k Down -s 300 -k Down -s 300
sleep 1
grim "$out/2-scheme-picker.png"
sleep 3
grim "$out/2b-scheme-picker-later.png"
type_keys -k Return
sleep 1
grim "$out/3-scheme-applied.png"

type_keys -M ctrl -M shift u -m shift -m ctrl
sleep 1
grim "$out/4-canvas.png"

type_keys -M ctrl , -m ctrl
sleep 1.5
grim "$out/5-agent.png"
type_keys -k Escape

type_keys -M ctrl -M shift t -m shift -m ctrl -s 1500 -d 20 'echo second tab' -k Return
sleep 1
type_keys -M ctrl -M shift -k space -m shift -m ctrl
sleep 0.8
grim "$out/6-tabs-voice.png"
# --- extensions: add some while the editor runs; the shells must survive the UI reloads ------
ext="$sandbox/config/editor/extensions"
type_keys -d 40 'echo still-here-after-reload' -k Return
sleep 1
cp -r "$repo/examples/extensions/quick-commands" "$repo/examples/extensions/session-clock" "$repo/examples/extensions/git-panel" "$ext/"
sleep 5
grim "$out/7-extensions-added.png"

# git-panel: its background program (node) reads the sandbox's notes repo
type_keys -M ctrl -M alt g -m alt -m ctrl -s 800 -d 30 "$sandbox/notes" -k Return
sleep 4
grim "$out/8-git-panel.png"

# change a built-in live: eject docs (CLI, as an agent would) and rename its tab
XDG_CONFIG_HOME="$sandbox/config" "$bin" --eject docs >"$out/eject.txt" 2>&1
sed -i 's/title: "Documents"/title: "Notes"/' "$ext/docs/index.js"
sleep 5
type_keys -M ctrl -M shift e -m shift -m ctrl
sleep 1.5
grim "$out/9-builtin-copy-and-manager.png"

# a broken extension is switched off, everything else keeps working
mkdir -p "$ext/broken"
printf 'name = "broken"\n' >"$ext/broken/extension.toml"
printf 'export function activate() { throw new Error("demo failure"); }\n' >"$ext/broken/index.js"
sleep 5
grim "$out/10-broken.png"
# --- MCP: the official SDK client drives the editor over stdio and HTTP ---------------------------
node "$repo/scripts/mcp-check.mjs" "$bin" >"$out/mcp-check.txt" 2>&1 || echo "mcp-check failed (see mcp-check.txt)"
sleep 2
grim "$out/11-after-mcp.png"
type_keys -M ctrl -M alt m -m alt -m ctrl
sleep 1.5
grim "$out/12-mcp-status.png"
git -C "$ext" log --format='%s' >"$out/snapshots.txt" 2>&1 || true
XDG_CONFIG_HOME="$sandbox/config" "$bin" --list-extensions >"$out/list-extensions.txt" 2>&1 || true
cp "$ext/.status.json" "$out/status.json" 2>/dev/null || echo "no .status.json" >"$out/status.json"
cp "$sandbox/config/editor/editor.toml" "$out/editor.toml.after"
echo "screenshots in $out/"
