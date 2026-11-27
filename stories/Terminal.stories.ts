import { TerminalView } from "../src/terminal/terminal-view.ts";
import { parseScheme } from "../src/core/scheme.ts";
import { createFakeBackend, DEFAULT_CONFIG, THEMES } from "./support/fake-backend.ts";

export default {
  title: "Terminal",
  parameters: { docs: { description: { component: "One TerminalView (xterm.js) on the pretend shell. Pick a scheme with the arg; the toolbar scheme colours the page around it." } } },
  args: { scheme: "Clinical Dark", fontSize: 14, cursor: "block" },
  argTypes: {
    scheme: { control: "select", options: Object.keys(THEMES).sort() },
    fontSize: { control: { type: "range", min: 9, max: 24 } },
    cursor: { control: "inline-radio", options: ["block", "bar", "underline"] },
  },
};

let last: TerminalView | null = null;

export const Colors = {
  render: ({ scheme, fontSize, cursor }: { scheme: string; fontSize: number; cursor: "block" | "bar" | "underline" }) => {
    last?.dispose();
    const box = document.createElement("div");
    box.style.cssText = "position:relative;width:760px;height:360px;margin:16px";
    const view = new TerminalView(createFakeBackend({ banner: "" }), { ...DEFAULT_CONFIG.terminal, "font-size": fontSize, "cursor-style": cursor }, parseScheme(scheme, THEMES[scheme]));
    last = view;
    box.append(view.el);
    requestAnimationFrame(async () => {
      await view.start();
      view.term.paste("colors\r");
      view.term.paste("ls\r");
    });
    return box;
  },
};

export const AllSchemes = {
  name: "All built-in schemes",
  render: () => {
    last?.dispose();
    const grid = document.createElement("div");
    grid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:12px;padding:16px";
    for (const name of Object.keys(THEMES).sort()) {
      const s = parseScheme(name, THEMES[name]);
      const card = document.createElement("div");
      card.style.cssText = `background:${s.background};color:${s.foreground};padding:12px 14px;font:13px/1.5 var(--mono);border:1px solid var(--line)`;
      const sw = s.palette.map((c) => `<span style="display:inline-block;width:20px;height:14px;background:${c}"></span>`).join("");
      card.innerHTML = `<div style="margin-bottom:6px;font-weight:700">${name}</div><div>${sw.slice(0, sw.length / 2)}</div><div>${sw.slice(sw.length / 2)}</div>
        <div style="margin-top:6px">$ <span style="color:${s.palette[2]}">cargo</span> test <span style="color:${s.palette[3]}">--release</span> <span style="background:${s.cursor};color:${s.cursorText}">&nbsp;</span></div>
        <div><span style="background:${s.selectionBackground};${s.selectionForeground ? `color:${s.selectionForeground}` : ""}">selected text</span> <span style="color:${s.palette[1]}">error</span> <span style="color:${s.palette[4]}">info</span></div>`;
      grid.append(card);
    }
    return grid;
  },
};
