export const DEFAULT_CUSTOM_UI_COLUMNS = 92;
export const DEFAULT_CUSTOM_UI_ROWS = 40;
export const NO_TERMINAL_HANDOVER = "Pi Web draws this extension's UI in the browser and has no terminal to hand over (tui.stop/tui.start)";

export interface HeadlessCustomUiTerminal {
  readonly columns: number;
  readonly rows: number;
  readonly kittyProtocolActive: false;
  write(data: string): void;
}

export interface HeadlessCustomUiTui {
  readonly terminal: HeadlessCustomUiTerminal;
  requestRender(force?: boolean): void;
  getShowHardwareCursor(): boolean;
  setShowHardwareCursor(enabled: boolean): void;
  stop(): never;
  start(): never;
}

// Fixed own properties: data enumerable, methods not, as on pi's classes.
const fixed = (value: unknown): PropertyDescriptor => ({
  value, enumerable: typeof value !== "function", writable: false, configurable: false,
});

/**
 * The `tui` a custom() factory gets. Its size and methods are fixed, but neither object is frozen,
 * as pi's TUI and terminal are not: extensions keep their own state on them (gentle-pi keys its
 * sidebar on `tui.terminal`). Raw terminal writes (pi-permission-system's notification) mean nothing
 * to the page and are dropped; the hardware cursor flag is remembered for dialogs that save and
 * restore it (pi-goal-x), while the page draws no cursor of its own.
 */
export function createHeadlessCustomUiTui(
  requestRender: (force?: boolean) => void,
  columns = DEFAULT_CUSTOM_UI_COLUMNS,
  rows = DEFAULT_CUSTOM_UI_ROWS,
): HeadlessCustomUiTui {
  const terminal = Object.defineProperties({}, {
    columns: fixed(columns),
    rows: fixed(rows),
    kittyProtocolActive: fixed(false),
    write: fixed(() => {}),
  }) as HeadlessCustomUiTerminal;

  const noTerminalHandover = (): never => { throw new Error(NO_TERMINAL_HANDOVER); };
  let showHardwareCursor = false;
  return Object.defineProperties({}, {
    terminal: fixed(terminal),
    requestRender: fixed(requestRender),
    getShowHardwareCursor: fixed(() => showHardwareCursor),
    setShowHardwareCursor: fixed((enabled: boolean) => { showHardwareCursor = enabled === true; }),
    stop: fixed(noTerminalHandover),
    start: fixed(noTerminalHandover),
  }) as HeadlessCustomUiTui;
}
