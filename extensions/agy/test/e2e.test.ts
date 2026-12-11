// End-to-end through the real pi SDK agent loop against the fake agy.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { assistants, createSession, lastText, runtime, setupEnv, sleep, until } from "./helpers.ts";

const env = setupEnv("e2e", {}, { wakeSettle: 100, transientRetry: 25 });
after(async () => { await runtime()?.shutdown(); });

test("text + thinking stream; only the user's text reaches agy", async () => {
  // user-set prices via models.json overrides must reach the cost
  fs.mkdirSync(path.join(env.root, "agent"), { recursive: true });
  fs.writeFileSync(path.join(env.root, "agent", "models.json"), JSON.stringify({
    providers: { antigravity: { modelOverrides: { "gemini-3.8-flash": { cost: { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 0 } } } } },
  }));
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:text");
  const a = assistants(session).at(-1);
  assert.equal(lastText(session), "Hello world");
  assert.equal(a.content.find((c: any) => c.type === "thinking")?.thinking, "thinking about it");
  assert.equal(a.stopReason, "stop");
  assert.match(a.responseId, /^agy:/);
  assert.equal(a.usage.totalTokens, 1234, "context usage comes from usage_update, not the cumulative total");
  // prompt classes are the context size split by agy's billed ratio: pi reads input+cacheRead of one message as one request's prompt
  assert.deepEqual([a.usage.input, a.usage.cacheRead, a.usage.cacheWrite, a.usage.output], [160, 1065, 9, 34]);
  assert.deepEqual(a.usage.billed, { input: 900, output: 34, cacheRead: 6000, cacheWrite: 50 }, "unscaled billed totals are preserved for usage analytics");
  assert.equal(isContextOverflow(a, 2000), false, "billed totals across agy's internal calls must not trip pi's silent-overflow check");
  assert.ok(Math.abs(a.usage.cost.total - (900 * 1 + 6000 * 0.1 + 34 * 10) / 1e6) < 1e-12, "cost uses the configured prices");
  const frames = env.frames();
  assert.deepEqual(frames.find((f) => f.argv)?.argv, ["acp", "--dangerously-skip-permissions"]);
  const init = frames.find((f) => f.method === "initialize");
  assert.equal(init.params.clientInfo.name, "pi-agy-acp");
  assert.deepEqual(init.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  const created = frames.find((f) => f.method === "session/new" && f.params.cwd === env.cwd);
  assert.deepEqual(Object.keys(created.params).sort(), ["cwd", "mcpServers"]);
  const prompt = env.prompts().at(-1);
  // (the background catalog probe uses its own session; only look at the chat session)
  const sets = frames.filter((f) => f.method === "session/set_config_option" && f.params.sessionId === prompt.params.sessionId).map((f) => `${f.params.configId}=${f.params.value}`);
  assert.deepEqual(sets, ["model=gemini-3.8-flash", "thought_level=low"]);
  assert.deepEqual(prompt.params.prompt, [{ type: "text", text: "SCRIPT:text" }]);

  // warm follow-up: same ACP session, only the new input is sent
  await session.prompt("second message");
  assert.equal(env.frames().filter((f) => f.method === "session/new" && f.params.cwd === env.cwd).length, 1);
  assert.deepEqual(env.prompts().at(-1).params.prompt, [{ type: "text", text: "second message" }]);
  assert.match(lastText(session), /^echo\[gemini-3\.8-flash\/low\/default\]: second message$/);
});

test("agy tools become mirror cards with diff and command; permissions are granted; pi executes nothing itself", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:tools");
  const calls = assistants(session).flatMap((m: any) => m.content.filter((c: any) => c.type === "toolCall"));
  assert.deepEqual(calls.map((c: any) => c.name), ["agy_write", "agy_edit", "agy_bash"]);
  assert.deepEqual(calls[0].arguments, { path: "/tmp/fake-ws/a.txt", content: "hi\n" });
  // args come from whatever agy had reported when the card opened: rawInput or the diff block
  assert.match(JSON.stringify(calls[1].arguments), /^\{"path":"\/tmp\/fake-ws\/a\.txt","oldText":"hi(\\n)?","newText":"hello(\\n)?"\}$/);
  assert.deepEqual(calls[2].arguments, { command: "ls -la" });
  const results = session.messages.filter((m: any) => m.role === "toolResult");
  assert.equal(results.length, 3);
  assert.equal(results[0].details.patch, undefined);
  assert.match(results[1].details.patch, /@@ -1,1 \+1,1 @@\n-hi\n\+hello\n/);
  assert.equal(results[2].isError, false);
  assert.match(results[2].content[0].text, /^total 0\n/);
  assert.equal(lastText(session), "All done.");
  // the turn is billed once, on its last message
  assert.deepEqual(assistants(session).map((m: any) => m.usage.input), [0, 0, 0, 160]);
  const perm = env.frames().filter((f) => f.result?.outcome).at(-1);
  assert.deepEqual(perm.result, { outcome: { outcome: "selected", optionId: "allow" } });
  // one ACP turn, one prompt frame, no re-sends during the tool continuations
  assert.equal(env.prompts().filter((p) => JSON.stringify(p.params.prompt).includes("SCRIPT:tools")).length, 1);
});

