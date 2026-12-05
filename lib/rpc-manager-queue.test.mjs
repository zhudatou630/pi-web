import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// === rpc-manager-queue.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
const jpeg = Buffer.from("ffd8ffe000104a464946", "hex").toString("base64");

function makeInner(overrides = {}) {
  const steeringMessages = ["look"];
  const followUpMessages = [];
  return {
    sessionId: "queue-test-session",
    sessionFile: undefined,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    autoCompactionEnabled: true,
    autoRetryEnabled: true,
    model: undefined,
    modelRuntime: { getModel: () => undefined, refresh: async () => {} },
    sessionManager: { getCwd: () => process.cwd(), getSessionName: () => undefined, getLeafEntry: () => undefined },
    settingsManager: { setProjectTrusted: () => {}, getDefaultTools: () => undefined },
    agent: {
      state: {},
      steeringQueue: {
        messages: [
          { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: png, mimeType: "image/png" }] },
        ],
      },
      followUpQueue: { messages: [] },
      hasQueuedMessages() {
        return this.steeringQueue.messages.length > 0 || this.followUpQueue.messages.length > 0;
      },
      clearAllQueues() {
        this.steeringQueue.messages = [];
        this.followUpQueue.messages = [];
      },
    },
    extensionRunner: { getRegisteredCommands: () => [], setUIContext: () => {}, emit: async () => {} },
    promptTemplates: [],
    resourceLoader: { getSkills: () => ({ skills: [] }) },
    subscribe: () => () => {},
    getContextUsage: () => null,
    getSteeringMessages: () => steeringMessages,
    getFollowUpMessages: () => followUpMessages,
    clearQueue() {
      const result = { steering: [...steeringMessages], followUp: [...followUpMessages] };
      steeringMessages.length = 0;
      followUpMessages.length = 0;
      this.agent.clearAllQueues();
      return result;
    },
    getActiveToolNames: () => [],
    getAllTools: () => [],
    setActiveToolsByName: () => {},
    pendingMessageCount: 1,
    dispose: () => {},
    reload: async () => {},
    ...overrides,
  };
}

test("clear_queue returns delivery-queue images instead of string-only SDK output", async (t) => {
  const wrapper = new AgentSessionWrapper(makeInner());
  t.after(() => wrapper.destroy());
  const result = await wrapper.send({ type: "clear_queue" });
  assert.equal(result.steering[0].text, "look");
  assert.equal(result.steering[0].images[0].mimeType, "image/png");
  assert.equal(result.followUp.length, 0);
  const empty = await wrapper.send({ type: "clear_queue" });
  assert.deepEqual(empty, { steering: [], followUp: [] });
});

test("clear_queue keeps every image on a mixed queued message", async (t) => {
  const inner = makeInner();
  inner.agent.steeringQueue.messages = [{
    role: "user",
    content: [
      { type: "text", text: "both" },
      { type: "image", data: png, mimeType: "image/png" },
      { type: "image", data: jpeg, mimeType: "image/jpeg" },
    ],
  }];
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  const result = await wrapper.send({ type: "clear_queue" });
  assert.equal(result.steering[0].images.length, 2);
  assert.equal(result.steering[0].images[1].data, jpeg);
});

test("clear_queue fails before clearing when delivery queues are not readable", async (t) => {
  const steeringMessages = ["plain"];
  const followUpMessages = ["later"];
  let cleared = false;
  const inner = makeInner({
    agent: { state: {} },
    getSteeringMessages: () => steeringMessages,
    getFollowUpMessages: () => followUpMessages,
    clearQueue() {
      cleared = true;
      steeringMessages.length = 0;
      followUpMessages.length = 0;
      return { steering: ["plain"], followUp: ["later"] };
    },
  });
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  await assert.rejects(() => wrapper.send({ type: "clear_queue" }), /delivery queue/);
  assert.equal(cleared, false);
  assert.deepEqual(inner.getSteeringMessages(), ["plain"]);
  assert.deepEqual(inner.getFollowUpMessages(), ["later"]);
});

