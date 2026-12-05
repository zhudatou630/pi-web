import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSessionFromServices, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const { AgentSessionWrapper } = await makeJiti(import.meta.url).import("./rpc-manager.ts");
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate) {
  for (let i = 0; i < 200; i++) { if (predicate()) return; await tick(); }
  assert.fail("runtime did not settle");
}
async function sdkQueueSession(dir, id, settings, options = {}) {
  const faux = fauxProvider({ models: [{ id }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const services = await createAgentSessionServices({
    cwd: dir, agentDir: dir, modelRuntime, settingsManager: SettingsManager.inMemory(settings),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
  });
  const { session } = await createAgentSessionFromServices({ services, model: faux.getModel(id), sessionManager: SessionManager.inMemory(dir), ...options });
  return { session, faux };
}

function startWrapper(t, dir, session) {
  const wrapper = new AgentSessionWrapper(session);
  wrapper.start();
  t.after(async () => { await session.abort(); wrapper.destroy(); await rm(dir, { recursive: true, force: true }); });
  return wrapper;
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "batch3b-compaction-sdk-"));
  const { session, faux } = await sdkQueueSession(dir, "test", { compaction: { enabled: false, keepRecentTokens: 0 } }, { tools: [] });
  faux.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage([fauxText("OK")])));
  await session.prompt("seed");
  return { session, wrapper: startWrapper(t, dir, session), faux };
}

for (const ending of ["success", "failure", "abort"]) {
  test(`installed SDK: manual compaction ${ending} delivers parked prompts in order`, async (t) => {
    const { session, wrapper } = await setup(t);
    const compacting = Promise.withResolvers();
    let preparation;
    session._runDefaultCompaction = async (prep) => {
      preparation = prep;
      await compacting.promise;
      if (ending === "failure") throw new Error("test summary failure");
      return { summary: "tiny summary", firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore };
    };
    const compact = wrapper.send({ type: "compact" });
    compact.catch(() => {});
    await until(() => Boolean(preparation));
    const delivered = [];
    const originalPrompt = session.prompt.bind(session);
    let first = true;
    session.prompt = async (text, options) => {
      // Real SDK refusal; artificially delay only the first delivery's input admission.
      if (!session.isCompacting && first) { first = false; await tick(); await tick(); }
      if (!session.isCompacting) delivered.push(text);
      return originalPrompt(text, options);
    };
    assert.deepEqual(await wrapper.send({ type: "prompt", message: "first" }), { queued: true });
    assert.deepEqual(await wrapper.send({ type: "prompt", message: "second" }), { queued: true });
    if (ending === "abort") await wrapper.send({ type: "abort_compaction" });
    compacting.resolve();
    if (ending === "success") await compact;
    else await assert.rejects(compact, ending === "abort" ? /cancelled/ : /test summary failure/);
    await until(() => delivered.length === 2 && !wrapper.isRunning());
    assert.deepEqual(delivered, ["first", "second"]);
    const users = session.messages.filter((msg) => msg.role === "user").map((msg) => typeof msg.content === "string" ? msg.content : msg.content.filter((block) => block.type === "text").map((block) => block.text).join(""));
    assert.deepEqual(users.slice(-2), ["first", "second"]);
  });
}

test("installed SDK: automatic compaction during a run still accepts steer/follow-up into SDK delivery queues", async (t) => {
  const { session, wrapper, faux } = await setup(t);
  const reply = Promise.withResolvers();
  const started = Promise.withResolvers();
  faux.setResponses([async () => { started.resolve(); await reply.promise; return fauxAssistantMessage([fauxText("OK")]); }]);
  const running = session.prompt("running");
  await started.promise;
  // This is the auto-compaction controller, not the manual-compaction refusal guard.
  session._autoCompactionAbortController = new AbortController();
  assert.equal(session.isCompacting, true);
  await wrapper.send({ type: "prompt", message: "steer", streamingBehavior: "steer" });
  await wrapper.send({ type: "prompt", message: "follow", streamingBehavior: "followUp" });
  assert.deepEqual(session.getSteeringMessages(), ["steer"]);
  assert.deepEqual(session.getFollowUpMessages(), ["follow"]);
  assert.deepEqual((await wrapper.send({ type: "get_state" })).queuedMessages, { steering: ["steer"], followUp: ["follow"] });
  const recalled = await wrapper.send({ type: "clear_queue" });
  assert.equal(recalled.steering[0].text, "steer");
  assert.equal(recalled.followUp[0].text, "follow");
  session._autoCompactionAbortController = undefined;
  reply.resolve(); await running;
});

for (const mode of ["one-at-a-time", "all"]) {
  test(`installed SDK: Stop clears every delivery before abort, preserving custom history (${mode})`, { timeout: 8000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-stop-sdk-"));
    const started = Promise.withResolvers();
    const { session, faux } = await sdkQueueSession(root, "stop", { steeringMode: mode }, {
      customTools: [{ name: "wait", label: "wait", description: "wait for Stop", parameters: { type: "object", properties: {} },
        async execute(_id, _params, signal) {
          started.resolve();
          if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          return { content: [{ type: "text", text: "stopped" }], details: {} };
        },
      }],
    });
    const wrapper = startWrapper(t, root, session);
    faux.setResponses([fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("next reply")])]);
    await wrapper.send({ type: "prompt", message: "start" }); await started.promise;
    await wrapper.send({ type: "prompt", message: "one", streamingBehavior: "steer" });
    await wrapper.send({ type: "prompt", message: "two", streamingBehavior: "steer" });
    await wrapper.send({ type: "prompt", message: "later", streamingBehavior: "followUp" });
    await session.sendCustomMessage({ customType: "note", content: "preserved", display: true, details: { keep: true } }, { deliverAs: "steer" });
    const recalled = await wrapper.send({ type: "abort" });
    assert.deepEqual(recalled.steering.map((prompt) => prompt.text), ["one", "two"]);
    assert.deepEqual(recalled.followUp.map((prompt) => prompt.text), ["later"]);
    for (let i = 0; wrapper.isRunning() && i < 100; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(wrapper.isRunning(), false);
    const users = () => session.messages.filter((message) => message.role === "user").map((message) => typeof message.content === "string" ? message.content : message.content[0].text);
    assert.deepEqual(users(), ["start"]);
    assert.ok(session.messages.some((message) => message.role === "custom" && message.customType === "note" && message.details.keep));
    await wrapper.send({ type: "prompt", message: "next" });
    for (let i = 0; wrapper.isRunning() && i < 100; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(users(), ["start", "next"]);
  });
}
