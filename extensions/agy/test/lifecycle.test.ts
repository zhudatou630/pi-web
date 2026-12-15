import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { createJiti } from "jiti";
import { assistants, createSession, FAKE_AGY, lastText, runtime, setupEnv, sleep, until } from "./helpers.ts";

const env = setupEnv("lifecycle", { agyPath: path.relative(process.cwd(), FAKE_AGY) });
const host = createJiti(import.meta.url);
afterEach(async () => { await runtime()?.shutdown(); });

test("each chat starts in its own cwd; crash, concurrent resume and shutdown stay isolated", async () => {
  const other = fs.mkdtempSync(path.join(env.root, "ws-"));
  const a = await createSession(env);
  const b = await createSession({ ...env, cwd: other });
  await Promise.all([a.session.prompt("first workspace"), b.session.prompt("second workspace")]);
  const rt = runtime();
  const [first, second] = [env.cwd, other].map((cwd) => {
    const s = [...rt.sessions.values()].find((s) => s.cwd === cwd);
    assert.equal(env.frames().find((f) => f.argv && f.pid === s.proc.pid)?.cwd, cwd);
    return s;
  });
  assert.notEqual(first.proc.pid, second.proc.pid);
  process.kill(first.proc.pid, "SIGKILL");
  await until(() => !rt.sessions.has(first.id));
  assert.equal(rt.sessions.get(second.id), second);
  const resumed = await Promise.all([rt.resumeSession(first.id, env.cwd), rt.resumeSession(first.id, env.cwd)]);
  assert.ok(resumed[0]?.proc.alive);
  assert.equal(resumed[0], resumed[1]);
  assert.equal(env.frames().filter((f) => f.method === "session/resume" && f.params.sessionId === first.id).length, 1);
  await b.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(second.proc.alive, false);
  assert.equal(resumed[0].proc.alive, true);
});

test("idle release preserves the binding for a cold, transcript-free next prompt", async () => {
  const { session } = await createSession(env);
  const rt = runtime();
  const previous = rt.timing.idleShutdown;
  try {
    rt.timing.idleShutdown = 120;
    await session.prompt("before idle");
    const id = env.prompts().at(-1).params.sessionId;
    const proc = rt.sessions.get(id).proc;
    await until(() => !proc.alive);
    assert.ok(!rt.sessions.has(id));
    await session.prompt("after idle");
    const { params, pid } = env.prompts().at(-1);
    assert.equal(params.sessionId, id);
    assert.notEqual(pid, proc.pid);
    assert.deepEqual(params.prompt, [{ type: "text", text: "after idle" }]);
    assert.match(lastText(session), /after idle/);
  } finally { rt.timing.idleShutdown = previous; }
});

function update(s: any, update: any) {
  s.proc.child.stdout.emit("data", JSON.stringify({ method: "session/update", params: { sessionId: s.id, update } }) + "\n");
}
const progress = (s: any) => update(s, { sessionUpdate: "tool_call_update", toolCallId: "job", status: "in_progress" });

test("silence budget starts at last progress; another daemon can outlive it without holding a reply", async () => {
  await createSession(env);
  const rt = runtime();
  const previous = { ...rt.timing };
  let tick;
  try {
    Object.assign(rt.timing, { idleShutdown: 400, maxIdlePin: 460, wakeSettle: 90 });
    const [silent, live] = await Promise.all([rt.newSession(env.cwd), rt.newSession(env.cwd)]);
    await sleep(30); // both setup notifications have arrived
    progress(silent);
    progress(live);
    update(live, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "report" } });
    update(live, { sessionUpdate: "usage_update" });
    const turn = live.activeTurn;
    const started = turn.lastActivity;
    tick = setInterval(() => progress(live), 30);
    await until(() => turn.ended, 300);
    assert.equal(turn.lastActivity, started);
    await until(() => !silent.proc.alive);
    const elapsed = performance.now() - silent.lastActivity;
    assert.ok(elapsed >= 460 && elapsed < 800, `release after ${elapsed}ms`);
    assert.ok(live.proc.alive);
  } finally { clearInterval(tick); Object.assign(rt.timing, previous); }
});

test("shutdown waits for processes that have not registered a session yet", async () => {
  await createSession(env);
  const rt = runtime();
  const requests = Promise.allSettled([rt.newSession(env.cwd), rt.refreshCatalog()]);
  const starting = [...rt.procs];
  assert.equal(starting.length, 2);
  await Promise.all([rt.shutdown(), rt.shutdown()]);
  assert.ok(starting.every((proc) => !proc.alive));
  assert.equal(rt.procs.size, 0);
  assert.equal(rt.sessions.size, 0);
  assert.ok((await requests).every((p) => p.status === "rejected"));
});

