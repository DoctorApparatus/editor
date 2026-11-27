// Colour schemes in Ghostty's theme format, and what they mean for the terminal and the window.
//
//   background = #282a36
//   foreground = #f8f8f2
//   cursor-color = #f8f8f2        (also cursor-text, selection-background, selection-foreground)
//   palette = 0=#21222c           (0..15 used; 16..255 ignored)
//
// Lines that aren't `key = value` and unknown keys are ignored, like Ghostty does.

export interface Scheme {
  name: string;
  background: string;
  foreground: string;
  cursor: string;
  cursorText: string;
  selectionBackground: string;
  selectionForeground: string | null;
  /** The 16 ANSI colours: black, red, green, yellow, blue, magenta, cyan, white, then bright. */
  palette: string[];
}

/** xterm's defaults, used for any colour a theme leaves out. */
const XTERM_PALETTE = [
  "#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
  "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
];

const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** `#abc`, `abc`, `#aabbcc` → `#aabbcc`; anything else → null. */
export function normalizeColor(value: string): string | null {
  const m = HEX.exec(value.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return `#${h.toLowerCase()}`;
}

export function parseScheme(name: string, text: string): Scheme {
  const raw: Record<string, string> = {};
  const palette = [...XTERM_PALETTE];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    const key = t.slice(0, eq).trim();
    const value = t.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
    if (key === "palette") {
      const m = /^(\d+)\s*=\s*(.+)$/.exec(value);
      const color = m && normalizeColor(m[2]);
      if (m && color && Number(m[1]) < 16) palette[Number(m[1])] = color;
    } else {
      raw[key] = value;
    }
  }
  const color = (key: string) => (raw[key] ? normalizeColor(raw[key]) : null);
  const background = color("background") ?? "#000000";
  const foreground = color("foreground") ?? "#ffffff";
  return {
    name,
    background,
    foreground,
    cursor: color("cursor-color") ?? foreground,
    cursorText: color("cursor-text") ?? background,
    selectionBackground: color("selection-background") ?? mix(foreground, background, 0.3),
    selectionForeground: color("selection-foreground"),
    palette,
  };
}

// --- colour maths -------------------------------------------------------------------------------

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const toHex = (c: number[]) => `#${c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0")).join("")}`;

/** `a` blended over `b`: amount 0 → b, 1 → a. */
export function mix(a: string, b: string, amount: number): string {
  const [x, y] = [rgb(a), rgb(b)];
  return toHex(x.map((v, i) => v * amount + y[i] * (1 - amount)));
}

/** WCAG relative luminance. */
export function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

export const isDark = (s: Scheme) => luminance(s.background) < 0.18;

// --- uses ---------------------------------------------------------------------------------------

/** The scheme as an xterm.js theme. */
export function xtermTheme(s: Scheme) {
  const p = s.palette;
  return {
    background: s.background,
    foreground: s.foreground,
    cursor: s.cursor,
    cursorAccent: s.cursorText,
    selectionBackground: s.selectionBackground,
    ...(s.selectionForeground ? { selectionForeground: s.selectionForeground } : {}),
    black: p[0], red: p[1], green: p[2], yellow: p[3], blue: p[4], magenta: p[5], cyan: p[6], white: p[7],
    brightBlack: p[8], brightRed: p[9], brightGreen: p[10], brightYellow: p[11],
    brightBlue: p[12], brightMagenta: p[13], brightCyan: p[14], brightWhite: p[15],
  };
}

/**
 * The window's UI kit tokens from the scheme (chrome = "scheme"): the panels sit on the terminal's
 * background, the signal colour is the cursor colour, status colours come from the ANSI palette.
 */
export function chromeTokens(s: Scheme): Record<string, string> {
  const dark = isDark(s);
  const focus = s.cursor !== s.foreground ? s.cursor : s.palette[dark ? 11 : 3];
  return {
    "--bg": s.background,
    "--fg": s.foreground,
    "--card": mix(s.foreground, s.background, dark ? 0.07 : 0.06),
    "--muted": mix(s.foreground, s.background, 0.6),
    "--line": mix(s.foreground, s.background, dark ? 0.16 : 0.18),
    "--line-strong": mix(s.foreground, s.background, 0.4),
    "--focus": focus,
    "--on-tone": contrast(focus, "#000000") >= contrast(focus, "#ffffff") ? "#000000" : "#ffffff",
    "--info": s.palette[dark ? 12 : 4],
    "--late": s.palette[dark ? 9 : 1],
    "--ok": s.palette[dark ? 10 : 2],
    "--break": s.palette[dark ? 10 : 2],
    "color-scheme": dark ? "dark" : "light",
  };
}
