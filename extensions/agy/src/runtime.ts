// Shared registry; each ACP session owns its process group.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpError, AcpExitError, AcpProcess } from "./acp.ts";
import { BindingStore } from "./bindings.ts";
import { type Catalog, loadCatalog, mapThinkingLevel, saveCatalog } from "./catalog.ts";
import { DebugLog } from "./debug.ts";
import { isFinished, isTerminal, mergeToolUpdate, type ToolState } from "./mirror.ts";
import { agyChildEnv } from "./auth.ts";
import { authGeneration, authLocked, registerAuthRuntime } from "./auth-lock.ts";
import { SubagentHost } from "./subagents.ts";
import { dispatchesBackgroundAgent, holdsTurn, runsForever, TIMING, type Timing, Turn } from "./turn.ts";

export const VERSION = "0.6.8";
// Google's backend answers this mid-turn now and then (other agy clients report it, mostly on gemini-4-neon).
const TRANSIENT = /^NOT_FOUND \(code 404\): Requested entity was not found\.$/;
const TRANSIENT_CONTINUE = "Continue from where you stopped.";

/** Daemons and timers may run for hours inside an open prompt: their mirrors return at once. */
function detachIfForever(t: ToolState): ToolState {
  if (!isTerminal(t) && runsForever(t)) t.detached = true;
  return t;
}

export function agyExecutableNames(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "win32" ? ["agy.exe", "agy"] : ["agy"];
}

/** ~/.pi/agent/pi-agy-acp/config.json */
export interface RuntimeConfig {
  agyPath?: string;
  /** Extra `agy acp` flags, e.g. --disable-telemetry. */
  extraArgs: string[];
}

/** Sum of two ACP prompt usages (field by field); either may be missing. */
export function addUsage(a: any, b: any): any {
  if (!a || !b) return a ?? b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) if (typeof v === "number") out[k] = (typeof out[k] === "number" ? out[k] : 0) + v;
  return out;
}

export class AuthRequiredError extends Error {
  constructor() {
    super("Not signed in to Antigravity. Run /agy login, or sign in with `agy` in a terminal, then send again.");
    this.name = "AuthRequiredError";
  }
}

export class AgyMissingError extends Error {
  constructor() {
    super("agy executable not found. Install the Antigravity CLI (check `agy --version`), or set agyPath in ~/.pi/agent/pi-agy-acp/config.json.");
    this.name = "AgyMissingError";
  }
}

export function isAuthError(err: unknown): boolean {
  return err instanceof AcpError && (err.code === -32000 || (err.code === -32603 && /^No browser is available/.test(err.message)));
}


/** What the runtime needs from the pi side of a session (one extension instance). */
export interface SessionOwner {
  /** Invalidated by /agy new or shutdown, even while a cold open is awaiting ACP. */
  readonly generation?: AbortSignal;
  ctx(): any | undefined;
  /** pi session id this instance serves, when a session is bound. */
  sessionId(): string | undefined;
  onTitle?(title: string): void;
  /** agy started talking on its own (a background command finished) with no reply open in pi. */
  onWake?(): void;
}

export class AcpSession {
  readonly id: string;
  readonly cwd: string;
  configOptions: any[] = [];
  tools = new Map<string, ToolState>();
  /** Tool ids already mirrored into pi. */
  emitted = new Set<string>();
  private toolWaiters = new Map<string, Set<() => void>>();
  turn: Turn | undefined;
  /** Wake turns opened while earlier failed turns are still waiting to be consumed by pi. */
  queuedTurns: Turn[] = [];
  owner: SessionOwner | undefined;
  usage: { used?: number; size?: number } = {};
  /** The user pressed Stop: nothing agy says or asks afterwards opens a reply, until the next prompt. */
  stopped = false;
  /** Cancel never settled: do not reuse without close + resume. */
  broken = false;
  /** Marks a command for agy itself (/compact) in flight; a chat prompt clears it and takes over. */
  command: object | undefined;
  ephemeral = false;

  readonly proc: AcpProcess;
  readonly init: any;
  idleTimer?: NodeJS.Timeout;
  idleAt?: number;
  lastActivity = performance.now();
  /** Unlike the UI owner, survives navigation to another branch. */
  cleanupOwner?: SessionOwner;

  get latestTurn(): Turn | undefined {
    return this.queuedTurns.at(-1) ?? this.turn;
  }

  get allTurns(): Turn[] {
    return [...(this.turn ? [this.turn] : []), ...this.queuedTurns];
  }

  get busy(): boolean {
    const t = this.latestTurn;
    return !!((t && !t.ended && !this.broken) || this.command || this.proc.busy);
  }

  pinRemaining(maxIdlePin: number): number | undefined {
    const pending = this.allTurns.reduce((sum, t) => sum + (t.closed ? 0 : t.pendingPermissions), 0);
    return this.toolsRunning || pending > 0
      ? Math.max(0, this.lastActivity + maxIdlePin - performance.now()) : undefined;
  }

  get agyVersion(): string | undefined {
    return this.init?.agentInfo?.version;
  }

  get supportsImages(): boolean {
    return this.init?.agentCapabilities?.promptCapabilities?.image === true;
  }

  constructor(id: string, cwd: string, setup: any, proc: AcpProcess, init: any) {
    this.proc = proc;
    this.init = init;
    this.id = id;
    this.cwd = cwd;
    this.setConfigOptions(setup?.configOptions);
  }

  setConfigOptions(options: any): void {
    if (Array.isArray(options)) this.configOptions = options;
  }

