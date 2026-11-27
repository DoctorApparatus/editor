// The four docks around the terminal: left, right, top and bottom. Each one is an empty slot
// with tabs; extensions put panels into them (editor.panels.add({ side })). A side with no
// panels takes no space. Which side and panel are open, each side's size and panels the user
// or an agent moved are remembered across reloads.
import { h } from "./dom.ts";
import type { DockLayout, PanelOptions, Side } from "./extensions/editor-api";

export const SIDES: readonly Side[] = ["left", "right", "top", "bottom"];
const KEY = "editor.docks";
const OLD_KEY = "editor.dock";
const DEFAULT_SIZE: Record<Side, number> = { left: 320, right: 420, top: 160, bottom: 240 };
const MIN_SIZE: Record<Side, number> = { left: 160, right: 160, top: 40, bottom: 40 };
/** The terminal keeps at least this much room. */
const CENTER_MIN = { width: 320, height: 120 };
const DIVIDER = 5;

interface SideState {
  open: boolean;
  tab: string;
  /** null until the user drags the divider: the first panel's size (or the default) applies. */
  size: number | null;
}
interface State {
  sides: Record<Side, SideState>;
  /** Panels moved away from the side their extension asked for. */
  placed: Record<string, Side>;
}

interface Panel {
  id: string;
  owner: string;
  title: string;
  order: number;
  side: Side;
  size?: number;
  header: boolean;
  button: HTMLButtonElement;
  el: HTMLElement;
  rendered: boolean;
  render?(el: HTMLElement): void;
  onShow?(): void;
  onHide?(): void;
}

interface Dock {
  side: Side;
  el: HTMLElement;
  head: HTMLElement;
  tabBar: HTMLElement;
  body: HTMLElement;
  divider: HTMLElement;
  panels: Panel[];
  front: Panel | null;
}

export const isSide = (s: unknown): s is Side => typeof s === "string" && (SIDES as readonly string[]).includes(s);

function load(): State {
  const fresh = (): State => ({
    sides: {
      left: { open: true, tab: "", size: null },
      right: { open: true, tab: "docs.main", size: null },
      top: { open: true, tab: "", size: null },
      bottom: { open: true, tab: "", size: null },
    },
    placed: {},
  });
  const state = fresh();
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<State> | null;
    if (saved) {
      for (const s of SIDES) Object.assign(state.sides[s], saved.sides?.[s] ?? {});
      for (const [id, side] of Object.entries(saved.placed ?? {})) if (isSide(side)) state.placed[id] = side;
    } else {
      // The single side panel of earlier versions.
      const old = JSON.parse(localStorage.getItem(OLD_KEY) ?? "null") as { open?: boolean; tab?: string; width?: number } | null;
      if (old) state.sides.right = { open: old.open ?? true, tab: old.tab ?? "docs.main", size: old.width ?? null };
    }
  } catch {
    return fresh();
  }
  return state;
}

export interface Docks {
  /** Goes into the .app grid. */
  readonly elements: HTMLElement[];
  add(owner: string, options: PanelOptions): string;
  remove(id: string): void;
  show(id: string): void;
  hide(id: string): void;
  /** Opens or closes a side; without `open` it toggles. Opening shows its last panel. */
  toggle(side: Side, open?: boolean): void;
  /** The panel in front on that side, or null when the side is closed or empty. */
  shown(side: Side): string | null;
  isShown(id: string): boolean;
  sideOf(id: string): Side | null;
  move(id: string, side: Side): void;
  resize(side: Side, size: number): void;
  setTitle(id: string, title: string): void;
  has(id: string): boolean;
  layout(): DockLayout[];
  /** Applies sizes and visibility to the grid (after the window or the panels change). */
  apply(): void;
  /** Holds layout while extensions load; releasing applies it. */
  hold(on: boolean): void;
}

