import { mkdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { STORE_LOCK_OPTIONS, withFileLock, writeJsonAtomicSync } from "./atomic-file";
import { validateSessionToolSelection } from "./session-tool-selection";
import { projectFeatureState, withProjectOverride } from "./project-feature-switch";
import type { ProjectFeatureState } from "./api-types";
import { SESSION_ID_PATTERN } from "./sidebar-state";
import { firesTooOften, isOnceAt, latestRun, MAX_EVERY, MAX_EXPRS, minIntervalMs, nextRuns, normalizeExpr, REPEAT_UNITS, type RepeatUnit, type RoutineSchedule } from "./routine-schedule";

// Design: docs/routines.md

export type { RoutineSchedule } from "./routine-schedule";

/** How a chat the routine starts is set up. A continued chat keeps its own settings. */
export interface RoutineChatSetup {
  cwd: string;
  /** Absent = follow settings `defaultTools`; [] = Chat only. */
  toolNames?: string[];
  model?: { provider: string; modelId: string };
  thinkingLevel?: ThinkingLevel;
  /** new_session only: each run works in its own throwaway git worktree (docs/routines.md). */
  worktree?: boolean;
}

/**
 * new_session: every run starts a fresh chat. same_session: every run continues one chat,
 * `sessionId` (an existing chat the user picked, or the one the first run created).
 */
export type RoutineTarget =
  | ({ kind: "new_session" } & RoutineChatSetup)
  | ({ kind: "same_session"; sessionId?: string } & RoutineChatSetup);

export type RoutineRunStatus = "running" | "succeeded" | "failed" | "aborted" | "timed_out" | "skipped";

export interface RoutineRun {
  runId: string;
  trigger: "schedule" | "catch_up" | "manual";
  scheduledFor: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: RoutineRunStatus;
  skipReason?: "previous_running" | "concurrency_limit" | "target_busy";
  /** Owner process of a running run; a dead owner means the run was interrupted. */
  pid?: number;
  sessionId?: string;
  /** An isolated run that changed files: the branch its changes were committed to. */
  branch?: string;
  error?: string;
  /** The run's own one-line state for the next run (lib/routine-memory.ts). */
  progress?: string;
}

export interface Routine {
  id: string;
  name: string;
  prompt: string;
  enabled: boolean;
  schedule: RoutineSchedule;
  target: RoutineTarget;
  timeoutMinutes: number;
  createdAt: string;
  updatedAt: string;
  /** Newest occurrence the scheduler has claimed (run or skipped). Scheduler-owned. */
  lastScheduledFor: string;
  /** Newest first, capped at MAX_RUNS. */
  runs: RoutineRun[];
  /**
   * Lasting rules and facts every run gets (docs/routines.md, Memory). Edited apart from the
   * definition (setMemory), so a form save never replaces what a run just wrote.
   */
  memory?: string;
}

interface RoutinesFile {
  version: 1;
  /**
   * Settings › General default for the routines tools; scheduling is unaffected. Off is still written
   * as `toolsDisabled` so older Pi Web versions sharing this file agree. Neither = see `toolsDefault()`.
   */
  toolsDisabled?: true;
  toolsEnabled?: true;
  /** Legacy master switch (entry, scheduler and tools); migrated by `migrate()`. */
  featureDisabled?: true;
  /** Per-project override of `toolsDisabled`, keyed by project root; the project wins either way. */
  projects?: Record<string, boolean>;
  routines: Routine[];
}

export interface ClaimedRun { routine: Routine; run: RoutineRun }

export type RoutineInput = Pick<Routine, "name" | "prompt" | "enabled" | "schedule" | "target" | "timeoutMinutes">;

export const MAX_RUNS = 50;
export const MEMORY_MAX_LINES = 30;
export const MEMORY_MAX_LINE_LENGTH = 200;
export const MAX_CONCURRENT_SCHEDULED_RUNS = 2;
export const CATCH_UP_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** An occurrence found later than this after its time counts as a catch-up run. */
const LATE_AFTER_MS = 2 * 60_000;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export class RoutineError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

export function getRoutinesPath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web", "routines.json");
}

// ---------- validation ----------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Rejects invalid cron, active schedules that never fire, and ones firing more often than
 * `minGapMs` allows. A paused routine may keep a schedule that is over (a one-time run that
 * fired), so it can still be renamed or deleted.
 */