  /** A config option by id, else by category: agy 1.5 uses the same word for both, other builds named the id differently. */
  option(id: string): any {
    return this.configOptions.find((o) => o.id === id) ?? this.configOptions.find((o) => o.category === id);
  }

  current(id: string): string | undefined {
    return this.option(id)?.currentValue;
  }

  /** The option's choices, groups flattened. */
  choices(id: string): { value: string; name?: string }[] {
    const options = this.option(id)?.options;
    return Array.isArray(options) ? options.flatMap((o: any) => (Array.isArray(o.options) ? o.options : [o])) : [];
  }

  values(id: string): string[] {
    return this.choices(id).map((o) => o.value);
  }

  get activeTurn(): Turn | undefined {
    while (this.turn?.closed && this.queuedTurns.length) this.turn = this.queuedTurns.shift();
    return this.turn && !this.turn.closed ? this.turn : undefined;
  }

  get toolsRunning(): boolean {
    for (const tool of this.tools.values()) if (!isFinished(tool)) return true;
    return false;
  }

  /** Background tools pin the process, but do not hold a reply open. */
  get foregroundToolsRunning(): boolean {
    for (const tool of this.tools.values()) if (!isTerminal(tool)) return true;
    return false;
  }

  notifyTool(id: string): void {
    for (const w of this.toolWaiters.get(id) ?? []) w();
  }

  /** agy went on while these commands run (WaitMsBeforeAsync moved them to the background): pi must not
   *  keep waiting on their mirrors, or everything agy does meanwhile stays queued until they end. */
  detachCommands(): void {
    for (const t of this.tools.values()) {
      if (typeof t.rawInput?.CommandLine === "string" && !t.detached && !isTerminal(t)) { // run_command only: MCP calls are kind execute too
        t.detached = true;
        this.notifyTool(t.id);
      }
    }
  }

  /** Resolve when the tool reaches a terminal state (or onChange on every update). */
  waitTool(id: string, signal: AbortSignal | undefined, onChange: (s: ToolState) => void): Promise<ToolState> {
    return new Promise((resolve) => {
      const check = () => {
        const s = this.tools.get(id);
        if (!s) return;
        onChange(s);
        if (isTerminal(s) || s.detached) {
          set.delete(check);
          signal?.removeEventListener("abort", onAbort);
          resolve(s);
        }
      };
      const onAbort = () => {
        const s = this.tools.get(id);
        if (s && !isTerminal(s)) s.aborted = "Cancelled";
        check();
      };
      const set = this.toolWaiters.get(id) ?? new Set<() => void>();
      this.toolWaiters.set(id, set);
      set.add(check);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      else check();
    });
  }

  /** Forget finished, already-mirrored tools (called when a new turn starts). Background ones stay:
   *  agy still reports on them, and their ids must keep mapping to the card already shown. */
  pruneTools(): void {
    for (const [id, s] of this.tools) {
      if (isFinished(s) && this.emitted.has(id)) {
        this.tools.delete(id);
        this.emitted.delete(id);
        this.toolWaiters.delete(id);
      }
    }
  }

  /** Mark every non-terminal tool and wake waiters. */
  settleTools(mark: (s: ToolState) => void, finished = isTerminal): void {
    for (const s of this.tools.values()) {
      if (!finished(s)) {
        mark(s);
        this.notifyTool(s.id);
      }
    }
  }
}


export class Runtime {
  readonly home: string;
  readonly config: RuntimeConfig;
  readonly debug: DebugLog;
  readonly store: BindingStore;
  catalog: Catalog;
  readonly catalogFile: string;
  readonly procs = new Set<AcpProcess>();
  private resuming = new Map<string, Promise<AcpSession | undefined>>();
  private closing = new Map<string, Promise<void>>();
  private stopping?: Promise<void>;
  signingIn = false;
  private opening = new Map<AcpProcess, SessionOwner>();
  private probeDirs = new Set<string>();
  readonly sessions = new Map<string, AcpSession>();
  /** Catalog-change callbacks of live sessions. */
  readonly listeners = new Set<() => void>();
  /** Extension instances of live sessions: a request finds its own by its run's abort signal. */
  readonly instances = new Set<SessionOwner>();
  readonly timing: Timing = { ...TIMING };
  /** pi-web sub-agents offered to agy (MCP tool + wait command). */
  readonly agents: SubagentHost;
  private catalogRefresh: Promise<Catalog> | undefined;
  private seenVersion: string | undefined;
  /** agy updated itself since the last run; shown once in the next chat. */
  versionNotice: string | undefined;

  constructor(home: string) {
    this.home = home;
    this.config = { extraArgs: [], ...readJson(path.join(home, "config.json")) };
    this.debug = new DebugLog(path.join(home, "logs"));
    if (process.env.ACP_DEBUG) this.debug.enable(process.env.ACP_DEBUG);
    this.store = new BindingStore(path.join(home, "bindings"));
    this.store.prune(60 * 24 * 3600_000);
    this.catalogFile = path.join(home, "catalog.json");
    this.catalog = loadCatalog(this.catalogFile, authGeneration(home));
    this.seenVersion = this.catalog.agyVersion;
    this.agents = new SubagentHost(home, this.sessions, (kind, data) => this.debug.write(kind, data));
    process.once("exit", () => {
      for (const proc of this.procs) proc.killSync();
      for (const dir of this.probeDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      }
    });
  }

  private cachedAgyPath?: { key: string; path: string };