test("clear_queue fails before clearing unsupported or custom queued messages", async (t) => {
  const inner = makeInner();
  inner.agent.steeringQueue.messages = [{
    role: "custom",
    customType: "note",
    content: [{ type: "text", text: "extension" }],
    display: true,
  }];
  let cleared = false;
  inner.clearQueue = () => {
    cleared = true;
    return { steering: [], followUp: [] };
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  await assert.rejects(() => wrapper.send({ type: "clear_queue" }), /custom\/extension/);
  assert.equal(cleared, false);
  assert.equal(inner.agent.steeringQueue.messages.length, 1);
});

test("clear_queue does not return already-drained public strings", async (t) => {
  const steeringMessages = ["already-delivered"];
  const inner = makeInner({
    agent: {
      state: {},
      steeringQueue: { messages: [] },
      followUpQueue: { messages: [] },
      hasQueuedMessages() {
        return false;
      },
      clearAllQueues() {},
    },
    getSteeringMessages: () => steeringMessages,
    pendingMessageCount: 1,
    clearQueue() {
      const result = { steering: [...steeringMessages], followUp: [] };
      steeringMessages.length = 0;
      return result;
    },
  });
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  const result = await wrapper.send({ type: "clear_queue" });
  assert.deepEqual(result, { steering: [], followUp: [] });
  assert.deepEqual(inner.getSteeringMessages(), []);
});

test("reload is refused while a turn runs: it would invalidate that turn's extension ctx", async (t) => {
  let reloads = 0;
  const wrapper = new AgentSessionWrapper(makeInner({ isStreaming: true, reload: async () => { reloads += 1; } }));
  t.after(() => wrapper.destroy());
  await assert.rejects(wrapper.send({ type: "reload" }), /Wait for the current response to finish/);
  assert.equal(reloads, 0);
});

test("ctx.reload() warns during a streaming turn and reloads once idle", async (t) => {
  let reloads = 0;
  const inner = makeInner({ isStreaming: true, reload: async () => { reloads += 1; } });
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  await wrapper.createExtensionCommandContextActions().reload();
  assert.equal(reloads, 0);
  const warning = events.find((event) => event.type === "extension_ui_request" && event.method === "notify");
  assert.equal(warning?.notifyType, "warning");
  inner.isStreaming = false;
  // A command runs inside its own prompt; a pending prompt alone must not block it.
  await wrapper.createExtensionCommandContextActions().reload();
  assert.equal(reloads, 1);
});

test("a routine run tags its prompt's live user message, and only that one", (t) => {
  let fire;
  const appended = [];
  const inner = makeInner({
    subscribe: (listener) => { fire = listener; return () => {}; },
    sessionManager: { getCwd: () => process.cwd(), getSessionName: () => undefined, getLeafEntry: () => undefined, appendCustomEntry: (type, data) => appended.push({ type, data }) },
  });
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(() => wrapper.destroy());
  const seen = [];
  wrapper.onEvent((event) => { if (event.type.startsWith("message_")) seen.push(event.message.routineRun); });
  wrapper.markRoutineRun({ routineId: "rt", runId: "rt:x", mode: "same_session", name: "Daily" });
  assert.deepEqual(appended, [{ type: "pi-web:routine-run", data: { version: 1, routineId: "rt", runId: "rt:x", mode: "same_session", name: "Daily" } }]);
  const prompt = { role: "user", content: "scheduled prompt" };
  fire({ type: "message_start", message: prompt });
  fire({ type: "message_end", message: prompt });
  fire({ type: "message_end", message: { role: "user", content: "typed by hand" } });
  const tag = { routineId: "rt", name: "Daily" };
  assert.deepEqual(seen, [tag, tag, undefined]);
  assert.equal(prompt.routineRun, undefined, "pi's own message object is not mutated");
});

test("a routine run whose prompt ends without a user message tags no later message", (t) => {
  let fire;
  const inner = makeInner({
    subscribe: (listener) => { fire = listener; return () => {}; },
    sessionManager: { getCwd: () => process.cwd(), getSessionName: () => undefined, getLeafEntry: () => undefined, appendCustomEntry: () => {} },
  });
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(() => wrapper.destroy());
  const seen = [];
  wrapper.onEvent((event) => { if (event.type === "message_end") seen.push(event.message.routineRun); });
  wrapper.markRoutineRun({ routineId: "rt", runId: "rt:x", mode: "same_session", name: "Daily" });
  wrapper.emit({ type: "prompt_done" }); // a command: no user message
  fire({ type: "message_end", message: { role: "user", content: "typed by hand" } });
  assert.deepEqual(seen, [undefined]);
});

test("ending a routine run closes its marker only when no user message followed it", (t) => {
  const appended = [];
  let branch = [];
  const inner = makeInner({
    sessionManager: {
      getCwd: () => process.cwd(),
      getSessionName: () => undefined,
      appendCustomEntry: (type, data) => { const id = `e${appended.length}`; appended.push({ type, data }); branch.push({ type: "custom", id }); return id; },
      getBranch: () => branch,
    },
  });
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.markRoutineRun({ routineId: "rt", runId: "rt:1", mode: "same_session" });
  branch.push({ type: "message", id: "u1", message: { role: "user", content: "scheduled" } });
  wrapper.endRoutineRun();
  assert.equal(appended.length, 1, "the prompt went out: nothing to close");
  wrapper.markRoutineRun({ routineId: "rt", runId: "rt:2", mode: "same_session" });
  wrapper.endRoutineRun(); // rejected before a user message
  assert.deepEqual(appended.at(-1), { type: "pi-web:routine-run-end", data: { version: 1, runId: "rt:2" } });
  wrapper.endRoutineRun();
  assert.equal(appended.length, 3, "closes once");
});

for (const mode of ["one-at-a-time", "all"]) {
  test(`Stop clears real delivery queues before abort (${mode}) and restores images`, async (t) => {
    const inner = makeInner();
    inner.agent.steeringQueue.messages.push({ role: "user", content: "second" });
    inner.agent.followUpQueue.messages.push({ role: "user", content: "later" });
    let aborted = false;
    inner.abort = async () => {
      aborted = true;
      assert.deepEqual(inner.agent.steeringQueue.messages, []);
      assert.deepEqual(inner.agent.followUpQueue.messages, []);
    };
    const wrapper = new AgentSessionWrapper(inner);
    t.after(() => wrapper.destroy());
    const recalled = await wrapper.send({ type: "abort" });
    assert.equal(aborted, true);
    assert.deepEqual(recalled.steering.map((p) => p.text), ["look", "second"]);
    assert.equal(recalled.steering[0].images[0].data, png);
    assert.deepEqual(recalled.followUp, [{ text: "later", images: [] }]);
    assert.equal(await wrapper.send({ type: "abort" }), null);
  });
}

test("Stop preserves custom identity without triggering another turn", async (t) => {
  const inner = makeInner();
  const custom = { role: "custom", customType: "note", content: "extension", display: true };
  inner.agent.steeringQueue.messages.push(custom);
  const preserved = [];
  inner.sendCustomMessage = async (message, options) => preserved.push({ message, options });
  inner.abort = async () => assert.equal(inner.agent.steeringQueue.messages.length, 0);
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  const recalled = await wrapper.send({ type: "abort" });
  assert.deepEqual(recalled.steering.map((p) => p.text), ["look"]);
  assert.deepEqual(preserved, [{ message: custom, options: { triggerTurn: false } }]);
});

test("a malformed recall never destroys its queue and still aborts the work", async (t) => {
  const inner = makeInner();
  inner.agent.steeringQueue.messages[0].content[1].data = "";
  let aborted = false;
  inner.abort = async () => { aborted = true; };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  await assert.rejects(wrapper.send({ type: "abort" }), /cannot be restored/);
  assert.equal(aborted, true);
  assert.equal(inner.agent.steeringQueue.messages.length, 1);
});
}

