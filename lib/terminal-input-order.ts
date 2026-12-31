export type TerminalCommand =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number };

export const TERMINAL_WRITER_ID = /^[a-zA-Z0-9_-]{1,64}$/;
export const TERMINAL_INPUT_GAP_MS = 10_000;

interface HeldCommand extends PromiseWithResolvers<boolean> {
  apply: () => void;
  timer: ReturnType<typeof setTimeout>;
}

// Keep the sequence for the shell's lifetime, even when a page is idle for hours.
export class TerminalInputOrder {
  private next = 1;
  private ended = false;
  private held = new Map<number, HeldCommand>();

  stop() {
    this.ended = true;
    for (const command of this.held.values()) {
      clearTimeout(command.timer);
      command.resolve(false);
    }
    this.held.clear();
  }

  async run(seq: number, apply: () => void): Promise<boolean> {
    if (seq < this.next) return true;
    if (this.ended) return false;
    if (seq > this.next) {
      const duplicate = this.held.get(seq);
      if (duplicate) return duplicate.promise;
      // Never skip a gap: the rest of a partial shell command could do something else.
      const timer = setTimeout(() => this.stop(), TERMINAL_INPUT_GAP_MS);
      timer.unref?.();
      const command = { ...Promise.withResolvers<boolean>(), apply, timer };
      this.held.set(seq, command);
      return command.promise;
    }

    let held: HeldCommand | undefined;
    try {
      apply();
      this.next++;
      while ((held = this.held.get(this.next))) {
        this.held.delete(this.next);
        clearTimeout(held.timer);
        held.apply();
        this.next++;
        held.resolve(true);
      }
    } catch (error) {
      held?.reject(error);
      this.stop();
      if (!held) throw error;
    }
    return true;
  }
}
