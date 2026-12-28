import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// rpc-manager-shutdown
const uncachedJiti = makeJiti(import.meta.url, { interopDefault: true, moduleCache: false, });
const { AgentSessionWrapper, startRpcSession } = await uncachedJiti.import("./rpc-manager.ts");
const { registerSessionLivenessProvider } = await uncachedJiti.import("./session-liveness.ts");

const nextTurn = () => new Promise(setImmediate);

function mkWrapper(t, inner, options) { const wrapper = new AgentSessionWrapper(inner, options); t.after(() => wrapper.destroy()); return wrapper; }

test("an accepted app update blocks new sessions and commands on existing sessions", async () => {
  const wrapper = new AgentSessionWrapper(mkSession(() => { assert.fail("must not dispatch a prompt during update"); }));
  globalThis.__piWebUpdating = true;
  try {
    await assert.rejects(wrapper.send({ type: "prompt", message: "hello" }), /Pi Web is updating/);
    await assert.rejects(startRpcSession("new", "", "/tmp"), /Pi Web is updating/);
  } finally {
    delete globalThis.__piWebUpdating;
    wrapper.destroy();
  }
});

function mkSession(prompt = async () => {}) {
  return {
    sessionId: "session-1", isBashRunning: false, isStreaming: false, extensionRunner: {},
    sessionManager: { getCwd: () => "/tmp", getSessionName: () => undefined, getEntries: () => [] },
    agent: { state: {}, steeringQueue: { messages: [] }, followUpQueue: { messages: [] } }, clearQueue: () => ({ steering: [], followUp: [] }),
    getContextUsage: () => null, getSteeringMessages: () => [], getFollowUpMessages: () => [], prompt, dispose() {},
  };
}

test("get_state waits for extension resources before returning the system prompt", async (t) => {
  let finishBinding;
  const inner = mkSession();
  inner.agent.state.systemPrompt = "before extensions";
  inner.bindExtensions = () => new Promise((resolve) => { finishBinding = () => { inner.agent.state.systemPrompt = "after extensions"; resolve(); }; });

  const wrapper = mkWrapper(t, inner);
  wrapper.beginExtensionBinding();

  let settled = false;
  const statePromise = wrapper.send({ type: "get_state" }).then((state) => { settled = true; return state; });
  await nextTurn();

  assert.equal(settled, false);
  finishBinding();
  const state = await statePromise;

  assert.equal(state.systemPrompt, "after extensions");
});

test("prompt commands wait for SDK preflight acceptance before acknowledging", async (t) => {
  let acceptPreflight;
  let finishPrompt;
  const inner = mkSession((_message, options) => new Promise((resolve) => {
    acceptPreflight = () => options.preflightResult("started");
    finishPrompt = resolve;
  }));
  const wrapper = mkWrapper(t, inner);
  const events = [];
  wrapper.onEvent((event) => events.push(event));

  let acknowledged = false;
  const sending = wrapper.send({ type: "prompt", message: "hello" }).then(() => { acknowledged = true; });
  await nextTurn();

  assert.equal(acknowledged, false);
  assert.equal(wrapper.isRunning(), true);

  acceptPreflight();
  await sending;

  assert.equal(acknowledged, true);
  assert.equal(wrapper.isRunning(), true);
  assert.equal(events.some((event) => event.type === "prompt_done"), false);

  finishPrompt();
  await nextTurn();

  assert.equal(wrapper.isRunning(), false);
  assert.equal(events.filter((event) => event.type === "prompt_done").length, 1);
});

test("completion notification waits for an accepted agent run to become idle", async (t) => {
  let finishPrompt;
  let sdkListener;
  const completed = [];
  const inner = mkSession((_message, options) => new Promise((resolve) => {
    inner.isStreaming = true;
    options.preflightResult("started");
    finishPrompt = () => { inner.isStreaming = false; resolve(); };
  }));
  inner.subscribe = (listener) => { sdkListener = listener; return () => {}; };

  const wrapper = mkWrapper(t, inner, { onAgentRunComplete: (sessionId) => completed.push(sessionId), });
  wrapper.start();

  await wrapper.send({ type: "prompt", message: "hello" });
  sdkListener({ type: "agent_start" });
  sdkListener({ type: "agent_end" });
  sdkListener({ type: "agent_end" });
  inner.isStreaming = false;
  sdkListener({ type: "agent_settled" });
  assert.deepEqual(completed, []);

  finishPrompt();
  await nextTurn();
  assert.deepEqual(completed, ["session-1"]);

  sdkListener({ type: "agent_settled" });
  assert.deepEqual(completed, ["session-1"]);
});