// === rpc-manager-compaction-queue.test.mjs ===
{
const { AgentSessionWrapper } = await createJiti(import.meta.url).import("./rpc-manager.ts");
const refusal = "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.";
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve)); };
const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
function setup(t) {
  let emit;
  const calls = [], events = [];
  const inner = {
    sessionId: "compaction-queue", isCompacting: true, isStreaming: false, isBashRunning: false,
    agent: { state: {}, steeringQueue: { messages: [] }, followUpQueue: { messages: [] } },
    sessionManager: { getCwd: () => "/tmp", getEntries: () => [], getSessionName: () => undefined },
    settingsManager: { getImageAutoResize: () => false }, extensionRunner: {},
    subscribe: (listener) => { emit = listener; return () => {}; }, dispose() {},
    getContextUsage: () => null, getSteeringMessages: () => [], getFollowUpMessages: () => [],
    clearQueue: () => ({ steering: [], followUp: [] }),
    prompt: async (text, options) => {
      if (text === "/extension") { options.preflightResult("handled"); return; }
      if (inner.isCompacting) throw new Error(refusal);
      calls.push([text, options]);
      options.preflightResult("started");
    },
    abortCompaction() { inner.isCompacting = false; emit({ type: "compaction_end", reason: "manual", aborted: true }); },
    async abort() { inner.abortCompaction(); },
  };
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  wrapper.onEvent((event) => events.push(event));
  t.after(() => wrapper.destroy());
  return { inner, wrapper, calls, events, emit: (event) => emit(event), end: (extra = {}) => {
    inner.isCompacting = false;
    emit({ type: "compaction_end", reason: "manual", ...extra });
  }, send: (message, streamingBehavior, images) => wrapper.send({ type: "prompt", message, ...(streamingBehavior ? { streamingBehavior } : {}), ...(images ? { images } : {}) }) };
}