export function validateSchedule(schedule: RoutineSchedule, minGapMs: number, enabled = true, now = new Date()): void {
  let runs: Date[];
  let tooOften: boolean;
  try {
    runs = nextRuns(schedule, undefined, 1, now);
    tooOften = firesTooOften(schedule, minGapMs, undefined, now);
  } catch (error) { throw new RoutineError(`Invalid cron expression: ${error instanceof Error ? error.message : error}`, 400); }
  if (runs.length === 0 && enabled) throw new RoutineError("This schedule never runs", 400);
  if (tooOften) throw new RoutineError(`Runs must be at least ${minGapMs / 60_000} minutes apart`, 400);
}

function parseSchedule(schedule: unknown): RoutineSchedule {
  if (isRecord(schedule) && schedule.kind === "manual") return { kind: "manual" };
  if (isRecord(schedule) && schedule.kind === "once") {
    if (typeof schedule.at !== "string" || !isOnceAt(schedule.at)) fail("schedule.at must be YYYY-MM-DDTHH:mm (server-local time)");
    return { kind: "once", at: schedule.at };
  }
  if (!isRecord(schedule) || schedule.kind !== "cron" || !Array.isArray(schedule.exprs)
    || schedule.exprs.length < 1 || schedule.exprs.length > MAX_EXPRS || schedule.exprs.some((expr) => typeof expr !== "string" || !expr.trim())) {
    fail(`schedule must be { kind: "manual" } or { kind: "cron", exprs: [1-${MAX_EXPRS} cron expressions], repeat?, endsAt? }`);
  }
  const parsed: RoutineSchedule = { kind: "cron", exprs: [...new Set((schedule.exprs as string[]).map(normalizeExpr))] };
  if (schedule.repeat !== undefined) {
    const repeat = schedule.repeat;
    if (!isRecord(repeat) || !Number.isInteger(repeat.every) || (repeat.every as number) < 1 || (repeat.every as number) > MAX_EVERY
      || !REPEAT_UNITS.includes(repeat.unit as RepeatUnit)
      || typeof repeat.anchor !== "string" || !Number.isFinite(Date.parse(repeat.anchor))) {
      fail(`schedule.repeat must be { every: 1-${MAX_EVERY}, unit, anchor }`);
    }
    parsed.repeat = { every: repeat.every as number, unit: repeat.unit as RepeatUnit, anchor: new Date(repeat.anchor as string).toISOString() };
    // Minute rhythms are computed arithmetically from the anchor (lib/routine-schedule.ts).
    if (parsed.repeat.unit === "minute" && parsed.exprs.join() !== "* * * * *") fail("a minute repeat needs exprs [\"* * * * *\"]");
  }
  if (schedule.endsAt !== undefined) {
    if (typeof schedule.endsAt !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(schedule.endsAt)) fail("schedule.endsAt must be YYYY-MM-DD");
    parsed.endsAt = schedule.endsAt;
  }
  return parsed;
}

function fail(message: string): never {
  throw new RoutineError(message, 400);
}