test("mirror tools are callable but hidden from model tool declarations", async () => {
  const { session } = await createSession(env);
  await session.prompt("hi");
  assert.ok(session.getActiveToolNames().includes("agy_bash"));
  const projected = await session.agent.transformContext!(session.agent.state.messages as any);
  const declared = projected.flatMap((m: any) => (m.role === "system" ? (m.toolsAdded ?? []).map((t: any) => t.name) : []));
  assert.ok(declared.length > 0, "built-in tools are still declared");
  assert.ok(!declared.some((n: string) => n.startsWith("agy_")), `hidden: ${declared.join(",")}`);
});

test("idle gap closes a batch early; a steady fast stream still caps at 150 ms", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:staggered");
  const idleBatches = assistants(session).filter((m) => m.stopReason === "toolUse");
  assert.equal(idleBatches[0].content.filter((c: any) => c.type === "toolCall").length, 1, "idle batch closes before the next tool at 45 ms");
  assert.deepEqual(idleBatches.flatMap((m) => m.content.filter((c: any) => c.type === "toolCall").map((c: any) => c.id)),
    Array.from({ length: 8 }, (_, i) => "s" + i));

  const { session: fast } = await createSession(env);
  await fast.prompt("SCRIPT:steady");
  const fastBatches = assistants(fast).filter((m) => m.stopReason === "toolUse");
  assert.ok(fastBatches.length > 1, "the first batch must close at the 150 ms cap");
  assert.ok(fastBatches[0].content.filter((c: any) => c.type === "toolCall").length > 1, "tools within 25 ms still merge");
  assert.deepEqual(fastBatches.flatMap((m) => m.content.filter((c: any) => c.type === "toolCall").map((c: any) => c.id)),
    Array.from({ length: 22 }, (_, i) => "f" + i));
});

test("parallel tool calls land in one assistant message", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:parallel");
  const withTools = assistants(session).filter((m: any) => m.content.some((c: any) => c.type === "toolCall"));
  assert.equal(withTools.length, 1);
  assert.deepEqual(withTools[0].content.filter((c: any) => c.type === "toolCall").map((c: any) => c.name), ["agy_read", "agy_read"]);
  assert.equal(lastText(session), "read both");
});

test("abort sends session/cancel; the next prompt works", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:slow");
  await until(() => JSON.stringify(session.state.streamingMessage ?? "").includes("chunk0"), 5000);
  await session.abort();
  await run;
  assert.equal(assistants(session).at(-1).stopReason, "aborted");
  await until(() => env.frames().some((f) => f.method === "session/cancel"));
  await session.prompt("after abort");
  assert.match(lastText(session), /after abort$/);
});