test("host liveness holds pinned work, respects its deadline and unregisters on explicit shutdown", async (t) => {
  const { SESSION_LIVENESS_REGISTRY_KEY, hasActiveSessionLivenessProvider } = await host.import<any>("../../../lib/session-liveness.ts");
  const registry = (globalThis as any)[Symbol.for(SESSION_LIVENESS_REGISTRY_KEY)];
  const register = registry.register.bind(registry);
  let disposals = 0;
  t.mock.method(registry, "register", (provider: any) => {
    const dispose = register(provider);
    return () => { disposals++; dispose(); };
  });
  const { session } = await createSession(env);
  const identity = { sessionId: session.sessionManager.getSessionId() };
  await session.prompt("hello");
  const s = runtime().sessions.get(env.prompts().at(-1).params.sessionId);
  assert.equal(hasActiveSessionLivenessProvider(identity), false);
  progress(s);
  assert.equal(hasActiveSessionLivenessProvider(identity), true);
  s.lastActivity -= runtime().timing.maxIdlePin;
  assert.equal(hasActiveSessionLivenessProvider(identity), false);
  progress(s);
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(disposals, 1);
  assert.equal(s.proc.alive, false);
  assert.equal(hasActiveSessionLivenessProvider(identity), false);
});

for (const cold of [false, true]) test(`stable pi identity moves to another worktree (cold=${cold})`, async () => {
  const old = fs.mkdtempSync(path.join(env.root, "worktree-"));
  const { session } = await createSession({ ...env, cwd: old });
  await session.prompt("before move");
  const id = env.prompts().at(-1).params.sessionId;
  const proc = runtime().sessions.get(id).proc;
  const sm = session.sessionManager;
  if (cold) await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  fs.rmSync(old, { recursive: true });
  const moved = await createSession(env, { entries: [sm.getHeader(), ...sm.getEntries()] });
  assert.equal(moved.session.sessionManager.getSessionId(), sm.getSessionId());
  if (cold) {
    await moved.session.prompt("/agy compact");
    assert.deepEqual(env.prompts().at(-1).params.prompt, [{ type: "text", text: "/compact" }]);
    assert.equal(runtime().sessions.get(id).cwd, env.cwd);
  }
  await moved.session.prompt("after move");
  assert.equal(proc.alive, false);
  assert.equal(env.prompts().at(-1).params.sessionId, id);
  assert.equal(env.frames().findLast((f) => f.method === "session/resume").params.cwd, env.cwd);
  assert.equal(runtime().store.load(sm.getSessionId()).bindings[0].cwd, env.cwd);
});

for (const method of ["session/new", "session/resume"]) for (const reset of ["quit", "new"]) {
  test(`${reset} invalidates a paused ${method}`, async () => {
    const { session } = await createSession(env);
    const rt = runtime();
    if (method === "session/resume") {
      await session.prompt("before close");
      await rt.shutdown();
    }
    const before = env.frames().length;
    process.env.FAKE_PAUSE_OPEN = method;
    try {
      const run = session.prompt("paused setup");
      await until(() => env.frames().slice(before).some((f) => f.method === method));
      const [proc] = rt.procs;
      if (reset === "quit") await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      else await session.prompt("/agy new");
      assert.equal(proc.alive, false);
      await run;
      assert.equal(rt.sessions.size, 0);
      assert.equal(rt.store.load(session.sessionManager.getSessionId()).bindings.length, reset === "quit" && method === "session/resume" ? 1 : 0);
    } finally { delete process.env.FAKE_PAUSE_OPEN; }
  });
}

for (const method of ["initialize", "session/list"]) test(`temporary ${method} failure keeps the binding`, async () => {
  const { session } = await createSession(env);
  await session.prompt("original");
  const id = env.prompts().at(-1).params.sessionId;
  const rt = runtime();
  await rt.shutdown();
  process.env.FAKE_FAIL_RPC = method;
  try { await session.prompt("temporarily offline"); } finally { delete process.env.FAKE_FAIL_RPC; }
  assert.match(assistants(session).at(-1).errorMessage, /test RPC failure/);
  assert.equal(rt.store.load(session.sessionManager.getSessionId()).bindings[0].acpSessionId, id);
  assert.equal(rt.procs.size, 0);
  await session.prompt("retry");
  assert.equal(env.prompts().at(-1).params.sessionId, id);
});