export function parseRoutineInput(value: unknown): RoutineInput {
  if (!isRecord(value)) fail("Invalid routine");
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (!name || name.length > 80) fail("name must be 1-80 characters");
  const prompt = typeof value.prompt === "string" ? value.prompt.trim() : "";
  if (!prompt || prompt.length > 20_000) fail("prompt must be 1-20000 characters");
  const enabled = value.enabled === undefined ? true : value.enabled;
  if (typeof enabled !== "boolean") fail("enabled must be a boolean");
  const timeoutMinutes = value.timeoutMinutes === undefined ? 30 : value.timeoutMinutes;
  if (!Number.isInteger(timeoutMinutes) || (timeoutMinutes as number) < 1 || (timeoutMinutes as number) > 720) {
    fail("timeoutMinutes must be an integer between 1 and 720");
  }

  const parsedSchedule = parseSchedule(value.schedule);

  const target = value.target;
  if (!isRecord(target) || (target.kind !== "new_session" && target.kind !== "same_session")) {
    fail("target must be { kind: \"new_session\" | \"same_session\", cwd, sessionId? }");
  }
  if (typeof target.cwd !== "string" || !isAbsolute(target.cwd)) fail("target.cwd must be an absolute path");
  const parsedTarget: RoutineTarget = { kind: target.kind, cwd: target.cwd };
  if (target.worktree !== undefined) {
    if (typeof target.worktree !== "boolean") fail("target.worktree must be a boolean");
    // A continuing chat must keep one working directory; a worktree per run is for new chats.
    if (target.worktree && target.kind === "same_session") fail("target.worktree applies to new_session routines only");
    if (target.worktree) parsedTarget.worktree = true;
  }
  if (target.kind === "same_session" && target.sessionId !== undefined) {
    if (typeof target.sessionId !== "string" || !SESSION_ID_PATTERN.test(target.sessionId)) fail("Invalid target.sessionId");
    (parsedTarget as Extract<RoutineTarget, { kind: "same_session" }>).sessionId = target.sessionId;
  }
  if (target.toolNames !== undefined) {
    try { parsedTarget.toolNames = validateSessionToolSelection(target.toolNames); }
    catch (error) { fail(error instanceof Error ? error.message : String(error)); }
  }
  if (target.model !== undefined) {
    const model = target.model;
    if (!isRecord(model) || typeof model.provider !== "string" || !model.provider
      || typeof model.modelId !== "string" || !model.modelId) fail("target.model must be { provider, modelId }");
    parsedTarget.model = { provider: model.provider, modelId: model.modelId };
  }
  if (target.thinkingLevel !== undefined) {
    if (typeof target.thinkingLevel !== "string" || !THINKING_LEVELS.has(target.thinkingLevel)) fail("Invalid thinkingLevel");
    parsedTarget.thinkingLevel = target.thinkingLevel as ThinkingLevel;
  }

  if (parsedSchedule.kind !== "manual") validateSchedule(parsedSchedule, minIntervalMs(parsedTarget.kind), enabled as boolean);
  return { name, prompt, enabled, schedule: parsedSchedule, target: parsedTarget, timeoutMinutes: timeoutMinutes as number };
}

/** A routine's memory: up to MEMORY_MAX_LINES non-blank lines of MEMORY_MAX_LINE_LENGTH; "" clears it. */
export function parseRoutineMemory(value: unknown): string {
  if (typeof value !== "string") fail("memory must be a string");
  const memory = value.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd()).join("\n").trim();
  const lines = memory.split("\n").filter((line) => line.trim());
  if (lines.length > MEMORY_MAX_LINES) fail(`memory has ${lines.length} lines; keep it to ${MEMORY_MAX_LINES}: merge entries and drop stale ones`);
  const long = lines.findIndex((line) => line.length > MEMORY_MAX_LINE_LENGTH);
  if (long >= 0) fail(`memory line ${long + 1} is over ${MEMORY_MAX_LINE_LENGTH} characters`);
  return memory;
}

// ---------- scheduling (pure) ----------

export function nextRunAt(routine: Pick<Routine, "enabled" | "schedule">, now: Date): Date | null {
  if (!routine.enabled) return null;
  return nextRuns(routine.schedule, undefined, 1, now)[0] ?? null;
}

/**
 * The single occurrence to fire now, if any: the newest one after both the last
 * claimed occurrence and the catch-up window. Older missed occurrences are dropped.
 */
export function dueOccurrence(routine: Routine, now: Date): { scheduledFor: Date; catchUp: boolean } | null {
  if (!routine.enabled) return null;
  const floor = Math.max(Date.parse(routine.lastScheduledFor), now.getTime() - CATCH_UP_WINDOW_MS);
  const latest = latestRun(routine.schedule, undefined, now, new Date(floor));
  if (!latest) return null;
  return { scheduledFor: latest, catchUp: now.getTime() - latest.getTime() > LATE_AFTER_MS };
}

function isPidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Running runs whose owner process died are reported as interrupted failures. */
function settleOrphans(state: RoutinesFile, isAlive: (pid: number | undefined) => boolean): boolean {
  let changed = false;
  for (const routine of state.routines) {
    for (const run of routine.runs) {
      if (run.status === "running" && !isAlive(run.pid)) {
        run.status = "failed";
        run.error = "Interrupted: Pi Web stopped during the run";
        run.finishedAt = new Date().toISOString();
        changed = true;
      }
    }
  }
  return changed;
}

