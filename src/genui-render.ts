// Renders generative-UI specs (src/core/genui.ts) with the shared UI kit. A core service: the
// canvas extension and any other extension use it through editor.genui.render().
import DOMPurify from "dompurify";
import { marked } from "marked";
import { atoms, molecules } from "@apparatus/ui-kit";
import type { UiNode } from "./core/genui.ts";
import { h } from "./dom.ts";

type Factory = (props?: Record<string, unknown>) => { el: HTMLElement };
const KIT = new Map<string, Factory>([
  ...Object.entries(atoms).map(([n, f]) => [`atoms.${n}`, f as Factory] as const),
  ...Object.entries(molecules).map(([n, f]) => [`molecules.${n}`, f as Factory] as const),
]);
export const KIT_TYPES: ReadonlySet<string> = new Set(KIT.keys());

/** Markdown to sanitized HTML. */
export const markdown = (text: string) => DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true }) as string);

/** Renders a validated spec; button clicks call onAction(action). */
export function renderNode(node: UiNode, onAction: (action: string) => void): HTMLElement {
  const kids = () => (node.children ?? []).map((c) => renderNode(c, onAction));
  const p = node.props ?? {};
  switch (node.type) {
    case "stack":
    case "row":
    case "card":
    case "grid": {
      const el = h(`div.gen-${node.type}`, null, ...kids());
      if (node.gap !== undefined) el.style.gap = `${node.gap}px`;
      return el;
    }
    case "text":
      return h(`div.gen-text.gen-${node.variant ?? "body"}`, null, node.text ?? "");
    case "markdown": {
      const el = h("div.gen-markdown.markdown");
      el.innerHTML = markdown(node.text ?? "");
      return el;
    }
    case "code":
      return h("pre.gen-code", null, h("code", null, node.text ?? ""));
    case "button":
      return h(`button.gen-button${node.variant === "primary" ? ".primary" : ""}`, { type: "button", onclick: () => onAction(node.action ?? node.label ?? "") }, node.label ?? node.text ?? "");
    case "divider":
      return h("hr.gen-divider");
    case "spacer":
      return h("div.gen-spacer");
    case "badge":
      return h(`span.gen-badge.tone-${node.variant ?? "info"}`, null, node.text ?? "");
    case "progress": {
      const value = Math.max(0, Math.min(1, Number(p.value ?? 0)));
      return h("div.gen-progress", null, h("div.gen-progress-bar", null, h("span", { style: `width:${value * 100}%` })), p.label ? h("div.gen-muted", null, String(p.label)) : null);
    }
    case "kv": {
      const items = Array.isArray(p.items) ? (p.items as unknown[][]) : [];
      return h("dl.gen-kv", null, ...items.flatMap(([k, v]) => [h("dt", null, String(k)), h("dd", null, String(v))]));
    }
    default: {
      const factory = KIT.get(node.type);
      if (!factory) return h("div.gen-error", null, `unknown type ${node.type}`);
      return h("div.gen-kit", null, factory(p).el);
    }
  }
}
