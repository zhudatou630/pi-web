export const DEFAULT_CUSTOM_UI_COLUMNS = 92;
export const DEFAULT_CUSTOM_UI_ROWS = 40;
export const NO_TERMINAL_HANDOVER = "Pi Web draws this extension's UI in the browser and has no terminal to hand over (tui.stop/tui.start)";

export interface HeadlessCustomUiTerminal {
  readonly columns: number;
  readonly rows: number;
  readonly kittyProtocolActive: false;
}

export interface HeadlessCustomUiTui {
  readonly terminal: HeadlessCustomUiTerminal;
  requestRender(force?: boolean): void;
  stop(): never;
  start(): never;
}

export function createHeadlessCustomUiTui(
  requestRender: (force?: boolean) => void,
  columns = DEFAULT_CUSTOM_UI_COLUMNS,
  rows = DEFAULT_CUSTOM_UI_ROWS,
): HeadlessCustomUiTui {
  const terminal = Object.freeze({
    columns,
    rows,
    kittyProtocolActive: false as const,
  });

  const noTerminalHandover = (): never => { throw new Error(NO_TERMINAL_HANDOVER); };
  return Object.freeze({ terminal, requestRender, stop: noTerminalHandover, start: noTerminalHandover });
}
