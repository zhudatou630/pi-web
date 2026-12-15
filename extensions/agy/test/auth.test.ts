// Not logged in → actionable error; /agy login drives the official `agy login --no-browser` flow.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { authLocked } from "../src/auth-lock.ts";
import { startLogin } from "../src/auth.ts";
import { assistants, createSession, FAKE_AGY, lastText, runtime, setupEnv, until } from "./helpers.ts";

const env = setupEnv("auth");
process.env.FAKE_AUTH = "0";
after(async () => { await runtime()?.shutdown(); });

test("unauthenticated prompt fails with login guidance and does not retry", async () => {
  const { session, mock } = await createSession(env);
  await session.prompt("hello");
  const a = assistants(session).at(-1);
  assert.equal(a.stopReason, "error");
  assert.match(a.errorMessage, /Not signed in[\s\S]*\/agy login/);
  assert.ok(mock.calls.some((c) => c.method === "notify" && c.args[1] === "error"));
  assert.equal(env.frames().filter((f) => f.method === "session/new").length, 1);
});

test("/agy login shows the URL, sends the pasted code, then works", async () => {
  const { session, mock } = await createSession(env);
  mock.answers.input = "good-code";
  await session.prompt("/agy login");
  const input = mock.calls.find((c) => c.method === "input");
  assert.match(input!.args[0], /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?client_id=fake/);
  assert.deepEqual(env.frames().filter((f) => f.argv?.[0] === "login").map((f) => f.argv), [
    ["login", "--no-browser"], ["login", "--status"],
  ]);
  assert.ok(env.frames().some((f) => f.login === "good-code"));
  assert.ok(mock.calls.some((c) => c.method === "notify" && /Signed in/.test(c.args[0])), JSON.stringify(mock.calls));
  await session.prompt("hello again");
  assert.match(lastText(session), /hello again$/);
});

test("/agy login is refused while a real agy task runs, and the task is untouched", async () => {
  process.env.FAKE_AUTH = "1";
  const { session } = await createSession(env, { model: "gemini-4-neon" });
  const rt = runtime();
  const previousCancelWait = rt.timing.cancelWait;
  rt.timing.cancelWait = 200;
  const run = session.prompt("SCRIPT:hang");
  try {
    await until(() => env.prompts().some((p) => JSON.stringify(p.params.prompt).includes("SCRIPT:hang")));
    const sid = env.prompts().find((p) => JSON.stringify(p.params.prompt).includes("SCRIPT:hang")).params.sessionId;
    await until(() => rt.isSessionBusy(sid));
    const logins = () => env.frames().filter((f) => f.argv?.[1] === "--no-browser").length;
    const before = logins();
    const other = await createSession(env, { model: "gemini-4-neon" });
    await other.session.prompt("/agy login");
    assert.ok(other.mock.calls.some((c) => c.method === "notify" && c.args[1] === "warning" && /busy/.test(c.args[0])), JSON.stringify(other.mock.calls));
    assert.ok(!other.mock.calls.some((c) => c.method === "input"));
    assert.equal(logins(), before, "no login CLI was started");
    assert.equal(rt.signingIn, false);
    assert.equal(authLocked(), false);
    const s = rt.sessions.get(sid);
    assert.ok(s?.proc.alive && rt.isSessionBusy(sid), "the running task keeps its live agy session");
    assert.ok(session.isStreaming);
  } finally {
    await session.abort();
    await run;
    rt.timing.cancelWait = previousCancelWait;
    process.env.FAKE_AUTH = "0";
  }
});

test("/agy login: a CLI that exits early closes the code dialog and releases both locks", async () => {
  const { session, mock } = await createSession(env, { model: "gemini-4-neon" });
  mock.answers.inputWaits = true;
  process.env.FAKE_LOGIN_EXIT_MS = "300";
  try {
    await session.prompt("/agy login");
  } finally {
    delete process.env.FAKE_LOGIN_EXIT_MS;
  }
  assert.ok(mock.calls.some((c) => c.method === "input"));
  assert.ok(mock.calls.some((c) => c.method === "notify" && c.args[1] === "error" && /ended before the code/.test(c.args[0])), JSON.stringify(mock.calls));
  assert.equal(runtime().signingIn, false);
  assert.equal(authLocked(), false);
});

test("cancelling browser authorization releases the lock", async () => {
  const { session, mock } = await createSession(env, { model: "gemini-4-neon" });
  await session.prompt("/agy login");
  assert.ok(mock.calls.some((c) => c.method === "notify" && /cancelled/.test(c.args[0])));
  assert.equal(runtime().signingIn, false);
});

test("startLogin: wrong code fails, unsafe input is never written, the CLI is always reaped", async () => {
  const wrong = await startLogin(FAKE_AGY, process.env);
  assert.match(wrong.url, /^https:\/\/accounts\.google\.com\//);
  await assert.rejects(wrong.finish("bad-code"), /^Error: Sign-in failed\. Check the code/);
  await wrong.closed;
  const written = () => env.frames().filter((f) => "login" in f).length;
  const before = written();
  const unsafe = await startLogin(FAKE_AGY, process.env);
  await assert.rejects(unsafe.finish("good-code\nmore"), /Invalid authorization code/);
  await unsafe.closed;
  assert.equal(written(), before);
  const cancelled = await startLogin(FAKE_AGY, process.env);
  cancelled.cancel();
  await cancelled.closed;
  await assert.rejects(cancelled.finish("good-code"), /expired/);
  // a CLI that exits before printing a link: fixed message, no output echoed
  await assert.rejects(startLogin(process.execPath, process.env), /^Error: agy gave no sign-in link\./);
});
