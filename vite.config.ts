import { fileURLToPath } from "node:url";
import { defineConfig, searchForWorkspaceRoot } from "vite";

// The shared UI kit is a sibling repo (../ui-kit, linked as @apparatus/ui-kit).
const kit = fileURLToPath(new URL("../ui-kit", import.meta.url));

export default defineConfig({
  clearScreen: false,
  server: {
    port: 1440,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), kit] },
  },
});