test("stopped SDK runs suppress completion and follow-ups, carry aborted, and reset for the next run", async (t) => {
  let finishPrompt;
  let sdkListener;
  let completed = 0;
  let gates = 0;
  const inner = mkSession((_message, options) => new Promise((resolve) => { options.preflightResult("started"); finishPrompt = resolve; }));
  inner.subscribe = (listener) => { sdkListener = listener; return () => {}; };
  inner.abort = () => Promise.resolve();
  const wrapper = new AgentSessionWrapper(inner, { beforeAgentRunComplete: () => { gates++; return false; }, onAgentRunComplete: () => completed++, });
  t.after(() => wrapper.destroy());
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  wrapper.start();
  // Another SDK client's stop, our Stop, and a subsequent successful run.
  for (const stop of ["sdk", "web", "none"]) {
    await wrapper.send({ type: "prompt", message: "hello" });
    sdkListener({ type: "agent_start" });
    if (stop === "web") await wrapper.send({ type: "abort" });
    sdkListener({ type: "agent_settled", aborted: stop !== "none" });
    finishPrompt();
    await nextTurn();
    assert.equal(events.at(-1).type, "prompt_done");
    assert.equal(events.at(-1).aborted, stop !== "none");
    assert.equal((await wrapper.send({ type: "get_state" })).lastRunAborted, stop !== "none");
    assert.equal(completed, stop === "none" ? 1 : 0);
    assert.equal(gates, stop === "none" ? 1 : 0);
  }
});

test("an accepted prompt that rejects mid-run is recorded as failed before its push; the next prompt starts clean", async (t) => {
  let sdkListener, settle;
  const pushed = [], done = [];
  const inner = mkSession((_message, options) => new Promise((resolve, reject) => { settle = { resolve, reject }; options.preflightResult("started"); }));
  inner.subscribe = (listener) => { sdkListener = listener; return () => {}; };
  const wrapper = mkWrapper(t, inner, { onAgentRunComplete: (_id, failed) => pushed.push(failed) });
  wrapper.start();
  wrapper.onEvent((event) => { if (event.type === "prompt_done") done.push(event.failed); });
  for (const rejects of [true, false]) {
    await wrapper.send({ type: "prompt", message: "hello" });
    sdkListener({ type: "agent_start" });
    sdkListener({ type: "agent_settled" });
    if (rejects) settle.reject(new Error("post-accept failure")); else settle.resolve();
    await nextTurn();
    assert.equal((await wrapper.send({ type: "get_state" })).lastRunFailed, rejects);
  }
  assert.deepEqual(pushed, [true, false]);
  assert.deepEqual(done, [true, false]);
});

test("a rejected submission keeps the previous outcome; an accepted extension command clears it", async (t) => {
  const inner = mkSession((_message, options) => { options.preflightResult("started"); return Promise.reject(new Error("post-accept failure")); });
  const wrapper = mkWrapper(t, inner);
  const failed = async () => (await wrapper.send({ type: "get_state" })).lastRunFailed;
  const accepted = inner.prompt, rejected = () => Promise.reject(new Error("No API key"));
  inner.prompt = rejected;
  await assert.rejects(wrapper.send({ type: "prompt", message: "hello" }), /No API key/);
  const { lastRunAborted, lastRunFailed } = await wrapper.send({ type: "get_state" });
  assert.deepEqual([lastRunAborted, lastRunFailed], [undefined, undefined], "a runtime that ran nothing has no outcome");
  inner.prompt = accepted;
  await wrapper.send({ type: "prompt", message: "hello" }); await nextTurn();
  assert.equal(await failed(), true);
  inner.prompt = rejected;
  await assert.rejects(wrapper.send({ type: "prompt", message: "hello" }), /No API key/);
  assert.equal(await failed(), true);
  inner.prompt = async (_message, options) => { options.preflightResult("handled"); };
  await wrapper.send({ type: "prompt", message: "/command" }); await nextTurn();
  assert.equal(await failed(), false);
});

test("a pre-completion gate can synchronously start follow-up work before completion is reported", async (t) => {
  let finishPrompt;
  let sdkListener;
  let deferCompletion = true;
  const completed = [];
  const inner = mkSession((_message, options) => new Promise((resolve) => {
    inner.isStreaming = true;
    options.preflightResult("started");
    finishPrompt = () => { inner.isStreaming = false; resolve(); };
  }));
  inner.subscribe = (listener) => { sdkListener = listener; return () => {}; };

  const wrapper = new AgentSessionWrapper(inner, {
    beforeAgentRunComplete: () => deferCompletion, onAgentRunComplete: (sessionId) => completed.push(sessionId),
  });
  t.after(() => wrapper.destroy());
  wrapper.start();

  await wrapper.send({ type: "prompt", message: "hello" });
  sdkListener({ type: "agent_start" });
  inner.isStreaming = false;
  sdkListener({ type: "agent_settled" });
  finishPrompt();
  await nextTurn();
  assert.deepEqual(completed, []);

  deferCompletion = false;
  sdkListener({ type: "agent_settled" });
  assert.deepEqual(completed, ["session-1"]);
});

