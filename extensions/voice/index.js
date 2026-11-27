// @ts-check
// Built-in extension: the voice bar on the left of the status bar. A placeholder until
// speech-to-text exists: the button and Ctrl+Shift+Space toggle a "listening" state so the flow
// can be tried; nothing is recorded.

/** @param {import("../editor-api").EditorApi} editor */
export function activate(editor) {
  const { h } = editor;
  const IDLE = "Voice input (Ctrl+Shift+Space): not connected yet";
  let listening = false;

  const item = editor.status.add({ id: "bar", text: "", side: "left", order: 0, title: "Voice input" });
  const button = editor.ui.atoms.Button({ variant: "round", icon: "mic", ariaLabel: "Voice input", act: "voice" });
  button.el.addEventListener("click", (e) => {
    e.stopPropagation();
    toggle();
  });
  const meter = h("span.voice-meter", { hidden: true }, ...Array.from({ length: 5 }, () => h("i")));
  const label = h("span.voice-status", null, IDLE);
  const bar = h("span.voice-bar", null, button.el, meter, label);
  // The status item is a button; host our own content in it.
  item.el.replaceChildren(bar);
  item.el.classList.add("voice-item");

  editor.commands.add({ id: "toggle", label: "Voice input", key: "Ctrl+Shift+Space", run: () => toggle() });

  function toggle() {
    listening = !listening;
    button.set({ variant: listening ? "solid" : "round", icon: listening ? "stop" : "mic" });
    meter.hidden = !listening;
    bar.classList.toggle("listening", listening);
    label.textContent = listening ? "Listening (preview, nothing is recorded)" : IDLE;
  }
}
