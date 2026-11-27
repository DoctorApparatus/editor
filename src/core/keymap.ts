// App shortcuts. The terminal gets every other key, so these use Ctrl+Shift (like Ghostty's
// defaults) or Ctrl+comma, which shells and TUIs don't need.

/** Commands the core itself provides; everything else comes from extensions ("<extension>.<id>"). */
export type BuiltinCommand =
  | "copy" | "paste"
  | "new-tab" | "close-tab" | "next-tab" | "prev-tab"
  | "toggle-dock" | "toggle-left" | "toggle-top" | "toggle-bottom" | "extensions" | "reload-ui" | "focus-terminal"
  | "font-bigger" | "font-smaller" | "font-reset";

export type Command = BuiltinCommand | (string & {});

export interface Binding {
  key: string;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  command: Command;
  label: string;
}

export const BINDINGS: readonly Binding[] = [
  { key: "c", ctrl: true, shift: true, command: "copy", label: "Copy" },
  { key: "v", ctrl: true, shift: true, command: "paste", label: "Paste" },
  { key: "t", ctrl: true, shift: true, command: "new-tab", label: "New tab" },
  { key: "w", ctrl: true, shift: true, command: "close-tab", label: "Close tab" },
  { key: "PageDown", ctrl: true, command: "next-tab", label: "Next tab" },
  { key: "PageUp", ctrl: true, command: "prev-tab", label: "Previous tab" },
  { key: "d", ctrl: true, shift: true, command: "toggle-dock", label: "Show or hide the right panel" },
  { key: "b", ctrl: true, shift: true, command: "toggle-left", label: "Show or hide the left panel" },
  { key: "j", ctrl: true, shift: true, command: "toggle-bottom", label: "Show or hide the bottom panel" },
  { key: "y", ctrl: true, shift: true, command: "toggle-top", label: "Show or hide the top panel" },
  { key: "e", ctrl: true, shift: true, command: "extensions", label: "Extensions" },
  { key: "r", ctrl: true, shift: true, command: "reload-ui", label: "Reload the UI (shells keep running)" },
  { key: "=", ctrl: true, command: "font-bigger", label: "Bigger font" },
  { key: "+", ctrl: true, shift: true, command: "font-bigger", label: "Bigger font" },
  { key: "-", ctrl: true, command: "font-smaller", label: "Smaller font" },
  { key: "0", ctrl: true, command: "font-reset", label: "Default font size" },
];

/** Shortcuts added by extensions; cleared on every (re)load. */
const extra: Binding[] = [];

const all = () => [...BINDINGS, ...extra];
const same = (a: Binding, b: Binding) => a.key === b.key && !!a.ctrl === !!b.ctrl && !!a.shift === !!b.shift && !!a.alt === !!b.alt;

/**
 * "Ctrl+Shift+Y" → a binding. Allowed: Ctrl+Shift+<key>, Ctrl+Alt+<key>, and plain Ctrl with
 * "," "." or F1..F12. Plain Ctrl+<letter or digit> belongs to the shell (Ctrl+C, Ctrl+R, ...).
 * Throws with a readable message otherwise.
 */
export function parseShortcut(text: string, command: Command, label: string): Binding {
  const parts = text.split("+").map((p) => p.trim()).filter(Boolean);
  const mods = new Set(parts.slice(0, -1).map((p) => p.toLowerCase()));
  let key = parts.at(-1) ?? "";
  for (const m of mods) if (!["ctrl", "shift", "alt"].includes(m)) throw new Error(`unknown modifier "${m}" in "${text}"`);
  if (/^space$/i.test(key)) key = " ";
  else if (key.length === 1) key = key.toLowerCase();
  else if (!/^(F([1-9]|1[0-2])|PageUp|PageDown|Home|End|Insert|Delete|Arrow(Up|Down|Left|Right))$/.test(key)) throw new Error(`unknown key "${key}" in "${text}"`);
  const plainOk = key === "," || key === "." || /^F\d+$/.test(key);
  if (!mods.has("ctrl") || !(mods.has("shift") || mods.has("alt") || plainOk)) throw new Error(`"${text}": use Ctrl+Shift+<key>, Ctrl+Alt+<key>, Ctrl+, / Ctrl+. or Ctrl+F<n>`);
  return { key, ctrl: true, shift: mods.has("shift"), alt: mods.has("alt"), command, label };
}

/** Adds an extension shortcut; throws if another command already has it. */
export function addBinding(b: Binding): void {
  const clash = all().find((x) => same(x, b));
  if (clash) throw new Error(`${shortcutText(b)} is already used by "${clash.label}"`);
  extra.push(b);
}

/** Points a shortcut at a command, replacing whatever used it (extensions may rebind anything). */
export function rebind(b: Binding): void {
  for (let i = extra.length - 1; i >= 0; i--) if (same(extra[i], b)) extra.splice(i, 1);
  // A rebound core shortcut is shadowed: extra bindings are checked first in commandFor.
  extra.unshift(b);
}

export function clearExtraBindings(): void {
  extra.length = 0;
}

export function bindings(): readonly Binding[] {
  return all();
}

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export function commandFor(e: KeyLike): Command | null {
  if (e.metaKey) return null;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  for (const b of [...extra, ...BINDINGS]) {
    if (b.key === key && !!b.ctrl === e.ctrlKey && !!b.shift === e.shiftKey && !!b.alt === e.altKey) return b.command;
  }
  return null;
}

/** "Ctrl+Shift+T" for the hint text. */
export function shortcutFor(command: Command): string {
  const b = all().find((x) => x.command === command);
  return b ? shortcutText(b) : "";
}

function shortcutText(b: Binding): string {
  const key = b.key === " " ? "Space" : b.key.length === 1 ? b.key.toUpperCase() : b.key;
  return [b.ctrl && "Ctrl", b.shift && "Shift", b.alt && "Alt", key].filter(Boolean).join("+");
}
