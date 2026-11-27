// Generative UI: a small JSON tree an agent can emit, rendered with the shared UI kit.
//
//   { "type": "stack", "children": [
//       { "type": "text", "text": "Build finished", "variant": "title" },
//       { "type": "molecules.StatusLine", "props": { "line": "3 warnings" } },
//       { "type": "row", "children": [ { "type": "button", "label": "Open log", "action": "open-log" } ] } ] }
//
// Layout and text nodes are built in; "atoms.X" / "molecules.X" are UI kit components with
// their props. Buttons don't run anything: they report their `action` to whoever shows the canvas.

export interface UiNode {
  type: string;
  props?: Record<string, unknown>;
  children?: UiNode[];
  text?: string;
  variant?: string;
  label?: string;
  action?: string;
  gap?: number;
}

export const LAYOUT_TYPES = ["stack", "row", "card", "grid"] as const;
export const LEAF_TYPES = ["text", "markdown", "code", "button", "divider", "spacer", "badge", "progress", "kv"] as const;
export const TEXT_VARIANTS = ["title", "heading", "body", "muted", "mono"] as const;

export const LIMITS = { depth: 12, nodes: 500, text: 20_000 };

export interface Problem {
  path: string;
  message: string;
}

/** Checks a spec before rendering; `kit` lists the "atoms.X"/"molecules.X" names that exist. */
export function validate(spec: unknown, kit: ReadonlySet<string>): Problem[] {
  const problems: Problem[] = [];
  let count = 0;
  const visit = (node: unknown, path: string, depth: number) => {
    if (++count > LIMITS.nodes) {
      if (count === LIMITS.nodes + 1) problems.push({ path, message: `more than ${LIMITS.nodes} nodes` });
      return;
    }
    if (depth > LIMITS.depth) return void problems.push({ path, message: `nested deeper than ${LIMITS.depth}` });
    if (!node || typeof node !== "object" || Array.isArray(node)) return void problems.push({ path, message: "expected an object with a type" });
    const n = node as UiNode;
    if (typeof n.type !== "string") return void problems.push({ path, message: "missing type" });
    const known = (LAYOUT_TYPES as readonly string[]).includes(n.type) || (LEAF_TYPES as readonly string[]).includes(n.type) || kit.has(n.type);
    if (!known) problems.push({ path, message: `unknown type "${n.type}"` });
    if (n.props !== undefined && (typeof n.props !== "object" || n.props === null || Array.isArray(n.props))) problems.push({ path, message: "props must be an object" });
    if (typeof n.text === "string" && n.text.length > LIMITS.text) problems.push({ path, message: `text longer than ${LIMITS.text}` });
    if (n.type === "text" && n.variant !== undefined && !(TEXT_VARIANTS as readonly string[]).includes(n.variant)) problems.push({ path, message: `unknown text variant "${n.variant}"` });
    if (n.children !== undefined) {
      if (!Array.isArray(n.children)) problems.push({ path, message: "children must be a list" });
      else n.children.forEach((c, i) => visit(c, `${path}.children[${i}]`, depth + 1));
    }
  };
  visit(spec, "$", 0);
  return problems;
}

/** Parses JSON text into a spec, with the parse error as a problem. */
export function parseSpec(text: string, kit: ReadonlySet<string>): { spec: UiNode | null; problems: Problem[] } {
  let spec: unknown;
  try {
    spec = JSON.parse(text);
  } catch (e) {
    return { spec: null, problems: [{ path: "$", message: (e as Error).message }] };
  }
  const problems = validate(spec, kit);
  return { spec: problems.length ? null : (spec as UiNode), problems };
}

/** Examples for the canvas panel (and Storybook). */
export const EXAMPLES: Record<string, UiNode> = {
  "Build result": {
    type: "card",
    children: [
      { type: "row", children: [{ type: "text", text: "cargo build --release", variant: "mono" }, { type: "spacer" }, { type: "badge", text: "passed", variant: "ok" }] },
      { type: "kv", props: { items: [["Time", "41.2 s"], ["Warnings", "3"], ["Binary", "12.4 MB"]] } },
      { type: "progress", props: { value: 1, label: "All 214 tests passed" } },
      { type: "row", children: [{ type: "button", label: "Show warnings", action: "show-warnings" }, { type: "button", label: "Run", action: "run", variant: "primary" }] },
    ],
  },
  "Now playing": {
    type: "card",
    children: [
      { type: "atoms.Eyebrow", props: { text: "Now playing" } },
      { type: "molecules.TrackInfo", props: { title: "Low tide", subtitle: "Demo artist" } },
      { type: "molecules.TransportControls", props: { playing: true } },
    ],
  },
  "Plan": {
    type: "stack",
    children: [
      { type: "text", text: "Refactor plan", variant: "title" },
      { type: "markdown", text: "1. Extract the **parser** into `core/`\n2. Add tests for edge cases\n3. Switch callers over\n\n> Estimated: about 2 hours" },
      { type: "molecules.TaskRow", props: { title: "Extract parser", due: { text: "today", tone: "today" } } },
      { type: "molecules.TaskRow", props: { title: "Edge case tests" } },
      { type: "row", children: [{ type: "button", label: "Start", action: "start", variant: "primary" }, { type: "button", label: "Edit plan", action: "edit" }] },
    ],
  },
  "Weather": {
    type: "grid",
    children: [
      { type: "molecules.WeatherSummary", props: { icon: "sun", temp: "18°", meta: "Berlin · clear" } },
      { type: "molecules.EventSummary", props: { when: "14:00", title: "Design review", location: "Room 2" } },
      { type: "molecules.TimerReadout", props: { time: "24:13", label: "Focus" } },
    ],
  },
};