test("a definitive resume rejection replays into a fresh session in the current worktree", async () => {
  const { session } = await createSession(env);
  await session.prompt("remember apricot");
  const id = env.prompts().at(-1).params.sessionId;
  await runtime().shutdown();
  process.env.FAKE_FAIL_RPC = "session/resume";
  try { await session.prompt("what fruit?"); } finally { delete process.env.FAKE_FAIL_RPC; }
  const { params } = env.prompts().at(-1);
  assert.notEqual(params.sessionId, id);
  assert.match(params.prompt[0].text, /^<pi_conversation_history[\s\S]*remember apricot/);
  const file = runtime().store.load(session.sessionManager.getSessionId());
  assert.deepEqual(file.bindings.map((b: any) => [b.acpSessionId, b.cwd]), [[params.sessionId, env.cwd]]);
});

test("watchdog retires only the wedged process and preserves its terminal error", async () => {
  const { session } = await createSession(env);
  const rt = runtime();
  const run = session.prompt("SCRIPT:hang");
  await until(() => env.prompts().at(-1)?.params.prompt[0]?.text === "SCRIPT:hang");
  const s = rt.sessions.get(env.prompts().at(-1).params.sessionId);
  await until(() => s.turn?.latestPrompt === 1);
  s.turn.lastActivity -= rt.timing.watchdog + 1;
  assert.equal(rt.watchdog(s, s.turn), false);
  await run;
  assert.match(assistants(session).at(-1).errorMessage, /10 minutes/);
  await until(() => !s.proc.alive);
  const replacement = await rt.resumeSession(s.id, s.cwd);
  await rt.closeSession(s.id, s);
  assert.ok(replacement.proc.alive);
});

test("watchdog gives turns with agy built-in subagents 30 minutes before retiring", async () => {
  const { session } = await createSession(env);
  const rt = runtime();
  const run = session.prompt("SCRIPT:builtin_subagent_hang");
  await until(() => env.prompts().at(-1)?.params.prompt[0]?.text === "SCRIPT:builtin_subagent_hang");
  const s = rt.sessions.get(env.prompts().at(-1).params.sessionId);
  await until(() => s.turn?.delegated === true);
  s.turn.lastActivity -= rt.timing.watchdog + 60_000;
  assert.equal(rt.watchdog(s, s.turn), true, "11 minutes of silence is allowed while waiting on a built-in subagent");
  s.turn.lastActivity -= rt.timing.subagentWatchdog;
  assert.equal(rt.watchdog(s, s.turn), false);
  await run;
  assert.match(assistants(session).at(-1).errorMessage, /30 minutes/);
  await until(() => !s.proc.alive);
});

for (const supersede of [false, true]) test(`compact timeout only retires its own command (supersede=${supersede})`, async () => {
  const { session } = await createSession(env);
  const rt = runtime();
  const previous = rt.timing.commandTimeout;
  process.env.FAKE_HANG_COMPACT = "1";
  try {
    await session.prompt("compact me");
    const s = rt.sessions.get(env.prompts().at(-1).params.sessionId);
    rt.timing.commandTimeout = 240;
    const timeout = assert.rejects(rt.command(s, "/compact", {}), /timed out/);
    await until(() => env.prompts().at(-1).params.prompt[0]?.text === "/compact");
    const chat = supersede ? session.prompt("SCRIPT:quiet") : undefined;
    await timeout;
    assert.equal(s.broken, !supersede);
    if (supersede) {
      assert.ok(s.proc.alive && s.activeTurn && !s.activeTurn.ended);
      await chat;
      assert.equal(assistants(session).at(-1).stopReason, "stop");
    } else await until(() => !s.proc.alive);
  } finally { delete process.env.FAKE_HANG_COMPACT; rt.timing.commandTimeout = previous; }
});

test("a host-relative executable starts in chat and probe directories", async () => {
  await createSession(env);
  const rt = runtime();
  assert.equal(path.isAbsolute(rt.config.agyPath), false);
  assert.equal(rt.agyPath(), FAKE_AGY);
  const { findAgyCli } = await host.import<any>("../../../lib/agy.ts");
  assert.equal(findAgyCli(), FAKE_AGY);
  const s = await rt.newSession(env.cwd);
  await rt.refreshCatalog();
  assert.ok(s.proc.alive);
});