const isRunning = (routine: Routine) => routine.runs.some((run) => run.status === "running");
/** "Run now" is exempt from the scheduled concurrency limit (docs/routines.md). */
const isRunningScheduled = (routine: Routine) => routine.runs.some((run) => run.status === "running" && run.trigger !== "manual");

/** Newest first, capped at MAX_RUNS; a run still going is never trimmed (it holds its slot until it finishes). */
function pushRun(routine: Routine, run: RoutineRun): void {
  routine.runs.unshift(run);
  let excess = routine.runs.length - MAX_RUNS;
  for (let i = routine.runs.length - 1; excess > 0 && i >= 0; i--) {
    if (routine.runs[i].status !== "running") {
      routine.runs.splice(i, 1);
      excess--;
    }
  }
}

// ---------- store ----------

function loadFile(path: string): RoutinesFile {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, routines: [] };
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = undefined; }
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.routines)) {
    throw new Error(`Corrupt routines file: ${path}; refusing to overwrite`);
  }
  return value as unknown as RoutinesFile;
}

/**
 * The old master switch stopped every schedule. It now only sets the tools default, so the
 * routines it kept from firing are paused instead: switching it off must not start them.
 */
function migrate(state: RoutinesFile): RoutinesFile {
  if (state.featureDisabled) {
    delete state.featureDisabled;
    delete state.toolsEnabled;
    state.toolsDisabled = true;
    for (const routine of state.routines) {
      if (routine.schedule.kind !== "manual") routine.enabled = false;
    }
  }
  return state;
}

/**
 * The tools used to default to on: a file with routines but no switch value predates the off default
 * and keeps them on. Every write pins the value (`mutate`), so routine count never flips it later.
 */
function toolsDefault(state: RoutinesFile): boolean {
  if (state.toolsDisabled) return false;
  return state.toolsEnabled === true || state.routines.length > 0;
}

function recordToolsDefault(state: RoutinesFile, enabled: boolean): void {
  if (enabled) { state.toolsEnabled = true; delete state.toolsDisabled; }
  else { state.toolsDisabled = true; delete state.toolsEnabled; }
}

/** Current routine names by id for the chat's run rows, read once on first use; unreadable file = none. */
export function routineNameLookup(path = getRoutinesPath()): (id: string) => string | undefined {
  let names: Map<string, string> | undefined;
  return (id) => {
    if (!names) {
      try { names = new Map(loadFile(path).routines.map((routine) => [routine.id, routine.name])); }
      catch { names = new Map(); }
    }
    return names.get(id);
  };
}

export interface RoutineStoreOptions {
  path?: string;
  isPidAlive?: (pid: number | undefined) => boolean;
}

type ScheduledRoutineInput = {
  readonly name: string;
  readonly enabled: boolean;
  readonly schedule: Routine["schedule"];
  readonly cwd: string;
};

let listCache: {
  path: string;
  fingerprint: string;
  state: RoutinesFile;
  scheduledInputs?: readonly ScheduledRoutineInput[];
} | undefined;

export class RoutineStore {
  readonly path: string;
  private readonly isAlive: (pid: number | undefined) => boolean;

  constructor(options: RoutineStoreOptions = {}) {
    this.path = options.path ?? getRoutinesPath();
    this.isAlive = options.isPidAlive ?? isPidAlive;
  }

  private loadCachedFile(): NonNullable<typeof listCache> | null {
    const stat = statSync(this.path, { throwIfNoEntry: false });
    if (!stat) return null;
    const fingerprint = [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino].join(":");
    if (listCache?.path !== this.path || listCache.fingerprint !== fingerprint) {
      listCache = { path: this.path, fingerprint, state: migrate(loadFile(this.path)) };
    }
    return listCache;
  }

  /** Read-only snapshot; orphaned runs are shown as failed without a write. */
  list(): Routine[] {
    const cached = this.loadCachedFile();
    if (!cached) return [];
    const state = structuredClone(cached.state);
    settleOrphans(state, this.isAlive);
    return state.routines;
  }

  /** Zero-clone read-only schedule inputs for hot polls (never exposes mutable cached Routine objects). */
  listScheduledInputs(): {
    fingerprint: string;
    routines: readonly ScheduledRoutineInput[];
  } {
    const cached = this.loadCachedFile();
    if (!cached) return { fingerprint: "missing", routines: [] };
    cached.scheduledInputs ??= cached.state.routines.map((routine) => ({
      name: routine.name,
      enabled: routine.enabled,
      schedule: routine.schedule,
      cwd: routine.target.cwd,
    }));
    return {
      fingerprint: `${this.path}\0${cached.fingerprint}`,
      routines: cached.scheduledInputs,
    };
  }

