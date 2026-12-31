import { assertAppNotUpdating } from "./app-update";
import { randomUUID } from "crypto";
import { execFile } from "child_process";
import { readFile } from "fs/promises";
import { homedir } from "os";
import type { IPty } from "node-pty";
import { getPowerShellConfig } from "@earendil-works/pi-coding-agent";
import { samePath } from "./paths";
import { TerminalInputOrder, type TerminalCommand } from "./terminal-input-order";
import { sanitizeProjectCommandEnvironment } from "./project-command-env";

export type TerminalEvent =
  | { type: "output"; data: string; offset: number; reset?: boolean }
  | { type: "exit"; exitCode: number }
  | { type: "closed" };

type TerminalListener = (event: TerminalEvent) => void;

interface TerminalRecord {
  pty: IPty;
  cwd: string;
  listeners: Set<TerminalListener>;
  writers?: Map<string, TerminalInputOrder>;
  backlog: string;
  offset: number;
  exited: boolean;
  exitCode: number | null;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
}

declare global {
  var __piWebTerminals: Map<string, TerminalRecord> | undefined;
}

// ponytail: bounded replay; use terminal serialization if full-screen snapshots become necessary.
const MAX_BACKLOG = 128 * 1024;
export const TERMINAL_RECONNECT_MS = 120_000;

/** tpgid (field 8) of `/proc/<pid>/stat`; comm (field 2) may hold spaces and parentheses. */
export function parseProcStatTpgid(stat: string): number {
  const end = stat.lastIndexOf(")");
  if (end < 0) return NaN;
  // After "comm) ": state ppid pgrp session tty_nr tpgid …
  return Number(stat.slice(end + 2).split(" ")[5]);
}

/**
 * Whether the shell runs a program in the foreground: the pty's foreground process group is the
 * shell's own at a prompt. Child processes are no measure (powerlevel10k's gitstatusd idles beside
 * the prompt), so background and stopped jobs do not count either. Windows has no check.
 */
async function runsForegroundProgram(shellPid: number, platform = process.platform): Promise<boolean> {
  if (platform === "win32" || !(shellPid > 0)) return false;
  // A pty's shell leads its session, so its process group id is its pid.
  const foreign = (tpgid: number) => Number.isInteger(tpgid) && tpgid > 0 && tpgid !== shellPid;
  if (platform === "linux") {
    try {
      return foreign(parseProcStatTpgid(await readFile(`/proc/${shellPid}/stat`, "utf8")));
    } catch {
      return false;
    }
  }
  return new Promise((resolve) => {
    execFile("ps", ["-o", "tpgid=", "-p", String(shellPid)], { timeout: 5000 }, (error, stdout) => resolve(!error && foreign(Number(stdout.trim()))));
  });
}

/** Replaceable in tests. */
export const terminalChecks = { runsForegroundProgram };

function registry(): Map<string, TerminalRecord> {
  if (!globalThis.__piWebTerminals) {
    globalThis.__piWebTerminals = new Map();
    const shutdown = () => {
      for (const id of globalThis.__piWebTerminals!.keys()) killTerminal(id, true);
    };
    process.once("exit", shutdown);
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }
  return globalThis.__piWebTerminals;
}

// Launcher/Next internals of *this* server. A pi-web started from the terminal
// (e.g. `npm run dev`) must not inherit them, or it claims in-app update rights.
const SERVER_ONLY_ENV = /^(PI_WEB_CAN_UPDATE|PI_WEB_UPDATE_BLOCKED|__NEXT_PRIVATE_.*)$/;

export function shellEnvironment(hostEnv = process.env, platform = process.platform): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(sanitizeProjectCommandEnvironment(hostEnv, platform))) {
    if (value !== undefined && !SERVER_ONLY_ENV.test(key)) env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  // Windows shells (Git Bash / MSYS2, cmd, PowerShell) otherwise inherit the
  // system ANSI codepage (e.g. GBK on zh-CN) and mangle non-ASCII filenames.
  if (!Object.keys(env).some((key) => env[key] && /^(LANG|LC_ALL|LC_CTYPE)$/.test(platform === "win32" ? key.toUpperCase() : key))) {
    env.LANG = "C.UTF-8";
  }
  return env;
}

/** Windows: PowerShell as pi's powershell tool finds it (ComSpec is always set, so it never was a fallback). */
function terminalShell(powerShellConfig = getPowerShellConfig): { file: string; args: string[] } {
  if (process.platform !== "win32") return { file: process.env.SHELL || "/bin/sh", args: ["-l"] };
  try {
    return { file: powerShellConfig().shell, args: [] };
  } catch {
    return { file: process.env.ComSpec ?? "cmd.exe", args: [] };
  }
}

function stopWriters(record: TerminalRecord) {
  for (const writer of record.writers?.values() ?? []) writer.stop();
  record.writers?.clear();
}

/** Offsets count UTF-16 code units; skip a low surrogate at either replay boundary. */
function sliceFrom(text: string, start: number): string {
  const code = text.charCodeAt(start);
  return text.slice(code >= 0xdc00 && code <= 0xdfff ? start + 1 : start);
}

function emit(record: TerminalRecord, event: TerminalEvent): void {
  for (const listener of record.listeners) listener(event);
}

function scheduleCleanup(id: string, record: TerminalRecord): void {
  if (record.cleanupTimer || record.listeners.size || registry().get(id) !== record) return;
  record.cleanupTimer = setTimeout(() => void expire(id, record), TERMINAL_RECONNECT_MS);
  record.cleanupTimer.unref?.();
}