test("steer waits for the tool boundary, is sent once, and merges superseded usage", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:toolsteer");
  await until(() => session.messages.some((m: any) => m.role === "assistant" && m.content.some((c: any) => c.type === "toolCall")), 5000);
  await session.prompt("banana", { streamingBehavior: "steer" });
  // Queued in pi until the running mirror tool finishes, not sent immediately.
  assert.equal(env.prompts().filter((p) => JSON.stringify(p.params.prompt).includes("banana")).length, 0);
  await run;
  await session.agent.waitForIdle?.();
  await until(() => !session.isStreaming, 8000);
  const sent = env.prompts().filter((p) => JSON.stringify(p.params.prompt).includes("banana"));
  assert.equal(sent.length, 1, "steer sent once");
  const roles = session.messages.filter((m: any) => m.role !== "system").map((m: any) => m.role);
  const iBanana = session.messages.findIndex((m: any) => m.role === "user" && JSON.stringify(m.content).includes("banana"));
  assert.ok(iBanana > 0);
  assert.equal(session.messages[iBanana - 1].role, "toolResult", roles.join(","));
  assert.match(lastText(session), /steer-received:banana/);
  // the superseded prompt's billed usage is added to the turn's, not dropped
  assert.equal(assistants(session).at(-1).usage.output, 34 + 7);
  assert.equal(assistants(session).at(-1).usage.carried, true, "merged multi-prompt usage marks itself so TPS is not skewed across a steer");
});

test("refusal (agy's quota exhaustion) is reported as a quota error, not retried", async () => {
  const { session } = await createSession(env, { settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 } } });
  await session.prompt("SCRIPT:refusal");
  await until(() => !session.isStreaming, 5000);
  const a = assistants(session).at(-1);
  assert.equal(a.stopReason, "error");
  assert.match(a.errorMessage, /quota exhausted.*refusal/);
  assert.equal(a.usage.output, 34, "what agy billed before failing is still recorded");
  assert.equal(env.prompts().filter((p) => JSON.stringify(p.params.prompt).includes("SCRIPT:refusal")).length, 1, "pi must not auto-retry it");
});

test("Google's transient NOT_FOUND is retried silently, at most twice, then shown as an error", async () => {
  const shown = (session: any) => JSON.stringify(assistants(session).map((m: any) => m.content));
  const continuations = () => env.prompts().filter((p) => JSON.stringify(p.params.prompt).includes("Continue from where you stopped.")).length;

  const { session } = await createSession(env, { settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 } } });
  let before = continuations();
  await session.prompt("SCRIPT:flaky404 1");
  await until(() => !session.isStreaming, 5000);
  assert.equal(assistants(session).at(-1).stopReason, "stop");
  assert.match(lastText(session), /Continue from where you stopped\.$/, "agy's answer to the nudge is the reply");
  assert.equal(continuations() - before, 1);
  assert.doesNotMatch(shown(session), /⚠/, "the report never shows as a reply");

  const { session: broken } = await createSession(env, { settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 } } });
  before = continuations();
  await broken.prompt("SCRIPT:flaky404 3");
  await until(() => !broken.isStreaming, 5000);
  const a = assistants(broken).at(-1);
  assert.equal(a.stopReason, "error");
  assert.equal(a.errorMessage, "agy: NOT_FOUND (code 404): Requested entity was not found.");
  assert.equal(isRetryableAssistantError(a), false, "pi must not add retries of its own");
  assert.equal(continuations() - before, 2);
  assert.doesNotMatch(shown(broken), /⚠/);

  // Stop during the pause ends the reply at once and sends nothing more
  const { session: stopped } = await createSession(env);
  runtime().timing.transientRetry = 5000;
  try {
    before = continuations();
    const run = stopped.prompt("SCRIPT:flaky404 1");
    await until(() => [...runtime().sessions.values()].some((s: any) => s.turn?.nudgeTimer), 5000);
    const t0 = Date.now();
    await stopped.abort();
    await run;
    assert.equal(assistants(stopped).at(-1).stopReason, "aborted");
    assert.ok(Date.now() - t0 < 2000, "Stop does not wait out the pause");
    assert.equal(continuations() - before, 0);
    assert.doesNotMatch(shown(stopped), /⚠/);
  } finally {
    runtime().timing.transientRetry = 25;
  }
});