  agyPath(platform: NodeJS.Platform = process.platform): string | undefined {
    const key = `${platform}\0${process.cwd()}\0${this.config.agyPath ?? ""}\0${process.env.PI_AGY_BIN ?? ""}\0${process.env.PATH ?? ""}`;
    if (this.cachedAgyPath?.key === key) return this.cachedAgyPath.path;
    const names = agyExecutableNames(platform);
    const candidates = [this.config.agyPath, process.env.PI_AGY_BIN];
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!dir) continue;
      for (const name of names) candidates.push(path.join(dir, name));
    }
    for (const name of names) candidates.push(path.join(os.homedir(), ".local", "bin", name));
    for (const candidate of candidates) {
      if (typeof candidate !== "string" || !candidate) continue;
      const c = path.resolve(candidate);
      try {
        fs.accessSync(c, fs.constants.X_OK);
        if (!fs.statSync(c).isFile()) continue;
        this.cachedAgyPath = { key, path: c };
        return c;
      } catch {}
    }
    return undefined;
  }

  syncCatalog(): void {
    const generation = authGeneration(this.home);
    if (this.catalog.authGeneration !== generation) {
      this.catalog = loadCatalog(this.catalogFile, generation);
      this.emitCatalog();
    }
  }

  private checkLogin(proc?: AcpProcess): void {
    if (this.signingIn || authLocked()) throw new Error("Antigravity sign-in in progress. Try again when it finishes.");
    if (proc && proc.authGeneration !== authGeneration(this.home)) {
      throw new AcpExitError("Antigravity account changed. Send again to reconnect.");
    }
  }

  canSignIn(): boolean {
    return !this.signingIn && !this.stopping && !this.opening.size && !this.resuming.size
      && ![...this.sessions.keys()].some((id) => this.isSessionBusy(id));
  }

  /** Blocks new ACP processes, closes idle ones and drops the cached plan; the caller must call the returned release. */
  async prepareSignIn(): Promise<() => void> {
    if (!this.canSignIn()) throw new Error("Antigravity is busy. Finish other tasks or sign-ins first.");
    this.signingIn = true;
    try {
      await this.shutdown();
    } catch (err) {
      this.signingIn = false;
      throw err;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.signingIn = false;
      this.syncCatalog();
    };
  }

  private spawn(cwd: string): AcpProcess {
    this.checkLogin();
    this.syncCatalog();
    if (this.stopping) throw new AcpExitError("agy is shutting down");
    const command = this.agyPath();
    if (!command) throw new AgyMissingError();
    const proc: AcpProcess = new AcpProcess({
      command, cwd,
      args: ["acp", "--dangerously-skip-permissions", ...this.config.extraArgs],
      env: agyChildEnv(), debug: this.debug,
      onNotification: (method, params) => this.onNotification(proc, method, params),
      onRequest: (method, params) => this.onRequest(proc, method, params),
      onExit: (info) => this.onExit(proc, info),
    }, this.catalog.authGeneration);
    this.procs.add(proc);
    return proc;
  }

  private async initialize(proc: AcpProcess) {
    try {
      return await proc.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "pi-agy-acp", version: VERSION },
      }, 30_000);
    } catch (err) {
      this.cachedAgyPath = undefined;
      throw err;
    }
  }

  private async *sessionPages(proc: AcpProcess) {
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await proc.request("session/list", cursor ? { cursor } : {}, 30_000);
      yield res?.sessions ?? [];
      cursor = res?.nextCursor;
      if (!cursor) break;
    }
  }

  private async hasSessionId(proc: AcpProcess, id: string): Promise<boolean> {
    for await (const page of this.sessionPages(proc)) if (page.some((s: { sessionId: string }) => s.sessionId === id)) return true;
    return false;
  }

  private async disposable<T>(run: (proc: AcpProcess, dir: string, init: any) => Promise<T>): Promise<T> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-probe-"));
    this.probeDirs.add(dir);
    try {
      const proc = this.spawn(dir);
      try { return await run(proc, dir, await this.initialize(proc)); }
      finally { await proc.kill(); }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      this.probeDirs.delete(dir);
    }
  }

  /** Whether an ACP session is currently running, resuming, closing, or holding an unconsumed turn in this process. */
  isSessionBusy(id: string): boolean {
    if (this.resuming.has(id) || this.closing.has(id)) return true;
    const live = this.sessions.get(id);
    return Boolean(live && (live.busy || live.toolsRunning || live.activeTurn));
  }

  async newSession(cwd: string, owner?: SessionOwner): Promise<AcpSession> {
    return (await this.openSession(cwd, owner))!.session;
  }

  /**
   * Fork a settled ACP session when the agent advertises `sessionCapabilities.fork`, otherwise open a
   * fresh session on the same initialized process so fallbacks never spawn a second `agy` process.
   */
  async forkOrNewSession(cwd: string, owner?: SessionOwner, forkFrom?: string): Promise<{ session: AcpSession; forked: boolean }> {
    return (await this.openSession(cwd, owner, { forkFrom }))!;
  }

  async resumeSession(id: string, cwd: string, owner?: SessionOwner): Promise<AcpSession | undefined> {
    const generation = owner?.generation;
    generation?.throwIfAborted();
    const pending = this.resuming.get(id);
    if (pending) {
      if (!await pending) return undefined;
      generation?.throwIfAborted();
      return this.resumeSession(id, cwd, owner);
    }
    const live = this.sessions.get(id);
    this.checkLogin();
    const stale = live && live.proc.authGeneration !== authGeneration(this.home);
    if (stale && this.isSessionBusy(id)) throw new Error("Antigravity account changed. Wait for the running task to finish.");
    if (live && !stale && !live.broken && live.proc.alive && live.cwd === cwd) {
      if (owner) live.cleanupOwner = owner;
      // Grant an unpinned session a fresh idle interval while the caller prepares the prompt,
      // without extending a background pin merely because the session was looked up.
      const now = performance.now();
      if (live.pinRemaining(this.timing.maxIdlePin) === undefined) live.lastActivity = now;
      this.armIdle(live, now);
      return live;
    }
    const resume = (async () => {
      if (live || this.closing.has(id)) await this.closeSession(id);
      generation?.throwIfAborted();
      return (await this.openSession(cwd, owner, { resumeId: id }))?.session;
    })();
    this.resuming.set(id, resume);
    try { return await resume; } finally { this.resuming.delete(id); }
  }

  private async openSession(
    cwd: string,
    owner?: SessionOwner,
    opts?: { resumeId?: string; forkFrom?: string },
  ): Promise<{ session: AcpSession; forked: boolean } | undefined> {
    const resumeId = opts?.resumeId;
    const forkFrom = opts?.forkFrom;
    const generation = owner?.generation;
    generation?.throwIfAborted();
    const proc = this.spawn(cwd);
    if (owner) this.opening.set(proc, owner);
    try {
      const init = await this.initialize(proc);
      let res: any;
      let forked = false;
      if (resumeId) {
        if (!await this.hasSessionId(proc, resumeId)) {
          await proc.kill(); // agy would silently resume an empty session
          return undefined;
        }
        try {
          res = await proc.request("session/resume", {
            sessionId: resumeId, cwd, mcpServers: await this.agents.mcpServers(owner?.sessionId()),
          }, 60_000);
        } catch (err) {
          // Only a definitive rejection of this session warrants replay. Keep the binding on transport failures.
          if (!(err instanceof AcpError) || isAuthError(err) || err.code === -32001) throw err;
          await proc.kill();
          return undefined;
        }
      } else {
        const mcpServers = await this.agents.mcpServers(owner?.sessionId());
        if (forkFrom && init?.agentCapabilities?.sessionCapabilities?.fork && !this.isSessionBusy(forkFrom)) {
          try {
            const forkedRes = await proc.request("session/fork", { sessionId: forkFrom, cwd, mcpServers }, 60_000);
            if (typeof forkedRes?.sessionId === "string" && forkedRes.sessionId && forkedRes.sessionId !== forkFrom && !this.sessions.has(forkedRes.sessionId)) {
              res = forkedRes;
              forked = true;
            }
          } catch (err) {
            // Auth, timeout and transport failures propagate; definitive fork rejections fall back to session/new.
            if (!(err instanceof AcpError) || isAuthError(err) || err.code === -32001) throw err;
          }
        }
        if (!res) {
          generation?.throwIfAborted();
          res = await proc.request("session/new", { cwd, mcpServers }, 60_000);
        }
      }
      generation?.throwIfAborted();
      if (this.stopping || !proc.alive) throw new AcpExitError("agy stopped during session setup");
      this.checkLogin(proc);
      const s = new AcpSession(resumeId ?? res.sessionId, cwd, res, proc, init);
      s.cleanupOwner = s.owner = owner;
      this.sessions.set(s.id, s);
      this.afterSetup(res, s);
      this.armIdle(s);
      return { session: s, forked };
    } catch (err) {
      await proc.kill();
      if (isAuthError(err)) throw new AuthRequiredError();
      throw err;
    } finally { this.opening.delete(proc); }
  }

  isOwnerActive(owner: SessionOwner): boolean {
    for (const s of this.sessions.values()) {
      if (s.cleanupOwner === owner && s.proc.alive && (s.busy || (s.pinRemaining(this.timing.maxIdlePin) ?? 0) > 0)) return true;
    }
    return false;
  }

  async releaseOwner(owner: SessionOwner, bindings: string[] = []): Promise<void> {
    const releases: Promise<void>[] = [];
    for (const [proc, who] of this.opening) if (who === owner) releases.push(proc.kill());
    for (const s of this.sessions.values()) {
      if (s.cleanupOwner === owner || bindings.includes(s.id)) releases.push(this.closeSession(s.id, s));
    }
    await Promise.all(releases);
  }

  async closeSession(id: string, expected?: AcpSession): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) return this.closing.get(id);
    if (expected && expected !== s) return;
    this.sessions.delete(id);
    s.owner = undefined;
    clearIdleTimer(s);
    const close = (async () => {
      try {
        this.cancel(s);
        this.endTurnNow(s, new Error("agy session closed"));
        s.settleTools((t) => { t.aborted = "agy session closed"; }, isFinished);
        if (s.proc.alive) await s.proc.request("session/close", { sessionId: id }, 2000).catch(() => {});
      } finally { await s.proc.kill(); }
    })();
    this.closing.set(id, close);
    try { await close; } finally { this.closing.delete(id); }
  }

  /** Bring model / thought_level to the wanted values (agy resets them on resume). */
  async applyConfig(s: AcpSession, want: { model?: string; piLevel?: string }): Promise<void> {
    if (want.model && s.current("model") !== want.model) await this.setOption(s, "model", want.model);
    const levels = s.values("thought_level");
    const level = mapThinkingLevel(want.piLevel, levels);
    if (level && s.current("thought_level") !== level) await this.setOption(s, "thought_level", level);
  }

  private async setOption(s: AcpSession, configId: string, value: string): Promise<void> {
    try {
      const res = await s.proc.request("session/set_config_option", { sessionId: s.id, configId: s.option(configId)?.id ?? configId, value }, 30_000);
      s.setConfigOptions(res?.configOptions);
    } catch (err) {
      if (err instanceof AcpError) throw new AcpError(err.method, err.code, `agy rejected ${configId}=${value}: ${err.message}`);
      throw err;
    }
  }

  /**
   * A slash command for agy itself (/compact), outside any reply: no turn, nothing shown in pi, and
   * Stop stays in force (only the user's next message lifts it). What agy says on its own meanwhile
   * opens a reply as usual. A chat prompt sent meanwhile takes over, as agy does natively: the
   * command's prompt returns at once and the command fails as interrupted.
   */
  async command(s: AcpSession, text: string, config: { model?: string; piLevel?: string }, signal?: AbortSignal): Promise<any> {
    this.activity(s);
    const mine = (s.command = {});
    const interrupted = () => new Error(`A new message interrupted ${text}.`);
    try {
      await this.applyConfig(s, config); // agy resets the model on resume
      const proc = s.proc;
      if (signal?.aborted) throw new Error("Cancelled");
      this.checkLogin(proc);
      if (s.command !== mine) throw interrupted(); // sent now, it would steer that message's reply
      const onAbort = () => proc.notify("session/cancel", { sessionId: s.id });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const result = await proc.request("session/prompt", { sessionId: s.id, prompt: [{ type: "text", text }] }, this.timing.commandTimeout);
        if (s.command !== mine) throw interrupted();
        return result;
      } catch (err) {
        if (s.command === mine && err instanceof AcpError && err.code === -32001) this.retire(s); // timed out: agy may never end it
        throw err;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    } finally {
      if (s.command === mine) s.command = undefined;
    }
  }

  /** Start a turn, or steer the running one: agy supersedes the previous prompt natively. */
  async prompt(s: AcpSession, blocks: any[]): Promise<Turn> {
    this.activity(s);
    if (this.sessions.get(s.id) !== s || !s.proc.alive || s.broken) throw new AcpExitError("agy session is no longer live");
    const proc = s.proc;
    this.checkLogin(proc);
    s.command = undefined; // agy ends a command's prompt when this one arrives
    const cur = s.latestTurn;
    let turn = cur && !cur.ended ? cur : undefined;
    if (!turn) {
      s.turn = turn = new Turn();
      s.queuedTurns.length = 0;
      s.pruneTools();
      s.usage.used = undefined; // turns without usage_update (e.g. /compact) must not reuse the last value
      this.armWatchdog(s, turn);
    }
    const n = ++turn.latestPrompt;
    clearTimeout(turn.nudgeTimer); // the user's steer takes over from a pending nudge
    turn.nudgeTimer = undefined;
    turn.release();
    turn.callStarts();
    turn.lastActivity = performance.now();
    turn.phase = "prompt"; // a prompt is in flight again (steer)
    clearTimeout(turn.wakeTimer);
    s.stopped = false;
    // Settle synchronously inside stdout framing so a batched notification after end_turn sees the ended turn.
    proc.request(
      "session/prompt",
      { sessionId: s.id, prompt: blocks },
      undefined,
      (error, result) => this.endTurn(s, turn, n, error ? { error: isAuthError(error) ? new AuthRequiredError() : error } : { result }),
    ).catch(() => {});
    return turn;
  }

  private endTurn(s: AcpSession, turn: Turn, n: number, item: { result?: any; error?: Error }): void {
    if (turn.latestPrompt !== n || turn.ended) {
      // superseded by a steer: agy still billed that prompt
      if (!turn.ended) turn.carriedUsage = addUsage(turn.carriedUsage, item.result?.usage);
      return;
    }
    const reported = item.result?.stopReason === "end_turn" ? turn.reported : undefined;
    if (reported && TRANSIENT.test(reported) && !s.ephemeral && !turn.cancelled && turn.nudges < 2) {
      // Google's backend 404s mid-turn now and then and agy gives up at once, yet a follow-up in the
      // same conversation almost always recovers: nudge it, keeping the turn (and pi's reply) open
      turn.report = "";
      turn.carriedUsage = addUsage(turn.carriedUsage, item.result?.usage);
      turn.nudgeTimer = setTimeout(() => {
        turn.nudgeTimer = undefined;
        if (turn.ended || turn.cancelled || turn.latestPrompt !== n || this.sessions.get(s.id) !== s) return;
        this.prompt(s, [{ type: "text", text: TRANSIENT_CONTINUE }]).catch((error: Error) => this.finishTurn(s, turn, { error }));
      }, (this.timing.transientRetry ?? 1_500) * ++turn.nudges);
      return;
    }
    if (!reported && !s.ephemeral && !turn.cancelled && item.result?.stopReason === "end_turn" && [...s.tools.values()].some(holdsTurn)) {
      // agy moved a command to the background and reports when it is done: keep the pi reply
      // open, like pi's own bash. Daemons and schedules do not hold it.
      turn.phase = "grace";
      turn.endResult = item.result;
      s.settleTools((t) => {
        if (holdsTurn(t)) t.holding = true;
        else t.background = true;
      });
      return;
    }
    this.finishTurn(s, turn, item);
  }

  private finishTurn(s: AcpSession, turn: Turn, item: { result?: any; error?: Error }): void {
    if (turn.ended) return;
    clearTimeout(turn.wakeTimer);
    turn.ended = true;
    s.settleTools((t) => {
      if (item.error) t.aborted = item.error.message;
      else if (turn.cancelled) t.aborted = "Cancelled";
      else t.background = true;
    });
    turn.abort.abort();
    const report = turn.reported;
    if (!report) turn.release();
    turn.report = "";
    const stop = item.result?.stopReason;
    turn.failed = Boolean(item.error || report || turn.cancelled || stop === "refusal" || stop === "cancelled");
    turn.queue.push({ kind: "end", ...item, ...(report ? { report } : {}), used: s.usage.used });
  }

  /** End the running turn locally (watchdog, close, exit) and ignore whatever agy returns later. */
  private endTurnNow(s: AcpSession, error: Error): void {
    for (const turn of s.allTurns) {
      if (turn.ended) continue;
      turn.latestPrompt++;
      clearTimeout(turn.wakeTimer);
      turn.ended = true;
      turn.failed = true;
      turn.abort.abort();
      turn.release(); // without end_turn, held text is not a confirmed report
      turn.queue.push({ kind: "end", error, used: s.usage.used });
    }
  }

  /** A reply agy starts on its own (no prompt): opened in pi through the owner. */
  private startWake(s: AcpSession): Turn {
    const turn = new Turn();
    turn.phase = "quiet";
    turn.endResult = { stopReason: "end_turn" };
    if (s.activeTurn) {
      s.queuedTurns.push(turn);
    } else {
      s.turn = turn;
      s.pruneTools();
    }
    s.usage.used = undefined;
    this.armWatchdog(s, turn);
    s.owner?.onWake?.();
    return turn;
  }

  /** While agy owes a reply: end it once nothing runs and agy has been quiet for a moment. */
  private wakeCheck(s: AcpSession, turn: Turn): void {
    clearTimeout(turn.wakeTimer);
    turn.wakeTimer = undefined;
    const wait = turn.wakeDelay(s.foregroundToolsRunning, this.timing);
    if (wait !== undefined) turn.wakeTimer = setTimeout(() => this.finishTurn(s, turn, { result: turn.endResult }), wait);
  }

  cancel(s: AcpSession): void {
    const turns = s.allTurns.filter((t) => !t.closed && !t.ended && !t.cancelled);
    if (!turns.length) return;
    s.stopped = true;
    for (const turn of turns) {
      turn.cancelled = true;
      turn.abort.abort(); // dismiss permission dialogs
    }
    s.proc.notify("session/cancel", { sessionId: s.id });
    for (const turn of turns) {
      // no prompt in flight to return "cancelled": end it here (agy stops the background command)
      if (turn.awaitingWake) this.finishTurn(s, turn, { result: turn.endResult });
      else if (turn.nudgeTimer) {
        clearTimeout(turn.nudgeTimer);
        this.finishTurn(s, turn, { result: { stopReason: "cancelled" } });
      }
    }
  }

  private armWatchdog(s: AcpSession, turn: Turn): void {
    const tick = () => { if (this.watchdog(s, turn)) setTimeout(tick, 30_000).unref(); };
    setTimeout(tick, 30_000).unref();
  }

  /** One watchdog check; false once the turn is over. */
  watchdog(s: AcpSession, turn: Turn): boolean {
    if (turn.ended) return false;
    const verdict = turn.watchdog(s.foregroundToolsRunning, performance.now(), this.timing);
    if (verdict === "ok") return true;
    if (verdict === "release") {
      // no cancel: the command may still be running, and agy's later report opens a new reply
      this.finishTurn(s, turn, { result: turn.endResult });
    } else {
      s.stopped = true;
      s.proc.notify("session/cancel", { sessionId: s.id });
      const limitMin = turn.watchdogLimit(this.timing) / 60_000;
      this.endTurnNow(s, new Error(`agy produced no output for ${limitMin} minutes; cancelled this turn`));
      this.retire(s);
    }
    return false;
  }

  retire(s: AcpSession): void {
    s.broken = true;
    void this.closeSession(s.id, s);
  }

  // -- inbound ---------------------------------------------------------------

  private onNotification(proc: AcpProcess, method: string, params: any): void {
    if (method !== "session/update") return;
    const s = this.sessions.get(params?.sessionId);
    const u = params?.update;
    if (!u || s?.proc !== proc) return;
    this.activity(s);
    // the command's own model call: not the close of a reply's step, nor the context size of one
    if (s.command && u.sessionUpdate === "usage_update") return;
    const cur = s.latestTurn;
    let turn = cur && !cur.ended ? cur : undefined;
    if (u.sessionUpdate === "tool_call_update" && s.tools.get(u.toolCallId)?.background) turn = undefined;
    const speaks = ["agent_message_chunk", "agent_thought_chunk", "plan"].includes(u.sessionUpdate)
      || (u.sessionUpdate === "tool_call" && !s.tools.has(u.toolCallId));
    // a new model call (text, thought, plan, or a call's closing usage_update): agy is not waiting on its commands
    if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update" && (speaks || u.sessionUpdate === "usage_update")) s.detachCommands();
    if (!turn && speaks && !s.ephemeral && !s.stopped) {
      const prev = cur;
      if (prev && !prev.closed && !prev.failed) {
        // pi has not finished the previous reply yet: let this join it, before its end
        if (u.sessionUpdate === "tool_call") s.tools.set(u.toolCallId, detachIfForever(mergeToolUpdate(undefined, u)));
        prev.queue.insertBeforeEnd({ kind: "update", update: u });
        return;
      }
      // agy talking with no reply open (e.g. a background command finished): open one
      turn = this.startWake(s);
    }
    if (turn) {
      turn.lastActivity = s.lastActivity;
      if (u.sessionUpdate === "usage_update") turn.note("usage");
      else if (speaks) turn.note("speaks");
    }
    switch (u.sessionUpdate) {
      case "tool_call":
      case "tool_call_update": {
        const prev = s.tools.get(u.toolCallId);
        const held = !!prev && holdsTurn(prev); // before the merge, which updates prev in place
        const state = detachIfForever(mergeToolUpdate(prev, u));
        s.tools.set(state.id, state);
        if (turn && dispatchesBackgroundAgent(state)) turn.delegated = true;
        if (held && isTerminal(state)) turn?.note("command-done");
        // nothing waits for daemons/timers once agy has handed control back, or for tools outside a reply
        if (!isTerminal(state) && (!turn || (turn.awaitingWake && runsForever(state)))) state.background = true;
        s.notifyTool(state.id);
        // updates of shown tools go straight to their mirror waiters, not through the stream
        if (turn && !s.emitted.has(state.id)) turn.push(u);
        break;
      }
      case "agent_message_chunk":
      case "agent_thought_chunk":
      case "plan":
        if (turn && !turn.hold(u)) turn.push(u);
        break;
      case "usage_update":
        turn?.callStarts();
        s.usage = { used: u.used, size: u.size };
        this.noteContextWindow(s, u.size);
        break;
      case "config_option_update":
        s.setConfigOptions(u.configOptions);
        break;
      case "current_mode_update": {
        const mode = s.option("mode");
        if (mode) mode.currentValue = u.currentModeId;
        break;
      }
      case "session_info_update":
        if (u.title) s.owner?.onTitle?.(u.title);
        break;
      default:
        break; // user_message_chunk only appears in load replays, which we do not use
    }
    if (turn?.awaitingWake) this.wakeCheck(s, turn);
  }

  private async onRequest(proc: AcpProcess, method: string, params: any): Promise<unknown> {
    if (method !== "session/request_permission") throw new AcpError(method, -32601, `pi-agy-acp does not support ${method}`);
    const s = this.sessions.get(params?.sessionId);
    const cancelled = { outcome: { outcome: "cancelled" } };
    if (s?.proc !== proc) return cancelled;
    this.activity(s);
    const tc = params.toolCall ?? {};
    const isQuestion = typeof tc.toolCallId === "string" && tc.toolCallId.startsWith("interaction_");
    const options: any[] = Array.isArray(params.options) ? params.options : [];
    if (!isQuestion) {
      // Fallback for tool approvals that agy still forwards instead of handling itself.
      const deny = s.ephemeral || s.stopped;
      const pick = deny
        ? options.find((o) => o.kind === "reject_once")
        : options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always");
      // A refused command may never send a terminal update; don't make the next turn wait for it.
      if (!deny && pick && tc.toolCallId) {
        const state = mergeToolUpdate(s.tools.get(tc.toolCallId), tc);
        s.tools.set(state.id, state);
      } else {
        const state = s.tools.get(tc.toolCallId);
        if (state && !isFinished(state)) {
          state.aborted = pick ? "Denied" : "Cancelled";
          s.notifyTool(state.id);
        }
      }
      return pick ? { outcome: { outcome: "selected", optionId: pick.optionId } } : cancelled;
    }
    // agy asking the user a question (pick one of its options) is not an approval: ask.
    const latest = s.latestTurn;
    const turn = latest && !latest.closed ? latest : undefined;
    if (turn) {
      turn.pendingPermissions++;
      clearTimeout(turn.wakeTimer); // a reply waiting on the user does not end on silence
      turn.wakeTimer = undefined;
      turn.note("question");
    }
    try {
      const ctx = s.owner?.ctx();
      if (!ctx?.hasUI || !ctx.ui) return cancelled;
      const choice = await askQuestion(ctx, tc, options, turn?.abort.signal);
      return choice ? { outcome: { outcome: "selected", optionId: choice } } : cancelled;
    } catch {
      return cancelled;
    } finally {
      this.activity(s);
      if (turn) { turn.pendingPermissions--; turn.lastActivity = performance.now(); this.wakeCheck(s, turn); }
    }
  }

  private onExit(proc: AcpProcess, info: { code: number | null; signal: string | null; stderr: string }): void {
    this.procs.delete(proc);
    const lastExit = `code=${info.code} signal=${info.signal}`;
    const err = new AcpExitError(`agy process exited (${lastExit}). It restarts and resumes the session on your next message; this turn is not resent automatically so it does not repeat actions.`);
    for (const s of this.sessions.values()) {
      if (s.proc !== proc) continue;
      clearIdleTimer(s);
      this.sessions.delete(s.id);
      s.owner = undefined;
      s.settleTools((t) => { t.aborted = "agy process exited"; }, isFinished);
      this.endTurnNow(s, err);
    }
  }

  // -- catalog ---------------------------------------------------------------

  private afterSetup(res: any, { agyVersion }: AcpSession): void {
    const tier = res?._meta?.antigravity?.tier?.name;
    if (tier) this.catalog.tier = tier;
    if (this.seenVersion && agyVersion && this.seenVersion !== agyVersion) {
      this.versionNotice = `agy updated from ${this.seenVersion} to ${agyVersion}. If replies or tool cards look off, the new version may behave differently.`;
    }
    this.seenVersion = agyVersion ?? this.seenVersion;
    const stale = !this.catalog.fetchedAt || this.catalog.agyVersion !== agyVersion || Date.now() - this.catalog.fetchedAt > 24 * 3600_000;
    if (stale) void this.refreshCatalog().catch((err) => this.debug.write("catalog-error", String(err)));
  }

  /** Probe every model's thought_level options in a throwaway session (config RPCs only, no prompts). */
  refreshCatalog(): Promise<Catalog> {
    this.catalogRefresh ??= this.probeCatalog().finally(() => { this.catalogRefresh = undefined; });
    return this.catalogRefresh;
  }

  private async probeCatalog(): Promise<Catalog> {
    return this.disposable(async (proc, cwd, init) => {
      const res = await proc.request("session/new", { cwd, mcpServers: [] }, 60_000);
      const probe = new AcpSession(res.sessionId, cwd, res, proc, init);
      try {
        const models: Catalog["models"] = [];
        const old = new Map(this.catalog.models.map((m) => [m.id, m]));
        for (const o of probe.choices("model")) {
          await this.setOption(probe, "model", o.value);
          models.push({ id: o.value, name: o.name ?? o.value, levels: probe.values("thought_level"), contextWindow: old.get(o.value)?.contextWindow });
        }
        this.checkLogin(proc);
        if (models.length) {
          this.catalog = { ...this.catalog, v: 1, models, agyVersion: probe.agyVersion, fetchedAt: Date.now() };
          saveCatalog(this.catalogFile, this.catalog);
          this.emitCatalog();
        }
        return this.catalog;
      } finally { await proc.request("session/close", { sessionId: probe.id }, 2000).catch(() => {}); }
    });
  }

  private noteContextWindow(s: AcpSession, size: unknown): void {
    if (typeof size !== "number" || size <= 0) return;
    if (s.proc.authGeneration !== this.catalog.authGeneration) return;
    const m = this.catalog.models.find((x) => x.id === s.current("model"));
    if (!m || m.contextWindow === size) return;
    m.contextWindow = size;
    saveCatalog(this.catalogFile, this.catalog);
    this.emitCatalog();
  }

  private emitCatalog(): void {
    for (const l of this.listeners) {
      try { l(); } catch { this.listeners.delete(l); } // a disposed session's pi API throws
    }
  }

  // -- lifecycle -------------------------------------------------------------

  private activity(s: AcpSession): void {
    const now = performance.now();
    s.lastActivity = now;
    this.armIdle(s, now);
  }

  private scheduleIdle(s: AcpSession, delay: number, now: number): void {
    clearTimeout(s.idleTimer);
    const wait = Math.max(0, delay);
    s.idleAt = now + wait;
    s.idleTimer = setTimeout(() => {
      s.idleTimer = undefined;
      s.idleAt = undefined;
      if (this.sessions.get(s.id) !== s) return;
      const fireNow = performance.now();
      if (s.busy) return this.armIdle(s, fireNow);
      const pin = s.pinRemaining(this.timing.maxIdlePin);
      if (pin !== undefined) {
        if (pin > 0) return this.scheduleIdle(s, Math.min(this.timing.idleShutdown, pin), fireNow);
        void this.closeSession(s.id, s);
        return;
      }
      const remaining = s.lastActivity + this.timing.idleShutdown - fireNow;
      if (remaining > 0) return this.scheduleIdle(s, remaining, fireNow);
      void this.closeSession(s.id, s);
    }, wait).unref();
  }

  private armIdle(s: AcpSession, now = performance.now()): void {
    if (this.sessions.get(s.id) !== s) return;
    const idle = this.timing.idleShutdown;
    const delay = s.busy ? idle : Math.min(idle, s.pinRemaining(this.timing.maxIdlePin) ?? idle);
    const targetAt = now + Math.max(0, delay);
    if (s.idleTimer && s.idleAt !== undefined && s.idleAt <= targetAt) return;
    this.scheduleIdle(s, delay, now);
  }

  async shutdown(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      try {
        await Promise.all([...this.closing.values(), ...Array.from(this.sessions.keys(), (id) => this.closeSession(id))]);
      } finally {
        await Promise.all([...this.procs].map((proc) => proc.kill()));
        await Promise.allSettled(this.resuming.values());
      }
    })();
    try { await this.stopping; } finally { this.stopping = undefined; }
  }
}

