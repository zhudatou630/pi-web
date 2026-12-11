// Regression tests for the review findings (concurrency, steer order, retry, crash, close).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { assistants, createSession, lastText, runtime, setupEnv, sleep, until } from "./helpers.ts";

const SETTLE = 100;
const env = setupEnv("review", {}, { wakeSettle: SETTLE, cancelWait: 1500 });
after(async () => { await runtime()?.shutdown(); });

const promptsWith = (s: string) => env.prompts().filter((p) => JSON.stringify(p.params.prompt).includes(s));

test("two pi sessions with colliding agy tool ids each get their own results", async () => {
  const a = await createSession(env);
  const b = await createSession(env);
  await Promise.all([a.session.prompt("SCRIPT:parallel"), b.session.prompt("SCRIPT:parallel")]);
  for (const { session } of [a, b]) {
    const results = session.messages.filter((m: any) => m.role === "toolResult");
    assert.deepEqual(results.map((r: any) => [r.toolCallId, r.content[0].text]).sort(), [["p1", "X"], ["p2", "Y"]]);
    assert.equal(lastText(session), "read both");
  }
});

test("pi's automatic retry does not resend a prompt agy already received", async () => {
  const { session } = await createSession(env, { settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 } } });
  const image = { type: "image", mimeType: "image/png", data: fs.readFileSync(new URL("../docs/research/probe/red.b64", import.meta.url), "utf8").trim() };
  await session.prompt("SCRIPT:fail429", { images: [image] });
  await until(() => !session.isStreaming, 5000);
  const sent = promptsWith("SCRIPT:fail429");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].params.prompt.find((b: any) => b.type === "image"), image);
  assert.match(assistants(session).at(-1).errorMessage, /not resending automatically/);
});

test("steer during a streaming tool-less reply keeps the reply intact and lands after it ends", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:slow");
  await until(() => JSON.stringify(session.state.streamingMessage ?? "").includes("chunk0"), 5000);
  await session.prompt("kiwi", { streamingBehavior: "steer" });
  await sleep(50);
  assert.equal(promptsWith("kiwi").length, 0, "steer waits in pi's queue instead of interrupting mid-stream");
  await run;
  await until(() => !session.isStreaming, 8000);
  const conv = session.messages.filter((m: any) => m.role === "user" || m.role === "assistant");
  const iSteer = conv.findIndex((m: any) => m.role === "user" && JSON.stringify(m.content).includes("kiwi"));
  const before = JSON.stringify(conv[iSteer - 1]?.content ?? "");
  const answer = conv.findIndex((m: any) => m.role === "assistant" && JSON.stringify(m.content).includes("kiwi"));
  assert.ok(iSteer > 0 && answer > iSteer, conv.map((m: any) => m.role + ":" + JSON.stringify(m.content).slice(0, 40)).join(" | "));
  assert.match(before, /chunk0.*chunk29/, "streaming reply finished intact before the steer landed");
  assert.equal(promptsWith("kiwi").length, 1);
});

test("steer while a mirror tool is running waits for the tool boundary and is sent once", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:toolsteer");
  await until(() => session.messages.some((m: any) => m.role === "assistant" && m.content.some((c: any) => c.type === "toolCall")), 5000);
  await session.prompt("mango", { streamingBehavior: "steer" });
  assert.equal(promptsWith("mango").length, 0, "not sent while the mirror tool is still running");
  await run;
  await until(() => !session.isStreaming, 8000);
  assert.equal(promptsWith("mango").length, 1);
  assert.match(lastText(session), /steer-received:mango/);
});

test("a failed tool-boundary steer is not resent automatically on retry", async () => {
  const { session } = await createSession(env, { settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 } } });
  const run = session.prompt("SCRIPT:toolsteer429");
  await until(() => session.messages.some((m: any) => m.role === "assistant" && m.content.some((c: any) => c.type === "toolCall")), 5000);
  await session.prompt("retry-once-steer", { streamingBehavior: "steer" });
  await run;
  await until(() => !session.isStreaming, 8000);
  assert.equal(promptsWith("retry-once-steer").length, 1, "steered prompt must not be auto-resent after a retryable error");
  assert.match(assistants(session).at(-1).errorMessage, /not resending automatically/);
});