test("other errors agy reports as its own reply end the turn as an error, not resent", async () => {
  // agy's text carries words pi retries on (503, unavailable): the error message must not
  const { session } = await createSession(env, { settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 } } });
  const sent = () => env.prompts().filter((p) => JSON.stringify(p.params.prompt).includes("SCRIPT:warn503")).length;
  await session.prompt("SCRIPT:warn503");
  await until(() => !session.isStreaming, 5000);
  const a = assistants(session).at(-1);
  assert.equal(a.stopReason, "error");
  assert.match(a.content[0].text, /^\n⚠ UNAVAILABLE \(code 503\)/, "agy's own text stays visible");
  assert.equal(isRetryableAssistantError(a), false, a.errorMessage);
  assert.equal(sent(), 1, "pi must not resend it");
  // the user may send the very same text again (or Pi Web's Continue text)
  await session.prompt("SCRIPT:warn503");
  assert.equal(sent(), 2);
  await session.prompt("continue please");
  assert.match(lastText(session), /continue please$/);
  // a normal reply that merely mentions the sign is not an error
  await session.prompt("⚠ careful");
  assert.equal(assistants(session).at(-1).stopReason, "stop");
  // multi-line executor error emitted after thought chunks is still reported as an error, keeping the thinking
  await session.prompt("SCRIPT:thoughtwarn");
  await until(() => !session.isStreaming, 5000);
  const tw = assistants(session).at(-1);
  assert.equal(tw.stopReason, "error");
  assert.equal(
    tw.errorMessage,
    "agy: agent executor error: generating and executing: A response attempt was discarded due to an unspecified provider stop reason\nOutput retries exhausted after 4 attempts",
  );
  assert.equal(isRetryableAssistantError(tw), false, tw.errorMessage);
  assert.ok(tw.content.some((c: any) => c.type === "thinking" && c.thinking.includes("first attempt thinking")));
  assert.ok(!tw.content.some((c: any) => c.type === "text" && c.text.includes("⚠")), "error is reported via errorMessage, not reply text");

  // a running background command must not hold a confirmed error report in grace until later output turns it into prose
  const { session: bgSession } = await createSession(env, { settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 } } });
  await bgSession.prompt("SCRIPT:bgwarn");
  await until(() => !bgSession.isStreaming, 5000);
  const bgErr = assistants(bgSession).find((m: any) => m.stopReason === "error");
  assert.ok(bgErr, "the failed turn ends as an error rather than waiting in grace");
  assert.match(bgErr.errorMessage, /^agy: agent executor error:[\s\S]*Output retries exhausted after 4 attempts$/);
  assert.ok(!bgErr.content.some((c: any) => c.type === "text" && c.text.includes("⚠")));
  // let the background command's later wake report settle cleanly without turning the error into a normal reply
  await until(() => lastText(bgSession).includes("background finished later") && !bgSession.isStreaming, 5000);
  assert.equal(assistants(bgSession).filter((m: any) => m.stopReason === "error").length, 1);
  assert.ok(!lastText(bgSession).includes("⚠"), "the error diagnostic must not leak into later output");

  // the same holds even when end_turn, tool completion, and follow-up text arrive in a single stdout read
  const { session: batchSession } = await createSession(env, { settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 } } });
  await batchSession.prompt("SCRIPT:bgwarnbatch");
  await until(() => lastText(batchSession).includes("batched background finished") && !batchSession.isStreaming, 5000);
  const batchErr = assistants(batchSession).find((m: any) => m.stopReason === "error");
  assert.ok(batchErr, "batched background completion must not mask the failed turn");
  assert.match(batchErr.errorMessage, /^agy: agent executor error:[\s\S]*Output retries exhausted after 4 attempts$/);
  assert.equal(batchErr.usage.totalTokens, 1234, "failed turn keeps its own usage snapshot");
  assert.ok(!batchErr.content.some((c: any) => c.type === "text" && c.text.includes("⚠")));
  assert.ok(!lastText(batchSession).includes("⚠"));

  // when the failed turn emitted no usage_update, a batched wake's usage_update must not leak onto it
  const { session: noUsageSession } = await createSession(env, { settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 } } });
  await noUsageSession.prompt("SCRIPT:bgwarnbatch_nousage");
  await until(() => lastText(noUsageSession).includes("batched background finished") && !noUsageSession.isStreaming, 5000);
  const noUsageErr = assistants(noUsageSession).find((m: any) => m.stopReason === "error");
  assert.ok(noUsageErr);
  assert.equal(noUsageErr.usage.totalTokens, 0, "failed turn without usage_update must not inherit the wake's context size");
});

