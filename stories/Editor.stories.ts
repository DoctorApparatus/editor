import { mountWorkspace, wait } from "./support/mount.ts";
import { BROKEN_EXTENSION, BUILTIN_EXTENSIONS, EXAMPLE_EXTENSIONS } from "./support/example-extensions.ts";

export default {
  title: "Editor/Workspace",
  parameters: {
    docs: {
      description: {
        component:
          "The whole window against a fake backend. The core is only the terminal tabs, the empty side panel and status bar; every panel and status item comes from the built-in extensions in extensions/ (the same files the app ships).",
      },
    },
  },
};

export const Default = { render: () => mountWorkspace({}, (ws) => ws.tabs.current?.term.paste("colors\r")) };

export const CoreOnly = {
  name: "Core only (every built-in switched off)",
  render: () => mountWorkspace({ config: { extensions: { disabled: Object.keys(BUILTIN_EXTENSIONS) } } }),
};

export const WithExamples = {
  name: "With the example extensions and a broken one",
  render: () => mountWorkspace({ extensions: { ...EXAMPLE_EXTENSIONS, ...BROKEN_EXTENSION } }, (ws) => ws.run("extensions")),
};

export const YourCopyOfDocs = {
  name: "Your copy of a built-in (docs, changed)",
  render: () =>
    mountWorkspace({
      extensions: {
        docs: {
          ...BUILTIN_EXTENSIONS.docs,
          files: { ...BUILTIN_EXTENSIONS.docs.files, "index.js": BUILTIN_EXTENSIONS.docs.files["index.js"].replace('title: "Documents"', 'title: "Notes"') },
        },
      },
    }, (ws) => ws.run("extensions")),
};

export const SafeMode = {
  name: "Safe mode",
  render: () => mountWorkspace({ extensions: { ...EXAMPLE_EXTENSIONS }, safe: true }, (ws) => ws.run("extensions")),
};

export const ConfigProblems = {
  name: "With config problems",
  render: () => mountWorkspace({ problems: ["terminal.font-size 90 is outside 6..72", "agent.base-url \"localhost\" must start with http:// or https://"] }),
};

export const PaletteChrome = {
  name: "Window in the clinical palette",
  parameters: { ownChrome: true },
  render: () => mountWorkspace({ config: { terminal: { chrome: "clinical", scheme: "Classic" } as never } }),
};

export const TwoTabs = {
  name: "Side panel hidden, two tabs",
  render: () => mountWorkspace({}, async (ws) => {
    ws.run("toggle-dock");
    await ws.tabs.add();
    await wait(50);
    ws.tabs.current?.term.paste("ls\r");
  }),
};