for (const commandRun of ["none", "later", "awaited", "stopped"]) {
  test(`handled extension command completion: ${commandRun}`, async (t) => {
    const completed = [];
    const events = [];
    let emit;
    let runMode = commandRun;
    const inner = mkSession(async (_message, options) => {
      // An awaited command can settle its own run before SDK preflight accepts it.
      if (runMode === "awaited" || runMode === "stopped") run();
      options.preflightResult("handled");
    });
    inner.subscribe = (listener) => { emit = listener; return () => {}; };
    const wrapper = new AgentSessionWrapper(inner, { onAgentRunComplete: (id) => completed.push(id), });
    t.after(() => wrapper.destroy());
    wrapper.start();
    wrapper.onEvent((event) => events.push(event));
    function run() {
      inner.isStreaming = true;
      emit({ type: "agent_start" });
      emit({ type: "agent_end" });
      inner.isStreaming = false;
      emit({ type: "agent_settled", aborted: runMode === "stopped" });
    }

    await wrapper.send({ type: "prompt", message: "/command" });
    await nextTurn();
    assert.equal(events.filter((event) => event.type === "prompt_done").length, 1);
    assert.equal(events.at(-1).aborted, commandRun === "stopped");
    assert.deepEqual(completed, commandRun === "awaited" ? ["session-1"] : []);
    if (commandRun === "later") {
      run(); // pi.sendUserMessage starts after the command itself has returned.
      assert.deepEqual(completed, ["session-1"]);
    }
    emit({ type: "agent_settled", aborted: commandRun === "stopped" });
    assert.equal(completed.length, ["awaited", "later"].includes(commandRun) ? 1 : 0);

    runMode = "none";
    await wrapper.send({ type: "prompt", message: "/status" });
    await nextTurn();
    assert.equal(events.at(-1).aborted, false, "a new command does not inherit the earlier Stop");
    assert.equal(completed.length, ["awaited", "later"].includes(commandRun) ? 1 : 0);
  });
}

test("a stopped prompt completion does not reopen automatic follow-ups", async (t) => {
  let finishPrompt;
  const inner = mkSession((_message, options) => new Promise((resolve) => { finishPrompt = resolve; options.preflightResult("started"); }));
  inner.sessionId = "session-stop-completion";
  inner.abort = () => Promise.resolve();
  const wrapper = mkWrapper(t, inner);
  const events = [];
  wrapper.onEvent((event) => events.push(event));

  await wrapper.send({ type: "prompt", message: "hello" });
  await wrapper.send({ type: "abort" });
  finishPrompt();
  await nextTurn();
  assert.equal(wrapper.canStartBackgroundFollowUp(), false);
  assert.deepEqual(events.at(-1), { type: "prompt_done", aborted: true, failed: false, subagentsActive: false });
});

test("Stop pauses automatic follow-ups until the next accepted user prompt", async (t) => {
  const inner = mkSession((_message, options) => { options.preflightResult("started"); return Promise.resolve(); });
  inner.abort = () => Promise.resolve();
  inner.abortBash = () => {};
  const wrapper = mkWrapper(t, inner);

  assert.equal(wrapper.canStartBackgroundFollowUp(), true);
  await wrapper.send({ type: "abort" });
  assert.equal(wrapper.canStartBackgroundFollowUp(), false);

  wrapper.destroy();
  const replacement = new AgentSessionWrapper(inner);
  t.after(() => replacement.destroy());
  assert.equal(replacement.canStartBackgroundFollowUp(), false);
  await replacement.send({ type: "prompt", message: "continue" });
  assert.equal(replacement.canStartBackgroundFollowUp(), true);
  await replacement.send({ type: "abort_bash" });
  assert.equal(replacement.canStartBackgroundFollowUp(), false);
});