  /** Settings › General: the default for the routines tools in every project. Off unless switched on. */
  isToolsEnabled(): boolean {
    return toolsDefault(migrate(loadFile(this.path)));
  }

  /** This project's routines tools: the global default unless the project overrides it either way. */
  projectState(projectRoot: string): ProjectFeatureState {
    const state = migrate(loadFile(this.path));
    return projectFeatureState(state as unknown as Record<string, unknown>, projectRoot, toolsDefault(state));
  }

  async setProjectEnabled(projectRoot: string, enabled: boolean): Promise<void> {
    await this.mutate((state) => {
      const { projects } = withProjectOverride(state as unknown as Record<string, unknown>, projectRoot, enabled, toolsDefault(state));
      if (projects) state.projects = projects as Record<string, boolean>;
      else delete state.projects;
    });
  }

  async setToolsEnabled(enabled: boolean): Promise<void> {
    await this.mutate((state) => recordToolsDefault(state, enabled));
  }

  /** All read-modify-writes share this lock (also across Pi Web processes). */
  private async mutate<T>(mutate: (state: RoutinesFile) => T): Promise<T> {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    // shortcut: a holder stalled beyond the stale limit can lose a claim; use a transactional store if writes get slow.
    return withFileLock(this.path, { ...STORE_LOCK_OPTIONS, stale: 30_000 }, (checkLock) => {
      const state = loadFile(this.path);
      const before = JSON.stringify(state);
      migrate(state);
      const defaultBefore = toolsDefault(state);
      settleOrphans(state, this.isAlive);
      const result = mutate(state);
      checkLock();
      // The scheduler mutates every tick; most ticks change nothing.
      if (JSON.stringify(state) !== before) {
        // Every real write records the default it had, so routine count never flips it later and an
        // older version (which reads a missing value as on) agrees.
        if (!state.toolsEnabled && !state.toolsDisabled) recordToolsDefault(state, defaultBefore);
        writeJsonAtomicSync(this.path, state, { newline: true });
      }
      return result;
    });
  }

  async create(input: RoutineInput, now = new Date()): Promise<Routine> {
    return this.mutate((state) => {
      const at = now.toISOString();
      const routine: Routine = {
        id: randomUUID(), ...input, createdAt: at, updatedAt: at, lastScheduledFor: at, runs: [],
      };
      state.routines.push(routine);
      return routine;
    });
  }

  /** `input` may be computed from the stored routine, under the lock (a partial change from chat). */
  async update(id: string, input: RoutineInput | ((current: Routine) => RoutineInput), now = new Date()): Promise<Routine> {
    return this.mutate((state) => {
      const routine = findRoutine(state, id);
      let next = typeof input === "function" ? input(structuredClone(routine)) : input;
      if (next.target.cwd !== routine.target.cwd) {
        throw new RoutineError("A routine's project directory cannot be changed", 400);
      }
      const resumed = next.enabled && !routine.enabled;
      const rescheduled = JSON.stringify(next.schedule) !== JSON.stringify(routine.schedule);
      // A bound chat stays bound: a form loaded before the first run bound it must not undo
      // that. Picking another chat replaces it; switching to new chats drops it.
      if (next.target.kind === "same_session" && !next.target.sessionId
        && routine.target.kind === "same_session" && routine.target.sessionId) {
        next = { ...next, target: { ...next.target, sessionId: routine.target.sessionId } };
      }
      Object.assign(routine, next, { updatedAt: now.toISOString() });
      // Resuming or rescheduling starts from the next occurrence, never a catch-up.
      if (resumed || rescheduled) routine.lastScheduledFor = now.toISOString();
      return routine;
    });
  }

  /** Replaces the memory (validated by parseRoutineMemory); false when it already had this text. */
  async setMemory(id: string, memory: string): Promise<boolean> {
    return this.mutate((state) => {
      const routine = findRoutine(state, id);
      if ((routine.memory ?? "") === memory) return false;
      if (memory) routine.memory = memory;
      else delete routine.memory;
      return true;
    });
  }