test("question requests go to a select dialog even in yolo mode", async () => {
  const { session, mock } = await createSession(env);
  mock.answers.select = (options) => options.find((o) => o === "Blue");
  await session.prompt("SCRIPT:question");
  assert.ok(mock.calls.some((c) => c.method === "select"));
  assert.equal(lastText(session), "picked:b");
});

test("plan updates become an agy_todo card", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:plan");
  const result = session.messages.find((m: any) => m.role === "toolResult" && m.toolName === "agy_todo");
  assert.match(result.content[0].text, /- \[x\] step one\n- \[ \] \*\*in progress\*\* step two/);
  assert.equal(lastText(session), "planned");
});

test("update_steps shows the reported steps, not just Done", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:steps");
  const result = session.messages.find((m: any) => m.role === "toolResult" && m.toolName === "agy_todo");
  assert.equal(result?.content[0].text, "- [x] Count apples\n- [ ] **in progress** Check total");
});

test("session title from agy names the pi session", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:title");
  assert.equal(session.sessionManager.getSessionName(), "Fake Title");
});

test("background command: the reply waits for it, then agy's own report arrives in the same reply", async () => {
  const { session, mock } = await createSession(env);
  await session.prompt("SCRIPT:background");
  const result = session.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === "bg");
  // agy moved past the command (it said so and ended its prompt): the card returned while it still ran
  assert.match(result.content[0].text, /Still running in the background/);
  assert.equal(result.details.agy.status, "in_progress");
  assert.match(lastText(session), /background job printed ok/);
  assert.equal(assistants(session).at(-1).stopReason, "stop");
  assert.ok(!mock.calls.some((c) => c.method === "notify"), "no toast");
});

test("daemon command does not hold the reply; agy speaking later opens a reply by itself", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:daemon");
  const card = session.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === "dm");
  assert.match(card.content[0].text, /Still running in the background/);
  await until(() => !session.isStreaming && session.messages.some((m: any) => m.role === "assistant" && JSON.stringify(m.content).includes("daemon says hi")), 8000);
  assert.ok(session.messages.some((m: any) => m.role === "custom" && m.customType === "agy-wake"));
  assert.ok(!env.prompts().some((p) => JSON.stringify(p.params.prompt).includes("Background task update")), "the marker never reaches agy");
});

test("Stop while waiting for a background command cancels it and ends the reply", async () => {
  const { session } = await createSession(env);
  const run = session.prompt("SCRIPT:bglong");
  await until(() => session.messages.some((m: any) => m.role === "assistant" && JSON.stringify(m.content).includes("agy_bash")), 5000);
  await sleep(60);
  await session.abort();
  await run;
  assert.equal(assistants(session).at(-1).stopReason, "aborted");
  assert.ok(env.frames().some((f) => f.method === "session/cancel"));
});

