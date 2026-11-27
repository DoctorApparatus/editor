/**
 * Storybook for the editor: the workspace and every panel against a fake backend
 * (stories/support/fake-backend.ts), plus the shared UI kit's own stories from ../ui-kit.
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const linked = resolve(here, "../node_modules/@apparatus/ui-kit");
const kit = existsSync(linked) ? realpathSync(linked) : resolve(here, "../../ui-kit");
const hasKit = existsSync(`${kit}/stories`);

export default {
  framework: { name: "@storybook/html-vite", options: {} },
  stories: ["../stories/**/*.stories.ts", ...(hasKit ? [`${kit}/stories/**/*.stories.js`] : [])],
  core: { disableTelemetry: true },
  async viteFinal(config) {
    config.server = { ...config.server, port: undefined, strictPort: false };
    config.server.fs = { ...config.server.fs, allow: [...(config.server.fs?.allow ?? []), resolve(here, ".."), kit] };
    config.resolve = config.resolve || {};
    const alias = { "@ui-kit/host": `${kit}/storybook/host.js` };
    config.resolve.alias = Array.isArray(config.resolve.alias)
      ? [...config.resolve.alias, ...Object.entries(alias).map(([find, replacement]) => ({ find, replacement }))]
      : { ...config.resolve.alias, ...alias };
    return config;
  },
};