test("draining an ended turn ahead of a queued steer preserves late mirror tool calls", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:twofasttools");
  await until(() => session.messages.some((m: any) => m.role === "assistant" && m.content.some((c: any) => c.type === "toolCall")), 5000);
  await session.prompt("after-fast-tools", { streamingBehavior: "steer" });
  await run;
  await until(() => !session.isStreaming, 8000);
  const callIds = assistants(session).flatMap((m: any) => m.content.filter((c: any) => c.type === "toolCall").map((c: any) => c.id));
  assert.ok(callIds.includes("tf1") && callIds.includes("tf2"), `expected both mirror tools, got: ${callIds.join(",")}`);
  assert.equal(promptsWith("after-fast-tools").length, 1);
  assert.match(lastText(session), /after-fast-tools/);
});

test("queued steers (plain text and multi-skill) wait for pi delivery so queue recall stays intact", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:longtool 8");
  await until(() => session.messages.some((m: any) => m.role === "assistant" && m.content.some((c: any) => c.type === "toolCall")), 5000);
  const plainSteer = "queued-plain-steer";
  const multiSkillSteer = [
    '<skill name="a" location="/skills/a/SKILL.md">\nReferences are relative to /skills/a.\n\nSkill A.\n</skill>',
    '<skill name="b" location="/skills/b/SKILL.md">\nReferences are relative to /skills/b.\n\nSkill B.\n</skill>',
    "queued-multi-skill",
  ].join("\n\n");
  await session.prompt(plainSteer, { streamingBehavior: "steer" });
  await session.prompt(multiSkillSteer, { streamingBehavior: "steer" });
  await sleep(60);
  // Neither is sent early, so recalling the queue drops both before agy ever sees them.
  assert.equal(promptsWith(plainSteer).length, 0);
  assert.equal(promptsWith("queued-multi-skill").length, 0);
  const cleared = session.clearQueue();
  assert.deepEqual(cleared.steering, [plainSteer, multiSkillSteer]);
  await run;
  await until(() => !session.isStreaming, 8000);
  assert.equal(promptsWith(plainSteer).length, 0);
  assert.equal(promptsWith("queued-multi-skill").length, 0);
});

test("agy crashes during a mirror wait: the error shows, no restart without new input", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:longtool");
  await until(() => session.messages.some((m: any) => m.role === "assistant" && m.content.some((c: any) => c.type === "toolCall")), 5000);
  const id = env.prompts().at(-1).params.sessionId;
  process.kill(runtime().sessions.get(id).proc.pid, "SIGKILL");
  await run;
  const last = assistants(session).at(-1);
  assert.equal(last.stopReason, "error");
  assert.match(last.errorMessage, /agy process exited/);
  assert.ok(!runtime().sessions.has(id), "not restarted just to drain");
});

test("/agy restart during a mirror wait drains without a cold resume", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:longtool");
  await until(() => session.messages.some((m: any) => m.role === "assistant" && m.content.some((c: any) => c.type === "toolCall")));
  const id = env.prompts().at(-1).params.sessionId;
  const before = env.frames().length;
  await session.prompt("/agy restart");
  await run;
  assert.ok(!env.frames().slice(before).some((f) => f.method === "session/resume"));
  assert.ok(!runtime().sessions.has(id));
  await session.prompt("next after restart");
  assert.equal(env.prompts().at(-1).params.sessionId, id);
  assert.match(lastText(session), /next after restart$/);
});

test("/agy new while agy is working ends the turn instead of hanging", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:slow");
  await until(() => JSON.stringify(session.state.streamingMessage ?? "").includes("chunk0"), 5000);
  await session.prompt("/agy new");
  await Promise.race([run, sleep(4000).then(() => { throw new Error("hung"); })]);
  assert.notEqual(assistants(session).at(-1).stopReason, "stop");
});

test("a prompt agy never answers after Stop immediately releases its process", { timeout: 20_000 }, async () => {
  const { session } = await createSession(env);
  const rt = runtime();
  const previousCancelWait = rt.timing.cancelWait;
  rt.timing.cancelWait = 220;
  try {
    const run = session.prompt("SCRIPT:hang");
    await until(() => promptsWith("SCRIPT:hang").length === 1, 5000);
    const wedged = rt.sessions.get(promptsWith("SCRIPT:hang")[0].params.sessionId);
    await sleep(40);
    await session.abort();
    await run; // gives up after the cancel wait
    assert.equal(assistants(session).at(-1).stopReason, "aborted");
    assert.ok(!rt.sessions.has(wedged.id));
    await until(() => !wedged.proc.alive);
    await session.prompt("after hang");
    assert.match(lastText(session), /echo\[.*\]: after hang/, "the broken session is replaced and works");
  } finally {
    rt.timing.cancelWait = previousCancelWait;
  }
});