/** `onLayout` runs after anything moved (the terminal refits); `onClose` after a side closes. */
export function createDocks(app: HTMLElement, onLayout: () => void, onClose: () => void): Docks {
  const state = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
    } catch {
      // storage may be unavailable
    }
  };
  const panels = new Map<string, Panel>();

  const docks = {} as Record<Side, Dock>;
  for (const side of SIDES) {
    const tabBar = h("div.dock-tab-list", { role: "tablist" });
    const head = h("div.dock-tabs", null, tabBar, h("div.spacer"),
      h("button.btn.ghost.icon", { type: "button", title: "Hide", onclick: () => toggle(side, false) }, "×"));
    const body = h("div.dock-body");
    const vertical = side === "left" || side === "right";
    const el = h("aside.dock", { dataset: { side } }, head, body);
    const divider = h("div.divider", { role: "separator", "aria-orientation": vertical ? "vertical" : "horizontal", title: "Drag to resize", dataset: { side } });
    docks[side] = { side, el, head, tabBar, body, divider, panels: [], front: null };
    divider.addEventListener("pointerdown", (e) => drag(side, e));
  }

  function sizeOf(side: Side): number {
    const s = state.sides[side].size;
    if (s !== null) return s;
    return docks[side].panels.find((p) => p.size)?.size ?? DEFAULT_SIZE[side];
  }
  const visible = (side: Side) => state.sides[side].open && docks[side].panels.length > 0;

  function clampSizes() {
    const w = app.clientWidth || window.innerWidth;
    const hgt = (app.clientHeight || window.innerHeight) - (app.querySelector<HTMLElement>(".statusbar")?.offsetHeight ?? 34);
    const out = {} as Record<Side, number>;
    for (const side of SIDES) out[side] = visible(side) ? Math.max(MIN_SIZE[side], sizeOf(side)) : 0;
    // Too big for the window: shrink the bigger side first, never below a minimum.
    const fit = (a: Side, b: Side, room: number) => {
      let over = out[a] + out[b] - room;
      for (const side of out[a] >= out[b] ? [a, b] : [b, a]) {
        if (over <= 0 || !out[side]) continue;
        const cut = Math.min(over, out[side] - MIN_SIZE[side]);
        if (cut > 0) {
          out[side] -= cut;
          over -= cut;
        }
      }
    };
    fit("left", "right", w - CENTER_MIN.width - 2 * DIVIDER);
    fit("top", "bottom", hgt - CENTER_MIN.height - 2 * DIVIDER);
    return out;
  }

  // While extensions load, nothing is laid out or rendered: the remembered panels come to the
  // front once everything is there.
  let held = false;

  function apply() {
    if (held) return;
    const px = clampSizes();
    const d = (side: Side) => (px[side] ? DIVIDER : 0);
    app.style.gridTemplateColumns = `${px.left}px ${d("left")}px minmax(0, 1fr) ${d("right")}px ${px.right}px`;
    app.style.gridTemplateRows = `${px.top}px ${d("top")}px minmax(0, 1fr) ${d("bottom")}px ${px.bottom}px var(--bar-h)`;
    const mounted: Panel[] = [];
    for (const side of SIDES) {
      const dock = docks[side];
      const on = px[side] > 0;
      dock.el.hidden = !on;
      dock.divider.hidden = !on;
      // A lone panel that asked for no header (a toolbar, say) fills its side.
      dock.head.hidden = dock.panels.length === 1 && !dock.panels[0].header;
      dock.el.classList.toggle("headless", dock.head.hidden);
      if (on) {
        const p = dock.front ?? dock.panels.find((q) => q.id === state.sides[side].tab) ?? dock.panels[0];
        if (p && p.el.parentElement !== dock.body) {
          bringToFront(p);
          mounted.push(p);
        }
      }
    }
    save();
    onLayout();
    for (const p of mounted) call(p.onShow);
  }

  function renderTabs(dock: Dock) {
    dock.panels.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    dock.tabBar.replaceChildren(...dock.panels.map((p) => p.button));
  }

  function bringToFront(p: Panel) {
    const dock = docks[p.side];
    const prev = dock.front;
    dock.front = p;
    state.sides[p.side].tab = p.id;
    for (const q of dock.panels) {
      q.button.classList.toggle("active", q === p);
      q.button.setAttribute("aria-selected", String(q === p));
    }
    if (!p.rendered && p.render) {
      p.rendered = true;
      try {
        p.render(p.el);
      } catch (e) {
        p.el.replaceChildren(h("div.ext-error", null, `This panel failed to render: ${e}`));
      }
    }
    const prevMounted = prev && prev !== p && prev.el.parentElement === dock.body;
    dock.body.replaceChildren(p.el);
    if (prevMounted && prev) call(prev.onHide);
  }
  function call(fn?: () => void) {
    try {
      fn?.();
    } catch (e) {
      console.error(e);
    }
  }

  function show(id: string) {
    const p = panels.get(id);
    if (!p) return;
    state.sides[p.side].open = true;
    const was = docks[p.side].front === p && p.el.parentElement === docks[p.side].body;
    bringToFront(p);
    apply();
    if (!was) call(p.onShow);
  }

  function toggle(side: Side, open = !visible(side)) {
    const dock = docks[side];
    const wasOpen = visible(side);
    state.sides[side].open = open;
    if (!open && wasOpen && dock.front) {
      call(dock.front.onHide);
      dock.front.el.remove();
    }
    apply();
    if (!open) onClose();
  }

  function detach(p: Panel) {
    const dock = docks[p.side];
    dock.panels = dock.panels.filter((q) => q !== p);
    p.button.remove();
    if (dock.front === p) {
      dock.front = null;
      if (p.el.isConnected) call(p.onHide);
      p.el.remove();
    }
  }
  function attach(p: Panel, side: Side) {
    p.side = side;
    const dock = docks[side];
    dock.panels.push(p);
    renderTabs(dock);
    if (state.sides[side].tab === p.id && dock.front !== p) {
      dock.front?.el.remove();
      dock.front = null;
    }
  }

  function drag(side: Side, e: PointerEvent) {
    const divider = docks[side].divider;
    divider.setPointerCapture(e.pointerId);
    const r = app.getBoundingClientRect();
    const bar = app.querySelector<HTMLElement>(".statusbar")?.offsetHeight ?? 34;
    const move = (ev: PointerEvent) => {
      const raw = side === "left" ? ev.clientX - r.left
        : side === "right" ? r.right - ev.clientX
        : side === "top" ? ev.clientY - r.top
        : r.bottom - bar - ev.clientY;
      state.sides[side].size = Math.round(Math.max(MIN_SIZE[side], raw));
      apply();
    };
    divider.addEventListener("pointermove", move);
    divider.addEventListener("pointerup", () => {
      divider.removeEventListener("pointermove", move);
      // Keep what the grid could actually give it.
      const box = docks[side].el.getBoundingClientRect();
      state.sides[side].size = Math.round(side === "left" || side === "right" ? box.width : box.height) || state.sides[side].size;
      save();
    }, { once: true });
  }

  return {
    elements: SIDES.flatMap((s) => [docks[s].el, docks[s].divider]),
    add(owner, o) {
      const id = `${owner}.${o.id}`;
      if (panels.has(id)) throw new Error(`panel "${o.id}" is added twice`);
      if (o.side !== undefined && !isSide(o.side)) throw new Error(`panel "${o.id}": side must be "left", "right", "top" or "bottom", not ${JSON.stringify(o.side)}`);
      if (o.size !== undefined && !(Number.isFinite(o.size) && o.size > 0)) throw new Error(`panel "${o.id}": size must be a positive number of pixels`);
      const p: Panel = {
        id, owner, title: o.title, order: o.order ?? 50, side: "right", size: o.size, header: o.header ?? true,
        rendered: false, render: o.render, onShow: o.onShow, onHide: o.onHide,
        el: h("div.panel.ext-panel", { dataset: { extension: owner, panel: id } }),
        button: h("button.dock-tab", { type: "button", role: "tab", title: `${o.title} (${owner})`, onclick: () => show(id) }, o.title),
      };
      panels.set(id, p);
      attach(p, state.placed[id] ?? o.side ?? "right");
      apply();
      return id;
    },
    remove(id) {
      const p = panels.get(id);
      if (!p) return;
      panels.delete(id);
      detach(p);
      apply();
    },
    show,
    hide(id) {
      const p = panels.get(id);
      if (p && docks[p.side].front === p && visible(p.side)) toggle(p.side, false);
    },
    toggle,
    shown: (side) => (visible(side) ? (docks[side].front?.id ?? null) : null),
    isShown: (id) => {
      const p = panels.get(id);
      return !!p && visible(p.side) && docks[p.side].front === p;
    },
    sideOf: (id) => panels.get(id)?.side ?? null,
    move(id, side) {
      const p = panels.get(id);
      if (!p) throw new Error(`no panel "${id}"`);
      if (!isSide(side)) throw new Error(`side must be "left", "right", "top" or "bottom"`);
      state.placed[id] = side;
      if (p.side !== side) {
        detach(p);
        attach(p, side);
      }
      show(id);
    },
    resize(side, size) {
      if (!isSide(side)) throw new Error(`side must be "left", "right", "top" or "bottom"`);
      if (!(Number.isFinite(size) && size > 0)) throw new Error("size must be a positive number of pixels");
      state.sides[side].size = Math.round(size);
      apply();
    },
    setTitle(id, title) {
      const p = panels.get(id);
      if (!p) return;
      p.title = title;
      p.button.textContent = title;
      p.button.title = `${title} (${p.owner})`;
    },
    has: (id) => panels.has(id),
    layout: () => {
      const px = clampSizes();
      return SIDES.map((side) => ({
        side,
        open: visible(side),
        size: px[side] || sizeOf(side),
        front: docks[side].front?.id ?? null,
        panels: docks[side].panels.map((p) => ({ id: p.id, title: p.title, extension: p.owner })),
      }));
    },
    apply,
    hold(on) {
      held = on;
      if (!on) apply();
    },
  };
}
