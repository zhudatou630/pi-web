import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBashToolDefinition,
  type BashOperations,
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

/** `$$` is the shell's pid in these; fish and others reject it. */
const POSIX_SHELL = /(^|\/)(ba|z|da|k)?sh$/;

type BashDefinition = ReturnType<typeof createBashToolDefinition>;
type BashResult = Awaited<ReturnType<BashDefinition["execute"]>>;

type SupervisedBashOptions = BashToolOptions & { operations: BashOperations };

interface Command {
  toolCallId: string;
  command: string;
  startedAt: number;
  lastOutputAt: number;
  output: string;
  /** Output the model has already been shown. */
  reported: string;
  pid?: string;
  /** The bash call returned while the command kept running. */
  handedBack: boolean;
  checkIns: number;
  nextCheckInAt: number;
  stoppedByUser: boolean;
  ending?: BashEnding;
  controller: AbortController;
  /** Settles once `ending` is set. */
  ended: Promise<void>;
  /** Ends the bash call's own wait. */
  release: () => void;
}

const textOf = (result: Pick<BashResult, "content">) => result.content.map((block) => block.type === "text" ? block.text : "").join("");
const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;
const firstLine = (command: string) => command.trim().split("\n", 1)[0].slice(0, 200);

/** A message sent right after the call started can get here before the shell wrote its pid. */
async function readPid(path: string): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const pid = (await readFile(path, "utf8").catch(() => "")).trim();
    if (pid) return pid;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return "";
}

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

  /** Pi's bash tool, handing long commands back to the model. Options are read per call. */
  createTool(cwd: string, options: () => SupervisedBashOptions): BashDefinition {
    const display = createBashToolDefinition(cwd);
    // shortcut: Windows has no process group to signal; supervise it once a stop command is tested there.
    const supported = process.platform !== "win32" && POSIX_SHELL.test(options().shellPath ?? "bash");
    return {
      ...display,
      ...(supported ? {
        description: `${display.description} A command still running after ${seconds(this.checkInMs[0])} is not stopped: you get its output so far and it keeps running. `
          + "Then do other work, kill it, or just end your reply to wait; you are told when it ends.",
      } : {}),
      execute: (toolCallId, params, signal, onUpdate, ctx) => supported && !this.nested.has(toolCallId)
        ? this.execute(cwd, options(), toolCallId, params, signal, onUpdate, ctx)
        : createBashToolDefinition(cwd, options()).execute(toolCallId, params, signal, onUpdate, ctx),
    };
  }

  private async execute(cwd: string, options: SupervisedBashOptions, ...args: Parameters<BashDefinition["execute"]>): Promise<BashResult> {
    const [toolCallId, params, signal, onUpdate, ctx] = args;
    const pidFile = join(tmpdir(), `pi-web-bash-${randomUUID()}.pid`);
    const now = performance.now();
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    const command: Command = {
      toolCallId, command: params.command, startedAt: now, lastOutputAt: now, output: "", reported: "",
      handedBack: false, checkIns: 0, nextCheckInAt: now + this.checkInMs[0], stoppedByUser: false,
      controller: new AbortController(), ended: Promise.resolve(), release,
    };
    const abort = () => command.controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    this.commands.set(toolCallId, command);
    this.emitRunning(command);

    const tool = createBashToolDefinition(cwd, {
      ...options,
      operations: {
        // Pi does not expose the shell's pid. It leads its own process group, so `kill -- -pid` reaches children too.
        exec: (text, dir, execOptions) => options.operations.exec(`echo $$ > '${pidFile}'; ${text}`, dir, execOptions),
      },
    });
    const run = tool.execute(toolCallId, params, command.controller.signal, (update) => {
      const output = textOf(update);
      if (output !== command.output) command.lastOutputAt = performance.now();
      command.output = output;
      if (command.handedBack) this.emitRunning(command);
      else onUpdate?.(update);
    }, ctx).catch((error: unknown) => {
      if (!command.stoppedByUser) throw error;
      throw new Error((error instanceof Error ? error.message : String(error)).replace(/Command aborted$/, "The user stopped this command."));
    });
    command.ended = run.then(
      (result) => this.end(command, textOf(result), result.isError === true),
      (error: unknown) => this.end(command, error instanceof Error ? error.message : String(error), true),
    ).finally(() => {
      signal?.removeEventListener("abort", abort);
      void rm(pidFile, { force: true });
    });

    const timer = setTimeout(release, this.checkInMs[0]);
    await Promise.race([command.ended, released]);
    clearTimeout(timer);
    if (!command.ending && !command.controller.signal.aborted) {
      command.pid = await readPid(pidFile);
    }
    // Without a pid the model could not stop the command: keep the plain blocking call.
    if (command.ending || !command.pid) return run;

    command.handedBack = true;
    this.schedule(command);
    this.emitRunning(command);
    return {
      content: [{ type: "text", text: `${this.runningText(command)}\n\nThe command keeps running. Silence alone does not mean it is stuck; judge it against what you expected. `
        + "To wait, just end your reply: you are told when it ends, and at intervals until then. You can also do other work meanwhile. "
        + "It is stopped when the run ends, so it cannot serve anything after that." }],
      details: undefined,
    };
  }

  private end(command: Command, text: string, isError: boolean): void {
    command.ending = { toolCallId: command.toolCallId, text, isError, durationMs: Math.round(performance.now() - command.startedAt) };
    // The bash call returns the result itself, or stopAll() already took the command over.
    if (!command.handedBack) this.commands.delete(command.toolCallId);
    this.onChange?.({ type: "bash_command", toolCallId: command.toolCallId, state: "ended", ...(command.handedBack ? { ending: command.ending } : {}) });
    if (command.handedBack) this.wakeRun();
  }

  private schedule(command: Command): void {
    command.checkIns += 1;
    command.nextCheckInAt = performance.now() + this.checkInMs[Math.min(command.checkIns, this.checkInMs.length - 1)];
  }

  private runningText(command: Command): string {
    return `Still running after ${seconds(performance.now() - command.startedAt)}: ${firstLine(command.command)}\n${progress(command)}\nTo stop it: kill -- -${command.pid}`;
  }

  private get handedBack(): Command[] {
    return [...this.commands.values()].filter((command) => command.handedBack);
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

  /** For a session that gets the tool as an SDK custom tool: only the handlers, so no tool selection sees it. */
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

  /** The user's button on one command. The run goes on with the partial output. */
  stop(toolCallId: string): boolean {
    const command = this.commands.get(toolCallId);
    if (!command || command.ending) return false;
    command.stoppedByUser = true;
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

  private runningEvent(command: Command): BashCommandEvent {
    const now = performance.now();
    return {
      type: "bash_command", toolCallId: command.toolCallId, state: "running",
      elapsedMs: now - command.startedAt, silentMs: now - command.lastOutputAt,
      ...(command.handedBack ? { output: command.output } : {}),
    };
  }

  /** Current commands, for a view that connects late. */
  running(): BashCommandEvent[] {
    return [...this.commands.values()].filter((command) => !command.ending).map((command) => this.runningEvent(command));
  }
}