test("a background command whose final status never comes stops holding the reply after long silence", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:bgstuck");
  const rt = runtime();
  let s: any;
  await until(() => !!(s = [...rt.sessions.values()].find((x: any) => x.turn?.awaitingWake && x.tools.has("bgx"))), 5000);
  const turn = s.turn;
  assert.equal(rt.watchdog(s, turn), true, "recent activity: keep holding");
  // a wall-clock jump (host sleep, clock change) is not agy silence
  const realNow = Date.now;
  Date.now = () => realNow() + 31 * 60_000;
  try { assert.equal(rt.watchdog(s, turn), true, "wall-clock jump is not silence"); } finally { Date.now = realNow; }
  turn.lastActivity = performance.now() - 31 * 60_000;
  assert.equal(rt.watchdog(s, turn), false);
  await run;
  await until(() => !session.isStreaming, 5000);
  const result = session.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === "bgx");
  assert.match(result.content[0].text, /Still running in the background/);
  assert.equal(assistants(session).at(-1).stopReason, "stop");
  assert.equal(s.proc.busy, false);
  assert.ok(!env.frames().some((f) => f.method === "session/cancel" && f.params.sessionId === s.id), "the command is not cancelled");
});

test("a frame split across many stdout chunks arrives whole", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:bigframe");
  const text = lastText(session);
  assert.equal(text.length, 3_000_003);
  assert.ok(text.endsWith("END"));
});

test("agy max_tokens maps to pi length", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:maxtokens");
  assert.equal(assistants(session).at(-1).stopReason, "length");
});

test("after /reload (module re-evaluated, runtime kept) tool turns still work", async () => {
  const { session } = await createSession(env);
  await session.prompt("hi");
  await session.reload();
  await session.prompt("SCRIPT:parallel");
  assert.equal(lastText(session), "read both");
});

// --- background / wake (review of c054a70) ---

test("after Stop, a denied late command neither wakes the session nor holds the next reply open", { timeout: 10_000 }, async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:stoplate");
  await until(() => promptsWith("SCRIPT:stoplate").length > 0);
  const sid = promptsWith("SCRIPT:stoplate").at(-1).params.sessionId;
  await session.abort();
  await run;
  await until(() => env.frames().some((f) => f.lateOutcome), 5000);
  assert.equal(env.frames().find((f) => f.lateOutcome).lateOutcome, "deny");
  await sleep(120);
  assert.ok(!session.messages.some((m: any) => m.role === "custom" && m.customType === "agy-wake"));
  const rt = runtime();
  const s = rt.sessions.get(sid);
  assert.equal(s.toolsRunning, false, "a denied command will never report completion");
  assert.equal(s.tools.get("late").aborted, "Denied");
  const previous = rt.timing.idleShutdown;
  try {
    rt.timing.idleShutdown = 60;
    await rt.resumeSession(s.id, s.cwd);
    await until(() => !s.proc.alive);
  } finally { rt.timing.idleShutdown = previous; }
  await session.prompt("after stop");
  assert.equal(env.prompts().at(-1).params.sessionId, sid);
  assert.match(lastText(session), /after stop$/);
});

test("a daemon started during agy's own report does not hold that reply open", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:wakedaemon");
  await until(() => session.messages.some((m: any) => m.role === "custom" && m.customType === "agy-wake"), 5000);
  await until(() => !session.isStreaming && session.messages.some((m: any) => m.role === "toolResult" && m.toolCallId === "wd2"), 10000);
  const card = session.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === "wd2");
  assert.match(card.content[0].text, /Still running in the background/);
});