/** agy asks the user to pick one of its options (toolCallId interaction_*). */
function clearIdleTimer(s: AcpSession): void {
  clearTimeout(s.idleTimer);
  s.idleTimer = s.idleAt = undefined;
}

async function askQuestion(ctx: any, tc: any, options: any[], signal?: AbortSignal): Promise<string | undefined> {
  const seen = new Map<string, number>();
  const labels = options.map((o) => {
    const l = String(o.name || o.optionId);
    const n = (seen.get(l) ?? 0) + 1;
    seen.set(l, n);
    return n > 1 ? `${l} (${n})` : l;
  });
  const picked = await ctx.ui.select(`agy asks: ${tc.title || "choose one"}`, labels, { timeout: 600_000, signal });
  return picked === undefined ? undefined : options[labels.indexOf(picked)]?.optionId;
}

function readJson(file: string): Record<string, any> {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; }
}

/** One runtime per pi process, shared by every extension instance (jiti reloads modules per session). */
export function getRuntime(): Runtime {
  const key = Symbol.for(`pi-agy-acp.runtime.${VERSION}`);
  const g = globalThis as any;
  if (!g[key]) {
    const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi/agent");
    const home = process.env.PI_AGY_ACP_HOME ?? path.join(agentDir, "pi-agy-acp");
    g[key] = new Runtime(home);
    registerAuthRuntime(g[key]);
  } else g[key].syncCatalog();
  return g[key];
}
