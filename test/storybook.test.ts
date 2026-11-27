import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const stories = readdirSync(new URL("../stories/", import.meta.url)).filter((f) => f.endsWith(".stories.ts")).map((f) => read(`../stories/${f}`)).join("\n");
const dirs = (rel: string) => readdirSync(new URL(rel, import.meta.url)).filter((d) => statSync(new URL(`${rel}${d}`, import.meta.url)).isDirectory());

test("every built-in extension and every example has a story", () => {
  for (const name of [...dirs("../extensions/"), ...dirs("../examples/extensions/")]) {
    assert.ok(stories.includes(`name: "${name}`) || stories.includes(`name: "example: ${name}`), `${name} has no story`);
  }
  assert.ok(stories.includes("new TerminalView("));
  assert.ok(stories.includes("mountWorkspace("));
});

test("every extension folder is well-formed: name = folder, entry and styles exist, no imports", () => {
  for (const base of ["../extensions/", "../examples/extensions/"]) {
    for (const name of dirs(base)) {
      const toml = read(`${base}${name}/extension.toml`);
      assert.match(toml, new RegExp(`^name = "${name}"$`, "m"), `${name}: name must equal the folder`);
      const entry = /^entry = "(.+)"$/m.exec(toml)?.[1] ?? "index.js";
      const code = read(`${base}${name}/${entry}`);
      assert.match(code, /export function activate\(/, `${name}: no activate()`);
      assert.doesNotMatch(code, /^\s*import\s/m, `${name}: entry must not import (it loads from a blob URL)`);
      for (const [, css] of (/^styles = \[(.*)\]$/m.exec(toml)?.[1] ?? "").matchAll(/"([^"]+)"/g)) {
        assert.ok(existsSync(new URL(`${base}${name}/${css}`, import.meta.url)), `${name}: ${css} missing`);
      }
      if (base === "../extensions/") assert.doesNotMatch(toml, /^process =/m, `${name}: built-ins can't have a process`);
    }
  }
});

test("the fake backend implements the whole Backend interface", () => {
  const api = read("../src/backend.ts");
  const body = api.slice(api.indexOf("export interface Backend {"));
  const members = [...body.matchAll(/^\s{2}(\w+)\(/gm)].map((m) => m[1]);
  const fake = read("../stories/support/fake-backend.ts");
  assert.ok(members.length >= 20);
  for (const m of members) assert.match(fake, new RegExp(`\\b(async )?${m}[:(]`), `fake-backend lacks ${m}`);
});

test("the Tauri backend calls only commands the Rust side registers", () => {
  const rust = read("../src-tauri/src/main.rs");
  const handler = rust.slice(rust.indexOf("generate_handler!["), rust.indexOf("])", rust.indexOf("generate_handler![")));
  for (const [, cmd] of read("../src/backend-tauri.ts").matchAll(/invoke(?:<[^>]+>)?\("(\w+)"/g)) {
    assert.ok(handler.includes(cmd), `${cmd} is not registered in main.rs`);
  }
});

test("built-in extensions only use commands that exist", () => {
  const known = new Set(["copy", "paste", "new-tab", "close-tab", "next-tab", "prev-tab", "toggle-dock", "toggle-left", "toggle-top", "toggle-bottom", "extensions", "reload-ui", "focus-terminal", "font-bigger", "font-smaller", "font-reset"]);
  const added = new Set<string>();
  const runs: [string, string][] = [];
  for (const base of ["../extensions/", "../examples/extensions/"]) {
    for (const name of dirs(base)) {
      const code = read(`${base}${name}/index.js`);
      for (const [, id] of code.matchAll(/commands\.add\(\{\s*id: "([\w-]+)"/g)) added.add(`${name}.${id}`);
      for (const [, id] of code.matchAll(/commands\.run\("([\w.-]+)"\)/g)) runs.push([name, id]);
    }
  }
  for (const [from, id] of runs) assert.ok(known.has(id) || added.has(id), `${from} runs unknown command "${id}"`);
});