test("new event listeners receive per-tool elapsed starts and the latest active update", (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  let sdkListener;
  const inner = mkSession();
  inner.subscribe = (listener) => { sdkListener = listener; return () => {}; };

  const wrapper = mkWrapper(t, inner);
  wrapper.start();

  sdkListener({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash" });
  sdkListener({ type: "tool_execution_update", toolCallId: "tool-1", toolName: "bash", partialResult: { content: [{ type: "text", text: "one" }] } });
  const latest = { type: "tool_execution_update", toolCallId: "tool-1", toolName: "bash", partialResult: { content: [{ type: "text", text: "one\ntwo" }] } };
  sdkListener(latest);
  now = 6000;
  sdkListener({ type: "tool_execution_start", toolCallId: "tool-2", toolName: "read" });
  sdkListener({ type: "tool_execution_start", toolCallId: "tool-1/nested", toolName: "read", parentToolCallId: "tool-1" });
  now = 38400;

  const replayed = [];
  const unsubscribe = wrapper.onEvent((event) => replayed.push(event));
  assert.deepEqual(replayed, [
    { type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash", elapsedMs: 37400 },
    latest,
    { type: "tool_execution_start", toolCallId: "tool-2", toolName: "read", elapsedMs: 32400 },
  ]);

  unsubscribe();
  sdkListener({ type: "tool_execution_end", toolCallId: "tool-1", toolName: "bash" });
  const afterEnd = [];
  wrapper.onEvent((event) => afterEnd.push(event))();
  assert.deepEqual(afterEnd, [{ type: "tool_execution_start", toolCallId: "tool-2", toolName: "read", elapsedMs: 32400 }]);
  sdkListener({ type: "agent_end" });
  const afterRun = [];
  wrapper.onEvent((event) => afterRun.push(event))();
  assert.deepEqual(afterRun, []);
});

for (const [name, suppressCompletionNotifications] of [
  ["completion notification covers extension-injected runs without an SSE client", false],
  ["suppressed sessions do not emit completion notifications", true],
]) {
  test(name, (t) => {
    let sdkListener;
    const completed = [];
    const inner = mkSession();
    inner.subscribe = (listener) => { sdkListener = listener; return () => {}; };
    const wrapper = mkWrapper(t, inner, { onAgentRunComplete: (id) => completed.push(id), suppressCompletionNotifications });
    wrapper.start();
    inner.isStreaming = true;
    sdkListener({ type: "agent_start" });
    if (!suppressCompletionNotifications) {
      sdkListener({ type: "agent_end" });
      assert.deepEqual(completed, []);
    }
    inner.isStreaming = false;
    sdkListener({ type: "agent_settled" });
    assert.deepEqual(completed, suppressCompletionNotifications ? [] : ["session-1"]);
  });
}

test("active routine run skips generic completion push across prompt_done and late subagent settle", async (t) => {
  let sdkListener;
  const completed = [];
  let finishRun;
  const inner = mkSession(() => new Promise((resolve) => { finishRun = resolve; }));
  inner.subscribe = (listener) => { sdkListener = listener; return () => {}; };
  inner.sessionManager.appendCustomEntry = () => "entry-1";
  inner.sessionManager.getBranch = () => [{ id: "entry-1", type: "custom" }, { id: "entry-2", type: "message", message: { role: "user" } }];
  const wrapper = mkWrapper(t, inner, { onAgentRunComplete: (id) => completed.push(id) });
  wrapper.start();

  // 1. Prompt command path: finishPrompt() runs before prompt_done while the routine marker is still set.
  wrapper.markRoutineRun({ routineId: "r1", runId: "run-1", mode: "new_session", name: "Digest" });
  const doneEvents = [];
  wrapper.onEvent((event) => {
    if (event.type === "prompt_done") {
      doneEvents.push(completed.length);
      wrapper.endRoutineRun();
    }
  });
  const sendPromise = wrapper.send({ type: "prompt", message: "run" });
  await nextTurn();
  inner.isStreaming = true;
  sdkListener({ type: "agent_start" });
  inner.isStreaming = false;
  finishRun();
  await sendPromise;
  await nextTurn();
  assert.deepEqual(doneEvents, [0]);
  assert.deepEqual(completed, []);

  // 2. Late settlement after endRoutineRun (e.g. a background subagent finishing later) does not re-emit.
  wrapper.markRoutineRun({ routineId: "r1", runId: "run-2", mode: "new_session", name: "Digest" });
  inner.isStreaming = true;
  sdkListener({ type: "agent_start" });
  wrapper.endRoutineRun();
  inner.isStreaming = false;
  sdkListener({ type: "agent_settled" });
  assert.deepEqual(completed, []);

  // 3. Normal user turn after the routine run emits completion as usual.
  inner.isStreaming = true;
  sdkListener({ type: "agent_start" });
  inner.isStreaming = false;
  sdkListener({ type: "agent_settled" });
  assert.deepEqual(completed, ["session-1"]);
});

test("prompt commands reject when SDK preflight fails", async (t) => {
  const inner = mkSession(() => { return Promise.reject(new Error("Authentication failed")); });
  const wrapper = mkWrapper(t, inner);
  const events = [];
  wrapper.onEvent((event) => events.push(event));

  await assert.rejects( wrapper.send({ type: "prompt", message: "hello" }), /Authentication failed/);

  assert.equal(wrapper.isRunning(), false);
  assert.deepEqual(events, []);
});

test("accepted prompt failures still finish through the event stream", async (t) => {
  let failPrompt;
  const inner = mkSession((_message, options) => {
    options.preflightResult("started");
    return new Promise((_resolve, reject) => { failPrompt = () => reject(new Error("post-accept failure")); });
  });
  const wrapper = mkWrapper(t, inner);
  const events = [];
  wrapper.onEvent((event) => events.push(event));

  await wrapper.send({ type: "prompt", message: "hello" });
  failPrompt();
  await nextTurn();

  assert.deepEqual(events.map((event) => event.type), ["prompt_error", "prompt_done"]);
});

test("queued prompt commands forward their streaming behavior and acknowledge acceptance", async (t) => {
  let receivedOptions;
  const inner = mkSession((_message, options) => { receivedOptions = options; options.preflightResult("started"); return Promise.resolve(); });
  const wrapper = mkWrapper(t, inner);
  const events = [];
  wrapper.onEvent((event) => events.push(event));

  await wrapper.send({ type: "prompt", message: "next", streamingBehavior: "followUp", });
  await nextTurn();

  assert.equal(receivedOptions.streamingBehavior, "followUp");
  assert.equal(receivedOptions.source, "rpc");
  assert.equal(wrapper.isRunning(), false);
  assert.deepEqual(events, []);
});

test("prompt admission waits for the preceding preflight and keeps overlapping runs counted", async (t) => {
  let callCount = 0;
  let acceptFirst;
  let finishFirst;
  const inner = mkSession((_message, options) => {
    callCount += 1;
    if (callCount === 1) {
      return new Promise((resolve) => {
        acceptFirst = () => { inner.isStreaming = true; options.preflightResult("started"); };
        finishFirst = () => { inner.isStreaming = false; resolve(); };
      });
    }

    assert.equal(inner.isStreaming, true);
    options.preflightResult("started");
    return Promise.resolve();
  });
  const wrapper = mkWrapper(t, inner);

  const first = wrapper.send({ type: "prompt", message: "first" });
  await nextTurn();
  const queued = wrapper.send({ type: "prompt", message: "queued", streamingBehavior: "followUp", });
  await nextTurn();

  assert.equal(callCount, 1);
  acceptFirst();
  await Promise.all([first, queued]);
  await nextTurn();

  assert.equal(callCount, 2);
  assert.equal((await wrapper.send({ type: "get_state" })).isPromptRunning, true);

  finishFirst();
  await nextTurn();

  assert.equal((await wrapper.send({ type: "get_state" })).isPromptRunning, false);
});

test("prompt admission continues after the preceding preflight rejects", async (t) => {
  let callCount = 0;
  let rejectFirst;
  const inner = mkSession((_message, options) => {
    callCount += 1;
    if (callCount === 1) {
      return new Promise((_resolve, reject) => { rejectFirst = () => { reject(new Error("first rejected")); }; });
    }
    options.preflightResult("started");
    return Promise.resolve();
  });
  const wrapper = mkWrapper(t, inner);

  const firstRejected = assert.rejects( wrapper.send({ type: "prompt", message: "first" }), /first rejected/);
  await nextTurn();
  const second = wrapper.send({ type: "prompt", message: "second" });
  await nextTurn();
  assert.equal(callCount, 1);

  rejectFirst();
  await Promise.all([firstRejected, second]);

  assert.equal(callCount, 2);
  assert.equal(wrapper.isRunning(), false);
});

test("a failing event listener cannot reject prompt completion", async (t) => {
  const originalConsoleError = console.error;
  t.after(() => { console.error = originalConsoleError; });
  console.error = () => {};

  const inner = mkSession((_message, options) => { options.preflightResult("started"); return Promise.resolve(); });
  const wrapper = mkWrapper(t, inner);
  const delivered = [];
  wrapper.onEvent(() => { throw new Error("listener failed"); });
  wrapper.onEvent((event) => delivered.push(event.type));

  await wrapper.send({ type: "prompt", message: "hello" });
  await nextTurn();

  assert.deepEqual(delivered, ["prompt_done"]);
  assert.equal(wrapper.isRunning(), false);
});

test("shutdown closes command admission before awaiting extension cleanup", async () => {
  let finishShutdown;
  const inner = mkSession();
  inner.extensionRunner.emit = () => new Promise((resolve) => { finishShutdown = resolve; });
  const wrapper = new AgentSessionWrapper(inner);

  const shutdown = wrapper.shutdown();
  assert.equal(wrapper.isClosing(), true);
  await assert.rejects(wrapper.send({ type: "get_state" }), /Session is closing/);

  finishShutdown();
  await shutdown;
  assert.equal(wrapper.isAlive(), false);
});

const quitEvent = { type: "session_shutdown", reason: "quit" };
for (const [name, graceful, hasHandler] of [
  ["session shutdown notifies extensions before disposing the SDK session", true, true],
  ["direct destruction disposes the SDK session before unregistering the wrapper", false, false],
  ["direct destruction emits session_shutdown before dispose when extensions are present", false, true],
]) {
  test(name, async () => {
    const calls = [];
    const extensionRunner = hasHandler ? { emit: async (event) => calls.push(event) } : {};
    const wrapper = new AgentSessionWrapper({ isBashRunning: false, extensionRunner, dispose: () => calls.push("dispose") });
    wrapper.onDestroy(() => calls.push("destroy"));
    if (graceful) await Promise.all([wrapper.shutdown(), wrapper.shutdown()]);
    else {
      wrapper.destroy();
      wrapper.destroy();
      if (hasHandler) await nextTurn();
    }
    assert.deepEqual(calls, hasHandler ? [quitEvent, "dispose", "destroy"] : ["dispose", "destroy"]);
    assert.equal(wrapper.isAlive(), false);
  });
}

for (const [name, graceful] of [
  ["session shutdown still disposes the SDK session when an extension fails", true],
  ["direct destruction still disposes when session_shutdown throws synchronously", false],
]) {
  test(name, async (t) => {
    const calls = [];
    const fail = () => { throw new Error("shutdown hook failed"); };
    const extensionRunner = { emit: graceful ? async () => { calls.push("emit"); fail(); } : fail };
    const wrapper = new AgentSessionWrapper({ isBashRunning: false, extensionRunner, dispose: () => calls.push("dispose") });
    if (graceful) {
      wrapper.onDestroy(() => calls.push("destroy"));
      await assert.rejects(wrapper.shutdown(), /shutdown hook failed/);
    } else {
      t.mock.method(console, "error", () => {});
      wrapper.destroy();
      await nextTurn();
    }
    assert.deepEqual(calls, graceful ? ["emit", "dispose", "destroy"] : ["dispose"]);
    assert.equal(wrapper.isAlive(), false);
  });
}

test("idle timer preserves extension-owned session work until it becomes inactive", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  let active = true;
  const inner = mkSession();
  inner.subscribe = () => () => {};
  inner.extensionRunner = { async emit(event) { calls.push(["emit", event]); } };
  inner.dispose = () => calls.push(["dispose"]);
  const release = registerSessionLivenessProvider({ name: "test-extension", sessionId: "session-1", isActive: () => active, });
  const wrapper = new AgentSessionWrapper(inner);
  t.after(release);
  t.after(() => wrapper.destroy());
  wrapper.start();

  t.mock.timers.tick(10 * 60 * 1000);
  await nextTurn();
  assert.equal(wrapper.isAlive(), true);
  assert.deepEqual(calls, []);

  active = false;
  t.mock.timers.tick(10 * 60 * 1000);
  await nextTurn();
  assert.equal(wrapper.isAlive(), false);
  assert.deepEqual(calls, [ ["emit", { type: "session_shutdown", reason: "quit" }], ["dispose"], ]);
});

test("idle timer preserves active work but reaps a run stuck after Stop", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  let resolveAbort;
  const inner = mkSession();
  inner.isStreaming = true;
  inner.subscribe = () => () => {};
  inner.abort = () => { calls.push(["abort"]); return new Promise((resolve) => { resolveAbort = resolve; }); };
  inner.extensionRunner = { async emit(event) { calls.push(["emit", event]); } };
  inner.dispose = () => calls.push(["dispose"]);
  const release = registerSessionLivenessProvider({ name: "test-extension", sessionId: "session-1", isActive: () => true });
  const wrapper = new AgentSessionWrapper(inner);
  t.after(release);
  t.after(() => wrapper.destroy());
  wrapper.start();

  t.mock.timers.tick(10 * 60 * 1000);
  await nextTurn();
  assert.equal(wrapper.isAlive(), true);
  assert.deepEqual(calls, []);

  const stopping = wrapper.send({ type: "abort" });
  await nextTurn();
  await wrapper.send({ type: "get_state" });
  t.mock.timers.tick(10 * 60 * 1000);
  await nextTurn();

  assert.equal(wrapper.isAlive(), false);
  assert.deepEqual(calls, [ ["abort"], ["emit", { type: "session_shutdown", reason: "quit" }], ["dispose"], ]);

  inner.isStreaming = false;
  resolveAbort();
  await stopping;
});

test("direct bash commands use sanitized project operations with current shell settings", async (t) => {
  let received;
  let shellPath = "/bin/bash";
  const inner = {
    isBashRunning: false, isStreaming: false, isCompacting: false, extensionRunner: {}, settingsManager: { getShellPath: () => shellPath },
    sessionManager: { getCwd: () => process.cwd(), getSessionFile: () => undefined }, agent: { state: {} }, getContextUsage: () => null,
    getSteeringMessages: () => [], getFollowUpMessages: () => [],
    executeBash: async (command, _onChunk, options) => { received = { command, options }; return { output: "", exitCode: 0 }; }, dispose() {},
  };
  const wrapper = mkWrapper(t, inner);

  shellPath = "/custom/bash";
  await wrapper.send({ type: "bash", command: "echo ready", excludeFromContext: true, });

  assert.equal(received.command, "echo ready");
  assert.equal(received.options.excludeFromContext, true);
  assert.equal(typeof received.options.operations.exec, "function");
});

test("buffered notices reach every view with stable ids for client deduplication", async (t) => {
  const inner = mkSession();
  let uiContext;
  inner.bindExtensions = async (bindings) => { uiContext = bindings.uiContext; };
  const wrapper = mkWrapper(t, inner);
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();

  uiContext.notify("MCP servers need attention", "warning");
  const first = [];
  wrapper.onEvent((event) => first.push(event));
  const second = [];
  wrapper.onEvent((event) => second.push(event));
  assert.deepEqual(first.filter((e) => e.method === "notify").map((e) => e.message), ["MCP servers need attention"]);
  assert.deepEqual(second.filter((e) => e.method === "notify"), first.filter((e) => e.method === "notify"));
});

// rpc-manager-extension-shutdown
const { AgentSessionWrapper: extensionShutdownAgentSessionWrapper, startRpcSession: extensionShutdownStartRpcSession, setRpcSessionTools, renameRpcSession } = await jiti.import("./rpc-manager.ts");
const { createAgentEventStream } = await jiti.import("./agent-event-stream.ts");
const { cacheSessionPath, resolveSessionPath } = await jiti.import("./session-reader.ts");
const tick = async () => { for (let i = 0; i < 6; i++) await new Promise(setImmediate); };
async function fixture(t) {
  const order = [];
  let bindings, listener;
  const inner = {
    sessionId: "extension-exit", sessionFile: "", isStreaming: false, isCompacting: false, isBashRunning: false,
    agent: { state: {}, steeringQueue: { messages: [] }, followUpQueue: { messages: [] } },
    sessionManager: { getCwd: () => process.cwd(), getSessionName: () => undefined, getEntries: () => [], getSessionFile: () => "" },
    settingsManager: { getShellPath: () => undefined }, extensionRunner: { async emit(event) { order.push(event.type); } },
    async bindExtensions(value) { bindings = value; }, subscribe(value) { listener = value; return () => {}; }, getSteeringMessages: () => [], getFollowUpMessages: () => [], clearQueue: () => ({ steering: [], followUp: [] }),
    dispose() { order.push("dispose"); },
  };
  const wrapper = new extensionShutdownAgentSessionWrapper(inner);
  wrapper.onDestroy(() => order.push("unregister"));
  wrapper.onEvent((event) => order.push(event.type));
  wrapper.onClose(() => order.push("stream-close"));
  wrapper.start(); wrapper.beginExtensionBinding(); await wrapper.waitUntilReady();
  t.after(() => wrapper.destroy());
  return { wrapper, inner, order, request: () => bindings.shutdownHandler(), emit: (event) => listener(event), bindings: () => bindings };
}
test("extension exit disposes/unregisters once, then publishes terminal state and closes observers", async (t) => {
  const f = await fixture(t), other = await fixture(t);
  f.request(); f.request(); await tick();
  assert.deepEqual(f.order, ["session_shutdown", "dispose", "unregister", "session_ended", "stream-close"]);
  assert.equal(other.wrapper.isAlive(), true);
  // A cold SSE subscribing after session_start already ended still sees explicit exit.
  const reader = createAgentEventStream(new Request("http://test/events"), f.inner.sessionId, Promise.resolve(f.wrapper)).getReader();
  let output = "";
  for (;;) { const chunk = await reader.read(); if (chunk.done) break; output += new TextDecoder().decode(chunk.value); }
  assert.match(output, /"type":"session_ended"/);
  assert.doesNotMatch(output, /"type":"connected"/);
});
test("exit during binding waits without closing Stop admission", async (t) => {
  const f = await fixture(t);
  // Recreate binding with a handler that requests exit before showing its final dialog.
  const gate = Promise.withResolvers();
  f.inner.bindExtensions = async (bindings) => { bindings.shutdownHandler(); await gate.promise; };
  const wrapper = new extensionShutdownAgentSessionWrapper(f.inner);
  t.after(() => wrapper.destroy());
  f.inner.abort = async () => {};
  wrapper.beginExtensionBinding(); await tick();
  assert.equal(wrapper.isAlive(), true);
  await wrapper.send({ type: "abort" });
  gate.resolve(); await tick();
  assert.equal(wrapper.isAlive(), false);
});
test("exit waits for a prompt, still accepts steering and Stop, and follows prompt_done", async (t) => {
  const f = await fixture(t);
  const gate = Promise.withResolvers();
  const steers = [];
  f.inner.prompt = (text, options) => {
    options.preflightResult(options.streamingBehavior ? "queued" : "started");
    if (options.streamingBehavior) { steers.push(text); return Promise.resolve(); }
    f.inner.isStreaming = true; return gate.promise;
  };
  f.inner.abort = async () => { f.inner.isStreaming = false; gate.resolve(); };
  await f.wrapper.send({ type: "prompt", message: "run" });
  f.request(); await tick(); assert.equal(f.wrapper.isAlive(), true);
  await f.wrapper.send({ type: "prompt", message: "steer", streamingBehavior: "steer" });
  assert.deepEqual(steers, ["steer"]);
  await f.wrapper.send({ type: "abort" }); await tick();
  assert.ok(f.order.indexOf("prompt_done") < f.order.indexOf("session_shutdown"));
  assert.equal(f.order.at(-2), "session_ended");
});
test("exit waits for bash and an in-flight mutation", async (t) => {
  const f = await fixture(t), gate = Promise.withResolvers();
  f.inner.executeBash = async () => { f.inner.isBashRunning = true; await gate.promise; f.inner.isBashRunning = false; return {}; };
  const bash = f.wrapper.send({ type: "bash", command: "test" });
  f.request(); await tick(); assert.equal(f.wrapper.isAlive(), true);
  gate.resolve(); await bash; await tick(); assert.equal(f.wrapper.isAlive(), false);
});
test("a stuck session_shutdown is bounded and still delivers explicit exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  f.inner.extensionRunner.emit = () => new Promise(() => {});
  f.request(); await tick();
  assert.equal(f.wrapper.isClosing(), true);
  t.mock.timers.tick(5000); await tick();
  assert.ok(f.order.includes("session_ended"));
  assert.ok(f.order.includes("dispose"));
});
test("waiting starts/tool changes/renames cannot recreate a file removed by shutdown", async (t) => {
  const f = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "pi-web-explicit-exit-"));
  const dir = join(root, "sessions"); await mkdir(dir);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    return rm(root, { recursive: true, force: true });
  });
  const manager = SessionManager.create(root, dir);
  manager.appendMessage({ role: "user", content: "saved", timestamp: 1 });
  Object.assign(f.inner, { sessionManager: manager, sessionFile: manager.getSessionFile(), sessionId: manager.getSessionId() });
  const savedRegistry = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[f.inner.sessionId, f.wrapper]]);
  t.after(() => { globalThis.__piSessions = savedRegistry; });
  f.wrapper.onDestroy(() => globalThis.__piSessions.delete(f.inner.sessionId));
  cacheSessionPath(f.inner.sessionId, f.inner.sessionFile);
  const gate = Promise.withResolvers();
  f.inner.extensionRunner.emit = async () => { await gate.promise; await rm(f.inner.sessionFile); };
  f.request(); await tick();
  const starts = [
    extensionShutdownStartRpcSession(f.inner.sessionId, f.inner.sessionFile),
    extensionShutdownStartRpcSession(f.inner.sessionId, f.inner.sessionFile),
    setRpcSessionTools(f.inner.sessionId, f.inner.sessionFile, []),
    renameRpcSession(f.inner.sessionId, f.inner.sessionFile, "name"),
  ].map((promise) => assert.rejects(promise, { status: 404 }));
  gate.resolve(); await Promise.all(starts);
  await assert.rejects(access(f.inner.sessionFile));
  assert.equal(await resolveSessionPath(f.inner.sessionId), null);
});