test("a question during agy's own report waits for the user instead of ending on silence", async () => {
  const { session, mock } = await createSession(env);
  let silenceTimerWhileAsking: unknown = "unchecked";
  mock.answers.select = (async (options: string[]) => {
    // a real wait would have to outlast the quiet fallback; check the silence timer is off instead
    const turn = [...runtime().sessions.values()].map((s: any) => s.activeTurn).find((t: any) => t?.pendingPermissions > 0);
    silenceTimerWhileAsking = turn ? turn.wakeTimer : "no waiting turn";
    return options.find((o) => o === "Blue");
  }) as any;
  await session.prompt("SCRIPT:wakequestion");
  await until(() => !session.isStreaming && session.messages.some((m: any) => m.role === "assistant" && JSON.stringify(m.content).includes("picked:b")), 10000);
  assert.equal(silenceTimerWhileAsking, undefined, "no silence timer runs while agy waits on the user");
  // the answer belongs to the same reply: the question did not end it on silence
  assert.equal(session.messages.filter((m: any) => m.role === "custom" && m.customType === "agy-wake").length, 1);
});

test("agy's own multi-step work after a background command stays one reply and keeps agy alive", async () => {
  const { session } = await createSession(env);
  const t0 = Date.now();
  await session.prompt("SCRIPT:bgsteps");
  assert.ok(Date.now() - t0 < 10_000, "agy's closing usage_update ends the reply soon, not the silence fallback");
  assert.ok(!session.messages.some((m: any) => m.role === "custom" && m.customType === "agy-wake"), "a silent step must not split the work into wake replies");
  assert.match(lastText(session), /all steps done/);
});

test("a command agy reruns on its own holds the reply until agy reports on it", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:bgrerun");
  assert.ok(!session.messages.some((m: any) => m.role === "custom" && m.customType === "agy-wake"), "the report after the rerun must not open a wake reply");
  assert.match(lastText(session), /rerun reported/);
});

test("recorded agy 1.5.14 exchange: a background command, then agy reads, writes and runs on its own, in one reply", async () => {
  const { session } = await createSession(env);
  await session.prompt(`SCRIPT:replay ${path.join(import.meta.dirname, "fixtures/agy-1.5.14-background-multistep.ndjson")}`);
  const calls = assistants(session).flatMap((m: any) => m.content.filter((c: any) => c.type === "toolCall"));
  assert.deepEqual(calls.map((c: any) => c.name), ["agy_bash", "agy_read", "agy_write", "agy_bash"]);
  const results = session.messages.filter((m: any) => m.role === "toolResult");
  assert.match(results[0].content[0].text, /Still running in the background/, "agy said 'started' while it ran: the card did not wait for it");
  assert.equal(results[2].details.patch, undefined);
  assert.equal(results[3].content[0].text, "286 report.md\n");
  assert.ok(!session.messages.some((m: any) => m.role === "custom" && m.customType === "agy-wake"), "agy's silent steps do not split the reply");
  assert.match(lastText(session), /286$/);
  assert.equal(assistants(session).at(-1).usage.totalTokens, 10631, "context size from agy's last usage_update");
});

test("a normal command whose title mentions 'schedule' still holds the reply", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:schedtitle");
  const card = session.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === "st");
  assert.equal(card.details.agy.status, "in_progress", "not mistaken for a schedule: it was still running when agy ended its prompt");
  assert.match(lastText(session), /tests pass/);
  assert.ok(!session.messages.some((m: any) => m.role === "custom" && m.customType === "agy-wake"), "the report joined the held reply");
});

test("agy's work while its command runs in the background shows at once, not when the command ends", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:bgmoveon");
  const result = (id: string) => session.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === id);
  await until(() => !!result("mvr"), 1000); // the command still runs for another 1.5 s
  assert.match(result("mv").content[0].text, /Still running in the background/);
  assert.equal(result("mvr").content[0].text, "50%");
  assert.ok(session.isStreaming, "the reply stays open while the command runs");
  await run;
  assert.match(lastText(session), /rebuild done/);
  assert.ok(!session.messages.some((m: any) => m.role === "custom" && m.customType === "agy-wake"));
});

test("a recurring schedule does not hide what each trigger does", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:cron");
  const seen = () => JSON.stringify([session.messages, session.state.streamingMessage ?? ""]).includes("progress 50%");
  await until(seen, 1200); // the prompt stays open for another 1.5 s
  const card = (id: string) => session.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === id);
  assert.match(card("cr").content[0].text, /Still running in the background/);
  assert.equal(card("crc").content[0].text, "50%");
  await run;
  assert.equal(assistants(session).at(-1).stopReason, "stop");
});

test("a user who literally types the wake text still reaches agy", async () => {
  const { session } = await createSession(env);
  await session.prompt("[agy] Background task update");
  assert.match(lastText(session), /\[agy\] Background task update$/);
});
