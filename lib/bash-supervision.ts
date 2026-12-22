import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type createBashToolDefinition,
  type BashToolOptions,
  type ExtensionAPI,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { BASH_STATUS_TYPE, type BashCommandEvent, type BashEnding } from "./bash-status";
import type { AgentSessionLike } from "./pi-types";

/**
 * Lets the agent supervise its own commands: a bash call that runs long returns while the command
 * keeps going, and the run cannot settle before the command ended. See docs/bash-supervision.md.
 */

/** First hand-back, then the gaps between later check-ins; the last repeats (under Anthropic's 5 min cache TTL). */
const CHECK_IN_MS = [60_000, 120_000, 240_000];
/** Progress text per check-in; the ending carries bash's normal full output. */
const PROGRESS_CHARS = 2_000;

/** bash or powershell: pi builds both from one definition type. */
type ShellDefinition = ReturnType<typeof createBashToolDefinition>;
type ShellResult = Awaited<ReturnType<ShellDefinition["execute"]>>;

interface Command {
  toolCallId: string;
  toolName: string;
  command: string;
  startedAt: number;
  lastOutputAt: number;
  output: string;
  /** Output the model has already been shown. */
  reported: string;
  /** Set once the call returned while the command kept running; deleting the file stops the command. */
  stopFile?: string;
  checkIns: number;
  nextCheckInAt: number;
  /** Read by the model and, on the card, by the user. */
  stoppedBy?: "The agent" | "The user";
  ending?: BashEnding;
  controller: AbortController;
  /** Settles once `ending` is set. */
  ended: Promise<void>;
  /** Ends the bash call's own wait. */
  release: () => void;
}

const textOf = (result: Pick<ShellResult, "content">) => result.content.map((block) => block.type === "text" ? block.text : "").join("");
const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;
const firstLine = (command: string) => command.trim().split("\n", 1)[0].slice(0, 200);

function progress(command: Command): string {
  const fresh = command.output.startsWith(command.reported) ? command.output.slice(command.reported.length) : command.output;
  command.reported = command.output;
  const tail = fresh.length > PROGRESS_CHARS ? `[...]${fresh.slice(-PROGRESS_CHARS)}` : fresh;
  return tail.trim() ? `Output since the last report:\n${tail}` : "No new output.";
}

export class BashSupervisor {
  private readonly commands = new Map<string, Command>();
  /** Calls made by another tool (a codemode script), which needs the complete result. */
  private readonly nested = new Set<string>();
  private queued = { steering: 0, followUp: 0 };
  private wakeRun: () => void = () => {};
  /** The latest stopAll(); the run settles only after its commands ended and that is recorded. */
  private stopping: Promise<void> = Promise.resolve();
  private inner?: AgentSessionLike;
  onChange?: (event: BashCommandEvent) => void;

  constructor(private readonly checkInMs: readonly number[] = CHECK_IN_MS) {}

  /** One of pi's shell tools, handing long commands back to the model. Options are read per call. */
  createTool(create: typeof createBashToolDefinition, cwd: string, options: () => BashToolOptions): ShellDefinition {
    const display = create(cwd);
    return {
      ...display,
      // Kept to one sentence: the hand-back itself explains what to do.
      description: `${display.description} After ${seconds(this.checkInMs[0])} you get control back while the command keeps running (not inside codemode).`,
      execute: (...args) => {
        const tool = create(cwd, options());
        return this.nested.has(args[0]) ? tool.execute(...args) : this.execute(tool, ...args);
      },
    };
  }