// rpc-manager-idle-timeout
const idleTimeoutUncachedJiti = makeJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { resolveSessionIdleTimeoutMs } = await idleTimeoutUncachedJiti.import("./rpc-manager.ts");

const idleTimeoutNextTurn = () => new Promise(setImmediate);

function makeIdleInner() {
  return {
    sessionId: "session-1", isBashRunning: false, isStreaming: false, isCompacting: false, extensionRunner: {}, agent: { state: {} },
    subscribe: () => () => {}, dispose() {},
  };
}

test("defaults to the 10-minute idle timeout when the env var is unset or blank", () => {
  assert.equal(resolveSessionIdleTimeoutMs(), 10 * 60 * 1000);
  assert.equal(resolveSessionIdleTimeoutMs(""), 10 * 60 * 1000);
  assert.equal(resolveSessionIdleTimeoutMs("   "), 10 * 60 * 1000);
});

test("treats zero as disabling idle shutdown", () => { assert.equal(resolveSessionIdleTimeoutMs("0"), 0); });

test("uses a positive value as the timeout in milliseconds", () => {
  assert.equal(resolveSessionIdleTimeoutMs("1800000"), 1_800_000);
  assert.equal(resolveSessionIdleTimeoutMs("2147483647"), 2_147_483_647);
});

