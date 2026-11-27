import "@apparatus/ui-kit/fonts.css";
import "@apparatus/ui-kit/storybook/preview.css";
import "../src/style.css";
import { applyChrome } from "../src/chrome.ts";
import { parseScheme } from "../src/core/scheme.ts";
import { THEMES } from "../stories/support/fake-backend.ts";

/** @type { import('@storybook/html').Preview } */
export default {
  globalTypes: {
    scheme: {
      description: "Terminal colour scheme (the window follows it)",
      toolbar: { title: "Scheme", icon: "paintbrush", items: Object.keys(THEMES).sort(), dynamicTitle: true },
    },
  },
  initialGlobals: { scheme: "Clinical Dark" },
  decorators: [
    (story, { globals, parameters }) => {
      if (!parameters.ownChrome) applyChrome("scheme", parseScheme(globals.scheme, THEMES[globals.scheme] ?? ""));
      return story();
    },
  ],
  parameters: {
    layout: "fullscreen",
    options: { storySort: { order: ["Editor", "Panels", "Terminal", "Foundations", "Atoms", "Molecules"] } },
  },
};
