# editor: a terminal-first editor (Tauri). Run `just` for the list.
# First time: `just install`, then `just dev`.

set shell := ["bash", "-euo", "pipefail", "-c"]

tauri := "src-tauri"

default:
    @just --list

# --- setup ----------------------------------------------------------------------------------------

# JS dependencies (needs ../ui-kit next to this folder)
install:
    npm install

# print the system packages needed to build (WebKitGTK 4.1)
deps:
    @echo "Debian/Ubuntu: sudo apt install libwebkit2gtk-4.1-dev librsvg2-dev"
    @echo "Fedora:        sudo dnf install webkit2gtk4.1-devel librsvg2-devel"
    @echo "Arch:          sudo pacman -S webkit2gtk-4.1 librsvg"

# copy the example config to ~/.config/editor/editor.toml (never overwrites)
install-config:
    mkdir -p ~/.config/editor/themes
    cp -n config/editor.toml ~/.config/editor/editor.toml && echo "wrote ~/.config/editor/editor.toml" || echo "~/.config/editor/editor.toml exists, left as is"

# copy the example extensions to ~/.config/editor/extensions (never overwrites)
install-examples:
    mkdir -p ~/.config/editor/extensions
    for d in examples/extensions/*/; do n=$(basename "$d"); if [ -e ~/.config/editor/extensions/$n ]; then echo "$n exists, left as is"; else cp -r "$d" ~/.config/editor/extensions/ && echo "installed $n"; fi; done

# --- run ------------------------------------------------------------------------------------------

# list every extension (built-in and yours) with the result of the last load
extensions: build-debug
    {{tauri}}/target/debug/editor --list-extensions

# copy a built-in extension into ~/.config/editor/extensions to change it
eject name: build-debug
    {{tauri}}/target/debug/editor --eject {{name}}

# only the built-in extensions as shipped (after a change broke the UI)
safe:
    npx tauri dev -- -- --safe

# the app with hot reload of the UI
dev:
    npx tauri dev

# Storybook on http://localhost:6008 (panels and the workspace against a fake backend)
storybook:
    npm run storybook

# --- checks ---------------------------------------------------------------------------------------

typecheck:
    npx tsc --noEmit
    npx tsc -p extensions
    npx tsc -p examples/extensions

test:
    npm test
    cd {{tauri}} && cargo test

rust-lint:
    cd {{tauri}} && cargo fmt --check
    cd {{tauri}} && cargo clippy --all-targets -- -D warnings

check: typecheck test rust-lint

# regenerate config/editor.schema.json after changing config.rs
schema: build-debug
    {{tauri}}/target/debug/editor --print-schema > config/editor.schema.json

# --- build ----------------------------------------------------------------------------------------

build-debug:
    cd {{tauri}} && cargo build

# release binary (frontend embedded) at src-tauri/target/release/editor
build:
    npx tauri build --no-bundle

# build and copy the binary to ~/.local/bin
install-bin: build
    install -Dm755 {{tauri}}/target/release/editor ~/.local/bin/editor
    @echo "installed ~/.local/bin/editor"

# .deb and .rpm packages
bundle:
    npx tauri build

build-storybook:
    npm run build-storybook

# check the running editor's MCP server with the official MCP SDK (stdio and HTTP)
mcp-check: build-debug
    node scripts/mcp-check.mjs {{tauri}}/target/debug/editor

# headless run with screenshots in ./smoke (needs sway, grim, wtype)
smoke: build-debug
    #!/usr/bin/env bash
    set -euo pipefail
    npx vite >/dev/null 2>&1 &
    trap 'kill $!' EXIT
    sleep 1
    dbus-run-session -- ./scripts/smoke.sh smoke