  async remove(id: string): Promise<void> {
    await this.mutate((state) => {
      findRoutine(state, id);
      state.routines = state.routines.filter((routine) => routine.id !== id);
    });
  }

  /** Claims a manual run. Throws 409 while the previous run is still going. */
  async claimManualRun(id: string, now = new Date()): Promise<{ routine: Routine; run: RoutineRun }> {
    return this.mutate((state) => {
      const routine = findRoutine(state, id);
      if (isRunning(routine)) throw new RoutineError("The previous run is still in progress", 409);
      const run: RoutineRun = {
        runId: `${routine.id}:manual:${randomUUID()}`, trigger: "manual", scheduledFor: null,
        startedAt: now.toISOString(), finishedAt: null, status: "running", pid: process.pid,
      };
      pushRun(routine, run);
      return { routine: structuredClone(routine), run };
    });
  }

  /**
   * Claims every due occurrence: advances `lastScheduledFor` and records either a running
   * run (in `started`; the caller must execute it) or a skipped one (in `skipped`, to notify).
   */
  async claimDueRuns(now = new Date()): Promise<{ started: ClaimedRun[]; skipped: ClaimedRun[] }> {
    return this.mutate((state) => {
      const started: ClaimedRun[] = [];
      const skipped: ClaimedRun[] = [];
      let active = state.routines.filter(isRunningScheduled).length;
      for (const routine of state.routines) {
        // One routine whose schedule cannot be computed must not stop the others from firing.
        let due: ReturnType<typeof dueOccurrence>;
        try { due = dueOccurrence(routine, now); }
        catch (error) {
          console.error(`[pi-web] routine ${routine.id} skipped: ${error instanceof Error ? error.message : error}`);
          continue;
        }
        if (!due) continue;
        const scheduledFor = due.scheduledFor.toISOString();
        routine.lastScheduledFor = scheduledFor;
        const run: RoutineRun = {
          runId: `${routine.id}:${scheduledFor}`, trigger: due.catchUp ? "catch_up" : "schedule", scheduledFor,
          startedAt: now.toISOString(), finishedAt: null, status: "running", pid: process.pid,
        };
        // A one-time routine is over once its occurrence is claimed, run or skipped.
        if (routine.schedule.kind === "once") routine.enabled = false;
        const skipReason = isRunning(routine) ? "previous_running"
          : active >= MAX_CONCURRENT_SCHEDULED_RUNS ? "concurrency_limit" : undefined;
        if (skipReason) {
          Object.assign(run, { status: "skipped", skipReason, finishedAt: run.startedAt });
          delete run.pid;
          pushRun(routine, run);
          skipped.push({ routine: structuredClone(routine), run: { ...run } });
          continue;
        }
        pushRun(routine, run);
        active += 1;
        started.push({ routine: structuredClone(routine), run: { ...run } });
      }
      return { started, skipped };
    });
  }

  /** A continuing routine's first run records the chat it created; later runs continue it. */
  async bindSession(routineId: string, sessionId: string, now = new Date()): Promise<void> {
    await this.mutate((state) => {
      const routine = state.routines.find((item) => item.id === routineId);
      if (routine?.target.kind !== "same_session" || routine.target.sessionId) return;
      routine.target.sessionId = sessionId;
      // A clean form follows updatedAt, so it shows the chat right away.
      routine.updatedAt = now.toISOString();
    });
  }

  /** Pauses a routine that can no longer run (its chat was deleted). */
  async pause(routineId: string, now = new Date()): Promise<void> {
    await this.mutate((state) => {
      const routine = state.routines.find((item) => item.id === routineId);
      if (routine?.enabled) Object.assign(routine, { enabled: false, updatedAt: now.toISOString() });
    });
  }

  /** Updates a run in place; a no-op when the routine or run has since been deleted. */
  async updateRun(routineId: string, runId: string, patch: Partial<RoutineRun>): Promise<void> {
    await this.mutate((state) => {
      const run = state.routines.find((routine) => routine.id === routineId)?.runs.find((item) => item.runId === runId);
      if (!run) return;
      Object.assign(run, patch);
      if (run.status !== "running") delete run.pid;
    });
  }
}

function findRoutine(state: RoutinesFile, id: string): Routine {
  const routine = state.routines.find((item) => item.id === id);
  if (!routine) throw new RoutineError("Routine not found", 404);
  return routine;
}