  private async execute(tool: ShellDefinition, ...args: Parameters<ShellDefinition["execute"]>): Promise<ShellResult> {
    const [toolCallId, params, signal, onUpdate, ctx] = args;
    const now = performance.now();
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    const command: Command = {
      toolCallId, toolName: tool.name, command: params.command, startedAt: now, lastOutputAt: now, output: "", reported: "",
      checkIns: 0, nextCheckInAt: now + this.checkInMs[0],
      controller: new AbortController(), ended: Promise.resolve(), release,
    };
    const abort = () => command.controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    this.commands.set(toolCallId, command);
    this.emitRunning(command);

    const run = tool.execute(toolCallId, params, command.controller.signal, (update) => {
      const output = textOf(update);
      if (output !== command.output) command.lastOutputAt = performance.now();
      command.output = output;
      if (command.stopFile) this.emitRunning(command);
      else onUpdate?.(update);
    }, ctx).catch((error: unknown) => {
      if (!command.stoppedBy) throw error;
      throw new Error((error instanceof Error ? error.message : String(error)).replace(/Command aborted$/, `${command.stoppedBy} stopped this command.`));
    });
    command.ended = run.then(
      (result) => this.end(command, textOf(result), result.isError === true),
      (error: unknown) => this.end(command, error instanceof Error ? error.message : String(error), true),
    ).finally(() => signal?.removeEventListener("abort", abort));

    const timer = setTimeout(release, this.checkInMs[0]);
    await Promise.race([command.ended, released]);
    clearTimeout(timer);
    if (command.ending || command.controller.signal.aborted) return run;

    try {
      this.watchStopFile(command);
    } catch {
      return run; // No usable temp directory: the model could not stop the command, so keep the blocking call.
    }
    this.schedule(command);
    this.emitRunning(command);
    return {
      content: [{ type: "text", text: `${this.runningText(command)}\n\n`
        + "To wait, end your reply instead of sleeping or polling: the command keeps running and you are told when it ends, with check-ins until then.\n"
        + "Silence alone does not mean it is stuck.\n"
        + "Stop servers and watchers when done with them, or this run never finishes." }],
      details: undefined,
    };
  }

  /**
   * The model stops a command with its own shell by deleting this file. A `kill` would need the process
   * id, which pi does not expose, and differs per shell and platform; this ends it the way Stop does.
   */
  private watchStopFile(command: Command): void {
    const path = join(tmpdir(), `pi-web-running-${randomUUID()}`);
    writeFileSync(path, "");
    command.stopFile = path.replaceAll("\\", "/"); // Both Git Bash and PowerShell take forward slashes.
    const poll = setInterval(() => {
      if (!command.ending && !existsSync(path)) this.stop(command.toolCallId, "The agent");
    }, 250);
    void command.ended.then(() => {
      clearInterval(poll);
      rmSync(path, { force: true });
    }).catch(() => {}); // A leftover empty file is harmless.
  }

  private end(command: Command, text: string, isError: boolean): void {
    command.ending = { toolCallId: command.toolCallId, text, isError, durationMs: Math.round(performance.now() - command.startedAt) };
    // The bash call returns the result itself, or stopAll() already took the command over.
    if (!command.stopFile) this.commands.delete(command.toolCallId);
    this.onChange?.(this.endedEvent(command));
    if (command.stopFile) this.wakeRun();
  }

  private schedule(command: Command): void {
    command.checkIns += 1;
    command.nextCheckInAt = performance.now() + this.checkInMs[Math.min(command.checkIns, this.checkInMs.length - 1)];
  }

  private runningText(command: Command): string {
    return `Still running after ${seconds(performance.now() - command.startedAt)}: ${firstLine(command.command)}\n${progress(command)}\nTo stop it: rm '${command.stopFile}'`;
  }

  private get handedBack(): Command[] {
    return [...this.commands.values()].filter((command) => command.stopFile);
  }

  /** True while the model's reply can only be a wait: a command it left running has not been reported as ended. */
  get waiting(): boolean {
    return this.handedBack.length > 0;
  }

  /** News for the model, consuming the endings it carries. */
  private status(commands: Command[]) {
    const ended: BashEnding[] = [];
    const parts = commands.map((command) => {
      if (!command.ending) {
        this.schedule(command);
        return this.runningText(command);
      }
      this.commands.delete(command.toolCallId);
      ended.push(command.ending);
      return `Ended after ${seconds(command.ending.durationMs)}: ${firstLine(command.command)}\n${command.ending.text}`;
    });
    return {
      customType: BASH_STATUS_TYPE,
      content: `Status of commands you started, not a message from the user.\n\n${parts.join("\n\n")}`,
      display: false,
      details: { ended },
    };
  }

  /** Only the handlers, no tool: they stay when a user's shell extension replaces ours, and `ext:*` cannot pick them. */
  readonly handlers: InlineExtension = { name: "bash-supervision", hidden: true, factory: (pi) => this.register(pi) };

