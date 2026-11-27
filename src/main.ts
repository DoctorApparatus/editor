import "@apparatus/ui-kit/fonts.css";
import "./style.css";
import { tauriBackend } from "./backend-tauri.ts";
import { createWorkspace } from "./workspace.ts";

createWorkspace(tauriBackend, document.getElementById("app")!)
  .then((ws) => {
    // Handy from the devtools console, and the hook for the agent later:
    // editor.canvas.show({ type: "text", text: "hello" })
    Object.assign(window, { editor: ws });
  })
  .catch((e) => {
    document.body.textContent = `The editor failed to start: ${e}`;
    console.error(e);
  });
