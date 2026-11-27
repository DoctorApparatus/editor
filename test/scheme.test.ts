import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { chromeTokens, contrast, mix, normalizeColor, parseScheme, xtermTheme } from "../src/core/scheme.ts";

test("parses Ghostty's theme format", () => {
  const s = parseScheme("Demo", `
# comment
background = #282a36
foreground = f8f8f2
cursor-color = #FFF
palette = 0=#21222c
palette = 9 = #ff5555
palette = 200=#123456
font-size = 12
not a line
`);
  assert.equal(s.background, "#282a36");
  assert.equal(s.foreground, "#f8f8f2");
  assert.equal(s.cursor, "#ffffff");
  assert.equal(s.cursorText, "#282a36", "cursor-text defaults to the background");
  assert.equal(s.palette[0], "#21222c");
  assert.equal(s.palette[9], "#ff5555");
  assert.equal(s.palette.length, 16);
  assert.equal(s.palette[1], "#cd3131", "missing palette entries fall back to xterm's");
});

test("colour helpers", () => {
  assert.equal(normalizeColor("abc"), "#aabbcc");
  assert.equal(normalizeColor("red"), null);
  assert.equal(mix("#ffffff", "#000000", 0.5), "#808080");
  assert.equal(Math.round(contrast("#ffffff", "#000000")), 21);
});

test("xterm theme and window tokens", () => {
  const s = parseScheme("x", "background = #000000\nforeground = #ffffff\ncursor-color = #ff8a00\n");
  const t = xtermTheme(s);
  assert.equal(t.background, "#000000");
  assert.equal(t.brightWhite, "#ffffff");
  const c = chromeTokens(s);
  assert.equal(c["--focus"], "#ff8a00");
  assert.equal(c["--on-tone"], "#000000");
  assert.equal(c["color-scheme"], "dark");
});

test("every built-in scheme is complete and readable", () => {
  const dir = new URL("../src-tauri/themes/", import.meta.url);
  for (const name of readdirSync(dir)) {
    const text = readFileSync(new URL(encodeURIComponent(name), dir), "utf8");
    const s = parseScheme(name, text);
    for (let i = 0; i < 16; i++) assert.match(text, new RegExp(`palette = ${i}=#`), `${name} palette ${i}`);
    const min = name === "Night Red" ? 3 : 7;
    assert.ok(contrast(s.foreground, s.background) >= min, `${name}: text contrast ${contrast(s.foreground, s.background).toFixed(1)} < ${min}`);
    assert.ok(contrast(s.cursor, s.background) >= 2, `${name}: cursor is hard to see`);
  }
});