  register(pi: ExtensionAPI): void {
    pi.on("tool_execution_start", (event) => {
      if (event.parentToolCallId) this.nested.add(event.toolCallId);
    });
    pi.on("tool_execution_end", (event) => { this.nested.delete(event.toolCallId); });
    pi.on("turn_end", (event) => {
      const ended = this.handedBack.filter((command) => command.ending);
      if (event.outcome !== "completed" || !ended.length) return;
      return { entries: [...event.entries, { type: "custom_message" as const, ...this.status(ended) }], continue: true };
    });
    pi.on("agent_before_settle", async (event, ctx) => {
      if (event.outcome !== "completed") {
        await this.stopAll();
        return;
      }
      if (!this.waiting) return;
      if (!ctx.hasPendingMessages()) await this.nextNews();
      const commands = this.handedBack;
      if (!commands.length) return void await this.stopping; // Stop took them over.
      return { entries: [...event.entries, { type: "custom_message" as const, ...this.status(commands) }], continue: true };
    });
    pi.on("session_shutdown", () => { void this.stopAll(false); });
  }

  /** Resolves when a command ended, a check-in is due, the user wrote, or Stop was pressed. */
  private async nextNews(): Promise<void> {
    const commands = this.handedBack;
    if (commands.some((command) => command.ending)) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, Math.min(...commands.map((command) => command.nextCheckInAt)) - performance.now()));
      this.wakeRun = () => { clearTimeout(timer); resolve(); };
    });
    this.wakeRun = () => {};
  }

  /** Every cancel path (Stop, a parent aborting its child, ctx.abort) ends in the session's abort(). */
  attach(inner: AgentSessionLike): void {
    this.inner = inner;
    const abort = inner.abort.bind(inner);
    inner.abort = async () => {
      const stopped = this.stopAll();
      await abort();
      await stopped;
    };
  }

  /** A message the user queues reaches the model now instead of when the command ends. */
  queueChanged(steering: number, followUp: number): void {
    const previous = this.queued;
    this.queued = { steering, followUp };
    if (steering > previous.steering) for (const command of this.commands.values()) command.release();
    if (steering > previous.steering || followUp > previous.followUp) this.wakeRun();
  }

  /** Ends one command, by its card's button or its stop file. The run goes on with the partial output. */
  stop(toolCallId: string, by: "The agent" | "The user" = "The user"): boolean {
    const command = this.commands.get(toolCallId);
    if (!command || command.ending) return false;
    command.stoppedBy = by;
    command.controller.abort();
    return true;
  }

  /** Ends every command left running. Records how they ended unless the session is going away. */
  stopAll(record = true): Promise<void> {
    const commands = this.handedBack;
    if (commands.length) {
      for (const command of commands) this.commands.delete(command.toolCallId);
      this.stopping = this.finish(commands, record);
      this.wakeRun();
    }
    return this.stopping;
  }

  private async finish(commands: Command[], record: boolean): Promise<void> {
    await Promise.all(commands.map((command) => {
      command.controller.abort();
      return command.ended;
    }));
    if (record) await this.inner?.sendCustomMessage(this.status(commands), { triggerTurn: false });
  }

  private emitRunning(command: Command): void {
    this.onChange?.(this.runningEvent(command));
  }

  private runningEvent(command: Command): Extract<BashCommandEvent, { state: "running" }> {
    const now = performance.now();
    return {
      type: "bash_command", toolCallId: command.toolCallId, toolName: command.toolName, state: "running",
      elapsedMs: now - command.startedAt, silentMs: now - command.lastOutputAt,
      ...(command.stopFile ? { output: command.output } : {}),
    };
  }

  private endedEvent(command: Command): BashCommandEvent {
    return { type: "bash_command", toolCallId: command.toolCallId, state: "ended", ...(command.stopFile ? { ending: command.ending } : {}) };
  }

  running() {
    return [...this.commands.values()].filter((command) => !command.ending).map((command) => this.runningEvent(command));
  }

  /** For a view that connects late: an ending is not in the transcript until the model is told. */
  replay(): BashCommandEvent[] {
    return [...this.commands.values()].map((command) => command.ending ? this.endedEvent(command) : this.runningEvent(command));
  }
}