test("Runtime.agyPath finds agy.exe on Windows PATH and matches findAgyCli", async () => {
  await createSession(env);
  const rt = runtime();
  const bin = fs.mkdtempSync(path.join(env.root, "win-bin-"));
  const exe = path.join(bin, "agy.exe");
  const bare = path.join(bin, "agy");
  fs.writeFileSync(exe, "");
  fs.chmodSync(exe, 0o755);
  const previous = { agyPath: rt.config.agyPath, bin: process.env.PI_AGY_BIN, path: process.env.PATH, home: process.env.PI_AGY_ACP_HOME };
  rt.config.agyPath = undefined;
  delete process.env.PI_AGY_BIN;
  process.env.PI_AGY_ACP_HOME = path.join(env.root, "no-config");
  process.env.PATH = bin;
  try {
    const { findAgyCli } = await host.import<any>("../../../lib/agy.ts");
    assert.equal(rt.agyPath("win32"), exe);
    assert.equal(findAgyCli(undefined, "win32"), exe);
    fs.writeFileSync(bare, "");
    fs.chmodSync(bare, 0o755);
    assert.equal(rt.agyPath("win32"), exe);
    assert.equal(rt.agyPath("linux"), bare);
  } finally {
    rt.config.agyPath = previous.agyPath;
    for (const [key, value] of [["PI_AGY_BIN", previous.bin], ["PATH", previous.path], ["PI_AGY_ACP_HOME", previous.home]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("synchronous host exit removes unfinished probe directories", () => {
  const tmp = fs.mkdtempSync(path.join(env.root, "tmp-"));
  const url = new URL("../src/runtime.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { getRuntime } from ${JSON.stringify(url)};
    import { readdirSync } from "node:fs";
    void getRuntime().refreshCatalog();
    process.exit(readdirSync(process.env.TMPDIR).length === 1 ? 0 : 1);
  `], { env: { ...process.env, TMPDIR: tmp } });
  assert.equal(child.status, 0, child.stderr.toString());
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test("an account change in another process invalidates the disk catalog and reopens idle ACP sessions", async () => {
  const { session } = await createSession(env);
  await session.prompt("before account switch");
  const rt = runtime();
  await rt.refreshCatalog();
  const { pid, params } = env.prompts().at(-1);
  const old = rt.sessions.get(params.sessionId);
  assert.ok(rt.catalog.fetchedAt);
  // The provider page can switch accounts before its process has loaded a runtime.
  const auth = new URL("../src/auth-lock.ts", import.meta.url).href;
  const runtimeUrl = new URL("../src/runtime.ts", import.meta.url).href;
  const other = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { acquireAuthLock, prepareSignIn } from ${JSON.stringify(auth)};
    import { getRuntime } from ${JSON.stringify(runtimeUrl)};
    const unlock = await acquireAuthLock();
    const release = await prepareSignIn();
    release();
    unlock();
    if (getRuntime().catalog.fetchedAt || getRuntime().catalog.tier) process.exit(1);
  `], { timeout: 10_000 });
  assert.equal(other.status, 0, other.stderr.toString());
  assert.ok(old.proc.alive);
  await session.prompt("after account switch");
  const next = env.prompts().at(-1);
  assert.notEqual(next.pid, pid);
  assert.equal(next.params.sessionId, params.sessionId);
  assert.equal(old.proc.alive, false);
  assert.ok(rt.catalog.authGeneration);
  assert.match(lastText(session), /after account switch$/);
});

test("catalog probes release their private process and workspace, even on failure", async () => {
  await createSession(env, { model: "gemini-4-neon" });
  const rt = runtime();
  const before = env.frames().length;
  await rt.refreshCatalog();
  process.env.FAKE_AUTH = "0";
  try {
    await assert.rejects(rt.refreshCatalog());
  } finally { delete process.env.FAKE_AUTH; }
  const frames = env.frames().slice(before);
  const spawns = frames.filter((f) => f.argv);
  assert.equal(new Set(spawns.map((f) => f.cwd)).size, 2);
  for (const { cwd } of spawns) {
    assert.notEqual(cwd, os.homedir());
    assert.equal(path.dirname(cwd), os.tmpdir());
    assert.equal(fs.existsSync(cwd), false);
  }
  assert.deepEqual(frames.find((f) => f.method === "session/new").params, { cwd: spawns[0].cwd, mcpServers: [] });
  assert.equal(rt.procs.size, 0);
});