test("falls back to the 10-minute default and warns for invalid or out-of-range values", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  assert.equal(resolveSessionIdleTimeoutMs("abc"), 10 * 60 * 1000);
  assert.equal(resolveSessionIdleTimeoutMs("-5"), 10 * 60 * 1000);
  assert.equal(resolveSessionIdleTimeoutMs("NaN"), 10 * 60 * 1000);
  assert.equal(resolveSessionIdleTimeoutMs("Infinity"), 10 * 60 * 1000);
  assert.equal(resolveSessionIdleTimeoutMs("2147483648"), 10 * 60 * 1000);
  assert.equal(resolveSessionIdleTimeoutMs("2592000000"), 10 * 60 * 1000);
  assert.equal(warn.mock.callCount(), 6);
});

for (const [rawValue, timeoutMs] of [["0", 0], ["1800000", 1_800_000], ["2592000000", 600_000]]) {
  test(`PI_WEB_IDLE_TIMEOUT_MS=${rawValue} applies to an idle session`, async (t) => {
    const previousValue = process.env.PI_WEB_IDLE_TIMEOUT_MS;
    process.env.PI_WEB_IDLE_TIMEOUT_MS = rawValue;
    try {
      const freshJiti = makeJiti(import.meta.url, { interopDefault: true, moduleCache: false });
      const { AgentSessionWrapper } = await freshJiti.import("./rpc-manager.ts");

      t.mock.timers.enable({ apis: ["setTimeout"] });
      const wrapper = new AgentSessionWrapper(makeIdleInner());
      t.after(() => wrapper.destroy());
      wrapper.start();
      assert.equal(wrapper.isRunning(), false);

      t.mock.timers.tick(timeoutMs === 0 ? 60 * 60 * 1000 : timeoutMs - 1);
      await idleTimeoutNextTurn();
      assert.equal(wrapper.isAlive(), true);

      if (timeoutMs !== 0) {
        t.mock.timers.tick(1);
        await idleTimeoutNextTurn();
        assert.equal(wrapper.isAlive(), false);
      }
    } finally {
      if (previousValue === undefined) delete process.env.PI_WEB_IDLE_TIMEOUT_MS;
      else process.env.PI_WEB_IDLE_TIMEOUT_MS = previousValue;
    }
  });
}