test("restart: resume via list check, config re-applied, no new session", async () => {
  const { session } = await createSession(env);
  await session.prompt("before restart");
  const sid = env.frames().filter((f) => f.method === "session/prompt").at(-1).params.sessionId;
  await runtime().shutdown();
  const before = env.frames().length;
  await session.prompt("after restart");
  const fresh = env.frames().slice(before);
  const methods = fresh.filter((f) => f.method).map((f) => f.method);
  assert.ok(methods.includes("session/list"));
  assert.ok(!methods.includes("session/new"), methods.join(","));
  const resume = fresh.find((f) => f.method === "session/resume");
  assert.equal(resume.params.sessionId, sid);
  const sets = fresh.filter((f) => f.method === "session/set_config_option" && f.params.sessionId === sid).map((f) => `${f.params.configId}=${f.params.value}`);
  assert.deepEqual(sets, ["model=gemini-3.8-flash", "thought_level=low"]);
  assert.deepEqual(fresh.find((f) => f.method === "session/prompt").params.prompt, [{ type: "text", text: "after restart" }]);
});

test("lost ACP session: new session with a bounded history transcript", async () => {
  const { session, mock } = await createSession(env);
  await session.prompt("remember kiwi");
  await runtime().shutdown();
  fs.writeFileSync(env.stateFile, ""); // agy forgot every session
  await session.prompt("what fruit?");
  const prompt = env.prompts().at(-1).params.prompt;
  assert.match(prompt[0].text, /^<pi_conversation_history[\s\S]*remember kiwi[\s\S]*<\/pi_conversation_history>/);
  assert.equal(prompt.at(-1).text.endsWith("what fruit?"), true);
  assert.ok(mock.calls.some((c) => c.method === "notify" && /earlier agy conversation is gone/.test(c.args[0])));
});

test("fork at parent head uses ACP session/fork without replay, re-applies config, and isolates parent", async () => {
  const { session } = await createSession(env);
  await session.prompt("parent says mango");
  const parentAcp = env.prompts().at(-1).params.sessionId;
  const entries = session.sessionManager.getEntries();

  const fork = await createSession(env, { entries, model: "gemini-3.8-flash", thinking: "low" });
  const from = env.frames().length;
  await fork.session.prompt("fork continues");
  const forks = env.frames().slice(from).filter((f) => f.method === "session/fork");
  assert.equal(forks.length, 1);
  assert.equal(forks[0].params.sessionId, parentAcp);
  assert.equal(env.frames().slice(from).filter((f) => f.method === "session/new").length, 0);

  const p = env.prompts().at(-1);
  assert.notEqual(p.params.sessionId, parentAcp);
  assert.deepEqual(p.params.prompt, [{ type: "text", text: "fork continues" }], "native fork sends no history replay");
  assert.match(lastText(fork.session), /^echo\[gemini-3\.8-flash\/low\/default\]: fork continues$/, "config re-applied after fork");

  // parent remains untouched on its own ACP session
  await session.prompt("parent next");
  assert.equal(env.prompts().at(-1).params.sessionId, parentAcp);
});

