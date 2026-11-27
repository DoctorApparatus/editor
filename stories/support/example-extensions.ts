// Extensions for Storybook, read from the repo: the built-ins (extensions/) and the examples
// (examples/extensions/), as fake-backend extensions. Plus a broken one to show failures.
import type { FakeExtension } from "./fake-backend.ts";

type Raw = Record<string, string>;
const builtinFiles = import.meta.glob("../../extensions/*/*", { query: "?raw", import: "default", eager: true }) as Raw;
const exampleFiles = import.meta.glob("../../examples/extensions/*/*", { query: "?raw", import: "default", eager: true }) as Raw;

function fromFolder(raw: Raw): Record<string, FakeExtension> {
  const out: Record<string, FakeExtension> = {};
  for (const [path, text] of Object.entries(raw)) {
    const [name, file] = path.split("/").slice(-2);
    out[name] ??= { files: {} };
    out[name].files[file] = text;
  }
  for (const [name, e] of Object.entries(out)) {
    const toml = e.files["extension.toml"];
    if (!toml) {
      delete out[name];
      continue;
    }
    const list = (key: string) => [...(new RegExp(`^${key} = \\[(.*)\\]`, "m").exec(toml)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    e.description = /^description = "(.*)"/m.exec(toml)?.[1] ?? "";
    e.styles = list("styles");
    e.process = list("process");
  }
  return out;
}

export const BUILTIN_EXTENSIONS = fromFolder(builtinFiles);
export const EXAMPLE_EXTENSIONS = fromFolder(exampleFiles);

// git-panel's background program, faked: answers "status" and "watch" with sample data.
EXAMPLE_EXTENSIONS["git-panel"].respond = (method, params) => {
  const dir = (params as { dir?: string } | null)?.dir ?? "/home/you/project";
  if (method === "watch") return true;
  if (method === "status") {
    return {
      dir, repo: true, branch: "main...origin/main [ahead 1]",
      changes: [{ code: " M", path: "src/workspace.ts" }, { code: "??", path: "extensions/git-panel/" }],
      commits: [
        { hash: "a1b2c3d", subject: "Extensions can run background programs", when: "2 minutes ago" },
        { hash: "e4f5a6b", subject: "Built-in panels are extensions now", when: "1 hour ago" },
      ],
    };
  }
  throw new Error(`unknown method ${method}`);
};

export const BROKEN_EXTENSION: Record<string, FakeExtension> = {
  "broken-demo": {
    description: "Throws while activating, to show how failures look",
    files: { "index.js": 'export function activate(editor) { editor.commands.add({ id: "x", label: "Clash", key: "Ctrl+Shift+T", run() {} }); }' },
  },
};