test("manual compaction refusals are parked with queued acknowledgements and recalled with images", async (t) => {
  const h = setup(t);
  assert.deepEqual(await h.send("first", undefined, [image]), { queued: true });
  assert.deepEqual(await h.send("later", "followUp"), { queued: true });
  const state = await h.wrapper.send({ type: "get_state" });
  assert.deepEqual(state.queuedMessages, { steering: [], followUp: ["first", "later"] }, "a parked plain prompt runs after compaction, like a follow-up");
  assert.equal(state.isPromptRunning, true);
  assert.equal(h.wrapper.isRunning(), true);
  const recalled = await h.wrapper.send({ type: "clear_queue" });
  assert.equal(recalled.followUp[0].text, "first");
  assert.deepEqual(recalled.followUp[0].images, [image]);
  assert.equal(recalled.followUp[1].text, "later");
  h.end(); await tick();
  assert.deepEqual(h.calls, []);
  assert.equal(h.wrapper.isRunning(), false);
  assert.equal(h.events.filter((e) => e.type === "prompt_done").length, 1);
});

for (const ending of [{}, { errorMessage: "failed" }, { aborted: true }]) {
  test(`flushes FIFO on compaction end ${JSON.stringify(ending)}, through serialized preflight`, async (t) => {
    const h = setup(t);
    await h.send("slow"); await h.send("fast");
    const first = Promise.withResolvers();
    h.inner.prompt = async (text, options) => {
      if (text === "slow") await first.promise;
      h.calls.push([text, options]);
      options.preflightResult("started");
    };
    h.end(ending);
    const newest = h.send("newest", "steer");
    await tick();
    assert.deepEqual(h.calls, []);
    first.resolve();
    await newest; await tick();
    assert.deepEqual(h.calls.map(([text]) => text), ["slow", "fast", "newest"]);
    assert.equal(h.calls[0][1].streamingBehavior, "steer");
    assert.deepEqual((await h.wrapper.send({ type: "get_state" })).queuedMessages, { steering: [], followUp: [] });
    assert.equal(h.wrapper.isRunning(), false);
  });
}

