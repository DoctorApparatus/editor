import test from "node:test";
import assert from "node:assert/strict";
import { BINDINGS, commandFor, shortcutFor } from "../src/core/keymap.ts";

const k = (key: string, mods: Partial<{ ctrl: boolean; shift: boolean; alt: boolean; meta: boolean }> = {}) => ({
  key, ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt, metaKey: !!mods.meta,
});

test("shortcuts match exactly and leave plain terminal keys alone", () => {
  assert.equal(commandFor(k("T", { ctrl: true, shift: true })), "new-tab");
  assert.equal(commandFor(k("E", { ctrl: true, shift: true })), "extensions");
  for (const key of ["c", "d", "w", "t", "u", "k", "m", "v", "r", "e"]) assert.equal(commandFor(k(key, { ctrl: true })), null, `Ctrl+${key} belongs to the shell`);
  assert.equal(commandFor(k("a")), null);
});

test("no two bindings collide and every binding has a hint", () => {
  const seen = new Set<string>();
  for (const b of BINDINGS) {
    const id = `${b.ctrl}${b.shift}${b.alt}${b.key}`;
    assert.ok(!seen.has(id), `duplicate ${id}`);
    seen.add(id);
    assert.ok(shortcutFor(b.command));
  }
  assert.equal(shortcutFor("reload-ui"), "Ctrl+Shift+R");
});

import { addBinding, clearExtraBindings, parseShortcut, rebind } from "../src/core/keymap.ts";

test("extension shortcuts: parsed, checked for clashes, cleared on reload", () => {
  const b = parseShortcut("Ctrl+Alt+H", "hello.say", "Say hello");
  assert.deepEqual({ key: b.key, ctrl: b.ctrl, shift: b.shift, alt: b.alt }, { key: "h", ctrl: true, shift: false, alt: true });
  addBinding(b);
  assert.equal(commandFor(k("h", { ctrl: true, alt: true })), "hello.say");
  assert.equal(shortcutFor("hello.say"), "Ctrl+Alt+H");
  assert.throws(() => addBinding(parseShortcut("Ctrl+Alt+H", "x.y", "Other")), /already used by "Say hello"/);
  assert.throws(() => addBinding(parseShortcut("Ctrl+Shift+T", "x.y", "Other")), /New tab/);
  assert.throws(() => parseShortcut("Ctrl+R", "x.y", "x"), /Ctrl\+Shift/);
  assert.equal(parseShortcut("Ctrl+,", "agent.open", "x").key, ",", "Ctrl+, is free for the editor");
  assert.equal(parseShortcut("Ctrl+F3", "x.y", "x").key, "F3");
  assert.throws(() => parseShortcut("Hyper+X", "x.y", "x"), /modifier/);
  assert.throws(() => parseShortcut("Ctrl+Shift+Banana", "x.y", "x"), /unknown key/);
  assert.equal(parseShortcut("Ctrl+Shift+F5", "x.y", "x").key, "F5");
  rebind({ ...parseShortcut("Ctrl+Shift+T", "my.tab", "My tab"), command: "my.tab" });
  assert.equal(commandFor(k("t", { ctrl: true, shift: true })), "my.tab", "rebinding a core shortcut wins");
  clearExtraBindings();
  assert.equal(commandFor(k("h", { ctrl: true, alt: true })), null);
  assert.equal(commandFor(k("t", { ctrl: true, shift: true })), "new-tab");
});