/** No stream for TERMINAL_RECONNECT_MS: close a shell at its prompt, recheck one still running a foreground program. */
async function expire(id: string, record: TerminalRecord): Promise<void> {
  record.cleanupTimer = null;
  const busy = !record.exited && await terminalChecks.runsForegroundProgram(record.pty.pid).catch(() => false);
  // A stream may have come back, the shell exited, or the terminal been closed during the check.
  if (record.listeners.size || record.cleanupTimer || registry().get(id) !== record) return;
  if (busy) scheduleCleanup(id, record);
  else killTerminal(id);
}

function dimension(value: number, fallback: number): number {
  return Math.min(1000, Math.max(2, Number.isFinite(value) ? Math.floor(value) : fallback));
}

export function hasAppUpdateBlockingTerminals(): boolean {
  return [...registry().values()].some((terminal) => !terminal.exited);
}

function requirePty(): Pick<typeof import("node-pty"), "spawn"> {
  // Load inside creation so native module failures reach the API's JSON error handler.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("node-pty") as typeof import("node-pty");
}

export function createTerminal(
  cwd: string, cols: number, rows: number, id: string = randomUUID(),
  { loadPty = requirePty, powerShellConfig = getPowerShellConfig } = {},
): string {
  assertAppNotUpdating();
  const existing = registry().get(id);
  if (existing) {
    if (!samePath(existing.cwd, cwd)) throw new Error("Terminal belongs to a different workspace");
    return id;
  }
  let spawn: typeof import("node-pty").spawn;
  try {
    ({ spawn } = loadPty());
  } catch (error) {
    throw new Error(
      `Cannot load the node-pty native terminal module for ${process.platform}-${process.arch}. ` +
      "The binary may be missing or incompatible. In the pi-web installation directory " +
      "(the npx cache directory when using npx), run: npm rebuild node-pty --build-from-source --ignore-scripts=false --foreground-scripts. " +
      "On Debian/Ubuntu, install build tools first: sudo apt-get install -y python3 build-essential. " +
      `Then restart pi-web. Original error: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const shell = terminalShell(powerShellConfig);
  const pty = spawn(shell.file, shell.args, {
    name: "xterm-256color",
    cols: dimension(cols, 80),
    rows: dimension(rows, 24),
    cwd: cwd || homedir(),
    env: shellEnvironment(),
  });
  const record: TerminalRecord = {
    pty,
    cwd,
    listeners: new Set(),
    backlog: "",
    offset: 0,
    exited: false,
    exitCode: null,
    cleanupTimer: null,
  };
  registry().set(id, record);
  // Includes creations whose response or initial SSE connection never arrives.
  scheduleCleanup(id, record);

  pty.onData((data) => {
    const backlog = record.backlog + data;
    record.backlog = sliceFrom(backlog, Math.max(0, backlog.length - MAX_BACKLOG));
    record.offset += data.length;
    emit(record, { type: "output", data, offset: record.offset });
  });
  pty.onExit(({ exitCode }) => {
    if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
    record.cleanupTimer = null;
    record.exited = true;
    stopWriters(record);
    record.exitCode = exitCode;
    emit(record, { type: "exit", exitCode });
    scheduleCleanup(id, record);
  });
  return id;
}

export function hasTerminal(id: string): boolean {
  return registry().has(id);
}

export function getTerminalCwd(id: string): string | undefined {
  return registry().get(id)?.cwd;
}

export function subscribeTerminal(
  id: string,
  listener: TerminalListener,
  after?: number,
): { output: Extract<TerminalEvent, { type: "output" }>; exited: boolean; exitCode: number | null; unsubscribe: () => void } | null {
  const record = registry().get(id);
  if (!record) return null;
  record.listeners.add(listener);
  if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
  record.cleanupTimer = null;
  const start = record.offset - record.backlog.length;
  const reset = after === undefined || after < start || after > record.offset;
  return {
    output: {
      type: "output",
      data: reset ? record.backlog : sliceFrom(record.backlog, after - start),
      offset: record.offset,
      reset,
    },
    exited: record.exited,
    exitCode: record.exitCode,
    unsubscribe: () => {
      record.listeners.delete(listener);
      scheduleCleanup(id, record);
    },
  };
}

/** False means a sequence gap; null means the shell is gone. */
export async function applyTerminalCommand(
  id: string, command: TerminalCommand, order?: { writerId: string; seq: number },
): Promise<boolean | null> {
  const record = registry().get(id);
  if (!record || record.exited) return null;
  const apply = () => {
    if (command.type === "input") record.pty.write(command.data);
    else record.pty.resize(dimension(command.cols, 80), dimension(command.rows, 24));
  };
  if (!order) {
    apply();
    return true;
  }
  const writers = record.writers ??= new Map<string, TerminalInputOrder>();
  let writer = writers.get(order.writerId);
  if (!writer) {
    writer = new TerminalInputOrder();
    writers.set(order.writerId, writer);
  }
  if (await writer.run(order.seq, apply)) return true;
  return record.exited || registry().get(id) !== record ? null : false;
}

export function killTerminal(id: string, force = false): boolean {
  const record = registry().get(id);
  if (!record) return false;
  if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
  registry().delete(id);
  stopWriters(record);
  if (!record.exited) {
    // Windows node-pty rejects signals, sometimes from a deferred callback.
    if (process.platform === "win32") record.pty.kill();
    else record.pty.kill(force ? "SIGKILL" : undefined);
    // A shell may trap SIGHUP; explicit close and lease expiry must still finish.
    if (!force && process.platform !== "win32") {
      record.cleanupTimer = setTimeout(() => {
        if (!record.exited) record.pty.kill("SIGKILL");
      }, 2000);
      record.cleanupTimer.unref?.();
    }
  }
  emit(record, { type: "closed" });
  record.listeners.clear();
  return true;
}
