// Window colours. chrome = "scheme": the UI kit tokens come from the terminal scheme, so tabs,
// panels and terminal read as one surface (like Ghostty's window following its theme).
// Otherwise chrome names a UI kit palette (e.g. "clinical") and the terminal keeps its scheme.
import { applyTheme } from "@apparatus/ui-kit/themes";
import { chromeTokens, type Scheme } from "./core/scheme.ts";

let applied: string[] = [];

export function applyChrome(chrome: string, scheme: Scheme): void {
  const root = document.documentElement;
  for (const k of applied) root.style.removeProperty(k);
  applied = [];
  if (chrome === "scheme") {
    applyTheme("clinical"); // fonts, radius and the rest of the tokens
    for (const [k, v] of Object.entries(chromeTokens(scheme))) {
      root.style.setProperty(k, v);
      applied.push(k);
    }
  } else if (applyTheme(chrome, { fallback: "clinical" }) !== chrome) {
    console.warn(`terminal.chrome "${chrome}" is not a palette, using clinical`);
  }
}
