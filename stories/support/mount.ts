import { createWorkspace, type Workspace } from "../../src/workspace.ts";
import { BUILTIN_EXTENSIONS } from "./example-extensions.ts";
import { createFakeBackend, type FakeOptions } from "./fake-backend.ts";

let current: Workspace | null = null;

/** The whole editor (with the built-in extensions) in a full-height box; the previous story's workspace is disposed. */
export function mountWorkspace(opts: FakeOptions = {}, then?: (ws: Workspace) => void | Promise<void>): HTMLElement {
  current?.dispose();
  current = null;
  try {
    localStorage.removeItem("editor.dock");
    localStorage.removeItem("editor.docks");
  } catch {
    // ignore
  }
  const root = document.createElement("div");
  root.style.cssText = "height: 100vh";
  requestAnimationFrame(async () => {
    current = await createWorkspace(createFakeBackend({ builtins: BUILTIN_EXTENSIONS, ...opts }), root);
    await then?.(current);
  });
  return root;
}

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