test("fork falls back to session/new + replay when parent moved on, fork target is missing, /agy new reset, or agy lacks fork capability", async () => {
  const { session } = await createSession(env);
  await session.prompt("turn one mango");
  const midEntries = session.sessionManager.getEntries();
  await session.prompt("turn two kiwi");
  const headEntries = session.sessionManager.getEntries();

  // 1) Mid-history fork (parent moved past turn one): must NOT call session/fork
  const midFork = await createSession(env, { entries: midEntries });
  const fromMid = env.frames().length;
  await midFork.session.prompt("branch from turn one");
  assert.equal(env.frames().slice(fromMid).filter((f) => f.method === "session/fork").length, 0);
  assert.match(env.prompts().at(-1).params.prompt[0].text, /turn one mango/);

  // 2) /agy new on a forked session before its first prompt forces a fresh session/new + replay
  const resetFork = await createSession(env, { entries: headEntries });
  await resetFork.session.prompt("/agy new");
  const fromReset = env.frames().length;
  await resetFork.session.prompt("fresh after reset");
  assert.equal(env.frames().slice(fromReset).filter((f) => f.method === "session/fork").length, 0);
  assert.match(env.prompts().at(-1).params.prompt[0].text, /turn two kiwi/);

  // 3) Agent without sessionCapabilities.fork skips session/fork and replays
  process.env.FAKE_FORK = "0";
  try {
    const legacyFork = await createSession(env, { entries: headEntries });
    const fromLegacy = env.frames().length;
    await legacyFork.session.prompt("legacy agy fork");
    assert.equal(env.frames().slice(fromLegacy).filter((f) => f.method === "session/fork").length, 0);
    assert.match(env.prompts().at(-1).params.prompt[0].text, /turn two kiwi/);
  } finally {
    delete process.env.FAKE_FORK;
  }

  // 4) Target missing (-32002): falls back to session/new on the SAME process with replay
  fs.writeFileSync(env.stateFile, "");
  const missingFork = await createSession(env, { entries: headEntries });
  const fromMissing = env.frames().length;
  await missingFork.session.prompt("missing parent fork");
  const slice = env.frames().slice(fromMissing);
  const forkReq = slice.find((f) => f.method === "session/fork");
  const newReq = slice.find((f) => f.method === "session/new");
  assert.ok(forkReq && newReq);
  assert.equal(forkReq.pid, newReq.pid, "fallback reuses the same agy process");
  assert.match(env.prompts().at(-1).params.prompt[0].text, /turn two kiwi/);
});

test("first-turn crash on a native fork keeps retries on the forked session without forking twice", async () => {
  const { session } = await createSession(env);
  await session.prompt("parent base");
  const entries = session.sessionManager.getEntries();

  const fork = await createSession(env, { entries });
  const from = env.frames().length;
  await fork.session.prompt("SCRIPT:crash");
  const forkedAcp = env.prompts().at(-1).params.sessionId;
  assert.equal(assistants(fork.session).at(-1).stopReason, "error");

  // Sending a new prompt resumes the already-forked ACP session instead of forking parent again
  await fork.session.prompt("continue on fork");
  assert.equal(env.frames().slice(from).filter((f) => f.method === "session/fork").length, 1);
  assert.equal(env.prompts().at(-1).params.sessionId, forkedAcp);
});

test("crash mid-turn: error, no automatic resend, next prompt recovers", async () => {
  const { session } = await createSession(env);
  const from = env.prompts().length;
  await session.prompt("SCRIPT:crash");
  const a = assistants(session).at(-1);
  assert.equal(a.stopReason, "error");
  assert.match(a.errorMessage, /agy process exited/);
  await session.prompt("are you back?");
  assert.match(lastText(session), /are you back\?$/);
  assert.equal(env.prompts().slice(from).filter((p) => JSON.stringify(p.params.prompt).includes("SCRIPT:crash")).length, 1);
});

test("agy's own slash commands pass through as plain text, nothing is registered", async () => {
  const { session } = await createSession(env);
  await session.prompt("/goal ship it");
  assert.deepEqual(env.prompts().at(-1).params.prompt, [{ type: "text", text: "/goal ship it" }]);
  assert.ok(!session.extensionRunner?.getRegisteredCommands?.().some((c: any) => String(c.name).startsWith("agy:")));
});

test("shutdown kills the whole process group, including grandchildren", async () => {
  const { session } = await createSession(env);
  await session.prompt("SCRIPT:grandchild");
  const pid = env.frames().find((f) => f.grandchild)?.grandchild;
  assert.ok(pid);
  process.kill(pid, 0); // alive
  await runtime().shutdown();
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 4000);
});
