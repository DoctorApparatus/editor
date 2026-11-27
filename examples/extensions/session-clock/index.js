// @ts-check
// Example extension: a status-bar item with the time since the editor started (kept across UI
// reloads). Clicking it shows a summary in the canvas, built from UI kit molecules. Shows how to
// clean up a timer with onDispose.

/** @param {import("../editor-api").EditorApi} editor */
export function activate(editor) {
  // sessionStorage lives as long as the window, so the clock survives extension reloads.
  const started = Number(sessionStorage.getItem("session-clock.started")) || Date.now();
  sessionStorage.setItem("session-clock.started", String(started));

  const elapsed = () => {
    const min = Math.floor((Date.now() - started) / 60000);
    return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
  };

  const item = editor.status.add({ id: "clock", text: elapsed(), title: "Time since the editor opened (click for a summary)", onClick: summary });
  const timer = setInterval(() => item.set(elapsed()), 15000);
  editor.onDispose(() => clearInterval(timer));

  function summary() {
    const s = editor.scheme.current();
    editor.canvas.show({
      type: "card",
      children: [
        { type: "atoms.Eyebrow", props: { text: "This session" } },
        { type: "molecules.TimerReadout", props: { time: elapsed(), label: "open" } },
        { type: "kv", props: { items: [["Scheme", s.name], ["Started", new Date(started).toLocaleTimeString()]] } },
        { type: "row", children: [{ type: "button", label: "Pick another scheme", action: "scheme" }] },
      ],
    });
  }
  editor.canvas.onAction((action) => {
    if (action === "scheme") editor.commands.run("scheme-picker.open");
  });
}
