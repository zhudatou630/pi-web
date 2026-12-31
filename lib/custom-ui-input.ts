type CustomUiCommand = { type: "extension_ui_input"; id: string; data: string | string[] };
type Send = (command: CustomUiCommand, signal: AbortSignal) => Promise<void>;
type Panel = { keys: string[]; done?: Promise<void> };

/** One POST at a time per panel. pi-tui matches whole keys, not a concatenated stream. */
export function createCustomUiInputQueue() {
  const panels = new Map<string, Panel>();

  async function drain(panel: Panel, command: CustomUiCommand, send: Send) {
    const { id } = command;
    while (true) {
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), 15_000);
      try {
        await send(command, controller.signal);
      } catch (error) {
        // Delivery is unknown: neither retry nor send Enter after a possibly lost move.
        panel.keys.length = 0;
        console.error("Failed to send extension custom UI input:", error);
      } finally {
        clearTimeout(deadline);
      }
      if (panels.get(id) !== panel) return;
      if (panel.keys.length) command = { type: "extension_ui_input", id, data: panel.keys.splice(0) };
      else {
        panels.delete(id);
        return;
      }
    }
  }

  return {
    enqueue(command: CustomUiCommand, send: Send) {
      const { id } = command;
      let panel = panels.get(id);
      if (!panel) {
        panel = { keys: [] };
        panels.set(id, panel);
        panel.done = drain(panel, command, send);
      } else if (typeof command.data === "string") panel.keys.push(command.data);
      else panel.keys.push(...command.data);
      return panel.done;
    },
    // A close can arrive over SSE before the POST returns its startupPending flag.
    // Drop unsent work but let that acknowledgement finish.
    close(id: string) { panels.delete(id); },
    clearExcept(pending?: ReadonlySet<string>) {
      for (const id of panels.keys()) if (!pending?.has(id)) panels.delete(id);
    },
  };
}