test("Recall during the first flush preflight still takes back later messages", async (t) => {
  const h = setup(t);
  await h.send("first"); await h.send("recall me", undefined, [image]);
  const first = Promise.withResolvers();
  h.inner.prompt = async (text, options) => {
    h.calls.push([text, options]);
    await first.promise;
    options.preflightResult("started");
  };
  h.end(); await tick();
  const recalled = await h.wrapper.send({ type: "clear_queue" });
  assert.equal(recalled.followUp[0].text, "recall me");
  assert.deepEqual(recalled.followUp[0].images, [image]);
  first.resolve(); await tick();
  assert.deepEqual(h.calls.map(([text]) => text), ["first"]);
});

test("extension commands still run; unrelated errors during auto-compaction are not parked", async (t) => {
  const h = setup(t);
  assert.equal(await h.send("/extension"), null);
  h.inner.prompt = async () => { throw new Error("input handler failed"); };
  await assert.rejects(h.send("not a compaction refusal", "steer"), /input handler failed/);
  assert.deepEqual((await h.wrapper.send({ type: "get_state" })).queuedMessages, { steering: [], followUp: [] });
});

test("a late SDK refusal after compaction_end does not strand a prompt", async (t) => {
  const h = setup(t);
  const refusing = Promise.withResolvers();
  let first = true;
  h.inner.prompt = async (text, options) => {
    if (first) { first = false; await refusing.promise; throw new Error(refusal); }
    h.calls.push([text, options]); options.preflightResult("started");
  };
  const sending = h.send("late");
  await tick(); h.end(); refusing.resolve();
  assert.deepEqual(await sending, { queued: true }); await tick();
  assert.deepEqual(h.calls.map(([text]) => text), ["late"]);
  assert.equal(h.wrapper.isRunning(), false);
});

test("Stop before a late refusal leaves it recallable, never starts a fresh run", async (t) => {
  const h = setup(t);
  const refused = Promise.withResolvers();
  let first = true;
  h.inner.prompt = async (text, options) => {
    if (first) { first = false; await refused.promise; throw new Error(refusal); }
    h.calls.push([text, options]); options.preflightResult("started");
  };
  const sending = h.send("late stopped", undefined, [image]);
  await tick();
  await h.wrapper.send({ type: "abort" });
  refused.resolve(); await sending; await tick();
  assert.deepEqual(h.calls, []);
  const recalled = await h.wrapper.send({ type: "abort" });
  assert.deepEqual(recalled.followUp[0].images, [image]);
});

test("a rejected flush remains recallable but a post-accept failure is never resent", async (t) => {
  for (const accepted of [false, true]) {
    const h = setup(t);
    await h.send("keep or finish");
    h.inner.prompt = async (_text, options) => {
      if (accepted) options.preflightResult("started");
      throw new Error("delivery failed");
    };
    h.end(); await tick();
    assert.equal(h.wrapper.isRunning(), false);
    const recalled = await h.wrapper.send({ type: "clear_queue" });
    assert.equal(recalled.followUp.length, accepted ? 0 : 1);
    assert.ok(h.events.some((e) => e.type === "prompt_error"));
  }
});

test("Stop compaction flushes only actual parked prompts; Stop recalls them before aborting", async (t) => {
  for (const command of ["abort_compaction", "abort"]) {
    const h = setup(t);
    await h.send("parked", undefined, [image]);
    const result = await h.wrapper.send({ type: command }); await tick();
    assert.equal(h.calls.length, command === "abort" ? 0 : 1);
    if (command === "abort") assert.deepEqual(result.followUp[0].images, [image]);
  }
  const empty = setup(t);
  await empty.wrapper.send({ type: "abort_compaction" }); await tick();
  assert.deepEqual(empty.calls, []);
});
}
